import * as crypto from "crypto";
import * as path from "path";
import type { StepApproval } from "./approvals";
import { RouterRefusalError } from "./governanceRefusal";
import type { Plan, PlanStep } from "./planner";
import { getCapabilityMeta, type CapabilityName } from "./policy";
import { APPROVERS_FILE, checkKeyFile, SSH_KEYGEN, verifySignature, type KeyFile } from "./signingKey";
import { keyChangeLine, keyLimit, makeKeyChange, keyStartDays, readKeyRecords, type KeyChange, type KeyLimit, type SignedApproval } from "./signingRecords";

// Signed approvals: a high-risk write or a policy change needs a signature made
// with the approver's private key. Off until the trusted key file exists. Which key this
// install has accepted is in core/signingRecords.ts.

export { APPROVERS_FILE, SIGNATURE_NAMESPACE, SSH_KEYGEN } from "./signingKey";
const NUMBER_LIFETIME_MS = 5 * 60_000;

// Which approvals need a signature. The CLI and the router both ask here.
export function needsSignature(capability: CapabilityName, input: unknown): boolean {
    const asked = (input ?? {}) as { apply?: unknown; suggestionId?: unknown };
    // proposeFixes applies on any truthy value, so every truthy value counts here too.
    // enter-failed-closed only tightens, so it never has to wait.
    if (capability === "proposeFixes") return Boolean(asked.apply) && asked.suggestionId !== "enter-failed-closed";
    if ((capability === "provenanceReseal" || capability === "approvalKeyAccept") && !asked.apply) return false; // a preview
    const meta = getCapabilityMeta(capability);
    return !meta.readOnly && meta.tier >= 2;
}

// Commands that still run when the key is too old: reading, looking at a policy change
// or a re-seal, closing the system, and accepting a new key.
export function runsWithOldKey(capability: CapabilityName, input: unknown): boolean {
    if (getCapabilityMeta(capability).readOnly || capability === "approvalKeyAccept") return true;
    return (capability === "proposeFixes" || capability === "provenanceReseal") && !needsSignature(capability, input);
}

export function stepToSign(plan: Plan): PlanStep | undefined {
    return plan.steps.find((s) => needsSignature(s.tool.name, s.input));
}

export interface SignedAction {
    repoRoot: string;
    capability: CapabilityName;
    planId: string;
    stepId: string;
}

// The text that is signed: one named field per line, each value as JSON, so no
// value can pass for another field. The plan ID covers the command and its input.
export function approvalText(action: SignedAction, approval: Partial<StepApproval>, number: string, keyChange?: KeyChange): string {
    const fields: Array<[string, unknown]> = [
        ["repo", path.resolve(action.repoRoot)],
        ["capability", action.capability],
        ["plan", action.planId],
        ["step", action.stepId],
        ["identity", approval.identity],
        ["reason", approval.reason],
        ["apply", approval.apply],
        ["confirm", approval.confirm],
        ["allowDirty", approval.allowDirty],
        ["rollbackPoints", approval.acknowledgedRollbackPointIds],
        ["at", approval.at],
        ["number", number],
    ];
    return ["auernyx signed approval, format 1", ...fields.map(([name, value]) => `${name}: ${JSON.stringify(value ?? null)}`), ...(keyChange ? [keyChangeLine(keyChange)] : []), ""].join("\n");
}

// What the side that checks says about signing a plan. The number works once.
export type SigningAnswer =
    | { state: "off" }
    | { state: "on"; number: string; keyChange?: KeyChange }
    | { state: "broken"; problem: string };

const refuse = (why: string, wrong = false) =>
    new RouterRefusalError(`this command needs a signed approval: ${why}. Nothing ran.`, "REFUSE_NO_AUTHORITY", wrong ? "WRONG_SIGNATURE" : undefined);

export const SIGNING_OFF_WARNING =
    `WARNING: signed approvals are off (no ${APPROVERS_FILE} on this PC, or not Linux). High-risk commands are approved with a typed name only.`;

// Each running core has its own numbers, in memory only: after a restart no old signature works.
export class SignedApprovals {
    private readonly numbers = new Map<string, { planId: string; issuedAt: number; keyChange?: KeyChange }>();

    constructor(private readonly options: { approversFile?: string; trustedUid?: number; now?: () => number } = {}) {}

    now(): number {
        return (this.options.now ?? Date.now)();
    }

    private get approversFile(): string {
        return this.options.approversFile ?? APPROVERS_FILE;
    }

    keyFile(): KeyFile {
        return checkKeyFile(this.approversFile, this.options.trustedUid ?? 0, this.now());
    }

    // The key file and this install's own records together: "on" only with the key that
    // was accepted here. Once signing has started, a missing key file never means "off".
    status(repoRoot: string): KeyFile {
        const keyFile = this.keyFile();
        if (keyFile.state === "broken" || process.platform !== "linux") return keyFile;
        const broken = (problem: string): KeyFile => ({ state: "broken", problem });
        try {
            const { newest, problem } = readKeyRecords(repoRoot);
            if (keyFile.state === "off") {
                return newest || problem ? broken(`${this.approversFile} is missing, but signed approvals have started here. Put it back`) : keyFile;
            }
            const next = "Look at it with: auernyx signing accept-key";
            if (problem) return broken(`${problem}. Put the files in .auernyx/provenance/signing back, or accept the key again. ${next}`);
            if (!newest) return broken(`the key in ${this.approversFile} has not been accepted here yet. ${next}`);
            if (newest.key !== keyFile.fingerprint || newest.validAfter !== keyFile.validAfter) {
                return broken(`${this.approversFile} has another key or date than the one accepted here. ${next}`);
            }
            return keyFile;
        } catch (err) {
            return broken(`the key records can't be read (${err instanceof Error ? err.message : String(err)})`);
        }
    }

    // Is the key due for a change, or too old? undefined: neither, or signing never started.
    // The key accepted here counts, also when the key file is gone or already has the next
    // one. Of several dates the oldest counts, so one edited record or ledger line wins no
    // time. Records and ledgers forged together do, while the key file doesn't name that key.
    keyLimit(repoRoot: string): KeyLimit | undefined {
        if (process.platform !== "linux") return undefined;
        const now = this.now();
        let days: string[];
        try {
            const keyFile = this.keyFile();
            days = [...keyStartDays(repoRoot), ...(keyFile.state === "on" ? [keyFile.validAfter] : [])];
        } catch (err) {
            return { locked: true, lockedFrom: null, message: `signing_records_unreadable: the age of the key for signed approvals can't be checked, so commands that change something are refused (${err instanceof Error ? err.message : String(err)}). Fix the permissions on .auernyx and logs, or put the damaged files back from a backup. A new key does not help` };
        }
        const limits = days.map((d) => keyLimit(d, now)).filter((l) => l !== undefined);
        // The one that locks first; a date that can't be read (null) before all others.
        return limits.sort((a, b) => ((a.lockedFrom ?? "") < (b.lockedFrom ?? "") ? -1 : 1))[0];
    }

    // Accepting a key is signed with that new key, so only the key file counts for it.
    private keyFor(capability: CapabilityName, repoRoot: string): KeyFile {
        if (capability !== "approvalKeyAccept") {
            // Nobody should type a passphrase for a command that is refused anyway.
            const limit = this.keyLimit(repoRoot);
            return limit?.locked ? { state: "broken", problem: limit.message } : this.status(repoRoot);
        }
        const keyFile = this.keyFile();
        return keyFile.state === "off" ? { state: "broken", problem: `there is no ${this.approversFile} (or this is not Linux), so there is no key to accept` } : keyFile;
    }

    // undefined: nothing in this plan needs a signature.
    forPlan(plan: Plan, repoRoot: string): SigningAnswer | undefined {
        const step = stepToSign(plan);
        if (!step) return undefined;
        const key = this.keyFor(step.tool.name, repoRoot);
        if (key.state !== "on") return key;
        for (const [n, { issuedAt }] of this.numbers) if (!this.isFresh(issuedAt)) this.numbers.delete(n);
        const number = crypto.randomBytes(32).toString("hex");
        const keyChange = step.tool.name === "approvalKeyAccept" ? makeKeyChange(repoRoot, key) : undefined;
        this.numbers.set(number, { planId: plan.planId, issuedAt: this.now(), keyChange });
        return { state: "on", number, ...(keyChange ? { keyChange } : {}) };
    }

    private isFresh(issuedAt: number): boolean {
        const age = this.now() - issuedAt;
        return age >= 0 && age < NUMBER_LIFETIME_MS;
    }

    // Throws unless the approval may run this. A good signature is used up here, and
    // comes back so it can be recorded. undefined: it needed none.
    check(action: SignedAction, input: unknown, approval: Partial<StepApproval> | undefined): SignedApproval | undefined {
        if (!needsSignature(action.capability, input)) return undefined;
        const key = this.keyFor(action.capability, action.repoRoot);
        if (key.state === "off") return undefined;
        if (key.state === "broken") throw refuse(`the trusted key can't be used: ${key.problem}`);

        const signed: { number?: unknown; value?: unknown; keyChange?: unknown } | null | undefined = approval?.signature;
        if (!approval || signed === undefined || signed === null) throw refuse("it has none");
        if (typeof signed.number !== "string" || typeof signed.value !== "string") throw refuse("the signature is not in the right form", true);

        const keyChange = signed.keyChange as KeyChange | undefined;
        const text = approvalText(action, approval, signed.number, keyChange);
        const verdict = verifySignature(key.key, text, signed.value);
        if (verdict === "unchecked") throw refuse(`${SSH_KEYGEN} could not check the signature`);
        if (verdict === "wrong") throw refuse("the signature is wrong, or was made for something else", true);

        const issued = this.numbers.get(signed.number);
        this.numbers.delete(signed.number);
        if (!issued || issued.planId !== action.planId || !this.isFresh(issued.issuedAt)) {
            throw refuse("the signature was already used or is too old");
        }
        if (JSON.stringify(keyChange) !== JSON.stringify(issued.keyChange)) throw refuse("the signature was made for another key change", true);
        if (issued.keyChange) {
            // The two ledgers grow with every run. The rest must still be what was signed.
            const settled = ({ key, validAfter, previousRecord, seal }: KeyChange) => JSON.stringify([key, validAfter, previousRecord, seal]);
            if (settled(makeKeyChange(action.repoRoot, key)) !== settled(issued.keyChange)) {
                throw refuse("the key file, the key records or the seal changed since it was signed. Run it again");
            }
        }
        return { key, text, signature: signed.value, ...(issued.keyChange ? { keyChange: issued.keyChange } : {}) };
    }
}
