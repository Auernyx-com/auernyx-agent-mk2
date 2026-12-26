import { spawnSync } from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { StepApproval } from "./approvals";
import { RouterRefusalError } from "./governanceRefusal";
import type { Plan, PlanStep } from "./planner";
import { getCapabilityMeta, type CapabilityName } from "./policy";

// Signed approvals: a high-risk write or a policy change needs a signature made
// with the approver's private key. Off until the trusted key file exists.

// One file for the whole PC, one public key per line, in ssh-keygen's allowed-signers format:
//   approver namespaces="auernyx-approval" ssh-ed25519 AAAA...
// No setting or environment variable may move it: that would be a way around the
// check. Tests pass another path as an argument.
export const APPROVERS_FILE = "/etc/auernyx/approvers";
export const SSH_KEYGEN = "/usr/bin/ssh-keygen";
export const SIGNATURE_NAMESPACE = "auernyx-approval";
const SIGNER = "approver";
const NUMBER_LIFETIME_MS = 5 * 60_000;

// Which approvals need a signature. The CLI and the router both ask here.
export function needsSignature(capability: CapabilityName, input: unknown): boolean {
    const asked = (input ?? {}) as { apply?: unknown; suggestionId?: unknown };
    // proposeFixes applies on any truthy value, so every truthy value counts here too.
    // enter-failed-closed only tightens, so it never has to wait.
    if (capability === "proposeFixes") return Boolean(asked.apply) && asked.suggestionId !== "enter-failed-closed";
    if (capability === "provenanceReseal" && !asked.apply) return false; // a preview
    const meta = getCapabilityMeta(capability);
    return !meta.readOnly && meta.tier >= 2;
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
export function approvalText(action: SignedAction, approval: Partial<StepApproval>, number: string): string {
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
    return ["auernyx signed approval, format 1", ...fields.map(([name, value]) => `${name}: ${JSON.stringify(value ?? null)}`), ""].join("\n");
}

// What the side that checks says about signing a plan. The number works once.
export type SigningAnswer =
    | { state: "off" }
    | { state: "on"; number: string }
    | { state: "broken"; problem: string };

type KeyFile = { state: "off" } | { state: "on" } | { state: "broken"; problem: string };

// Only root may be able to change the key file. One that is there but can't be
// trusted never counts as "off".
function checkKeyFile(file: string, trustedUid: number): KeyFile {
    if (process.platform !== "linux") return { state: "off" };
    for (const [p, isRight, kind] of [
        [path.dirname(file), (s: fs.Stats) => s.isDirectory(), "a plain folder"],
        [file, (s: fs.Stats) => s.isFile(), "a plain file"],
    ] as const) {
        const broken = (why: string): KeyFile => ({ state: "broken", problem: `${p} ${why}` });
        let stat: fs.Stats;
        try {
            stat = fs.lstatSync(p);
        } catch (err) {
            const code = (err as NodeJS.ErrnoException).code;
            return code === "ENOENT" ? { state: "off" } : broken(`can't be checked (${code})`);
        }
        if (!isRight(stat)) return broken(`is not ${kind}`);
        if (stat.uid !== trustedUid) return broken("does not belong to root");
        if (stat.mode & 0o022) return broken("can be changed by other accounts");
    }
    let lines: string[];
    try {
        lines = fs.readFileSync(file, "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
    } catch {
        return { state: "broken", problem: `${file} can't be read` };
    }
    // ssh-keygen answers a damaged key file the way it answers a forged signature,
    // so the approver would be blamed for it.
    if (lines.length === 0) return { state: "broken", problem: `${file} has no key in it` };
    if (!lines.every(isKeyLine)) return { state: "broken", problem: `${file} has a line that is not: ${SIGNER} namespaces="${SIGNATURE_NAMESPACE}" <key type> <key>` };
    return { state: "on" };
}

// Any key type: a key is a row of parts, each after its length, and the first is the type.
function isKeyLine(line: string): boolean {
    const [signer, namespaces, type, key] = line.split(/\s+/);
    if (signer !== SIGNER || namespaces !== `namespaces="${SIGNATURE_NAMESPACE}"` || !key) return false;
    const bytes = Buffer.from(key, "base64");
    const parts: string[] = [];
    let at = 0;
    while (at + 4 <= bytes.length) {
        const end = at + 4 + bytes.readUInt32BE(at);
        if (end > bytes.length) return false; // cut off
        parts.push(bytes.toString("latin1", at + 4, end));
        at = end;
    }
    return at === bytes.length && parts.length > 1 && parts[0] === type;
}

// "unchecked": ssh-keygen gave no verdict, so nobody is accused of anything.
function verifySignature(approversFile: string, text: string, signature: string): "good" | "wrong" | "unchecked" {
    let dir: string | undefined;
    try {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "auernyx-sig-"));
        const sigFile = path.join(dir, "approval.sig");
        fs.writeFileSync(sigFile, signature, { mode: 0o600 });
        const r = spawnSync(
            SSH_KEYGEN,
            ["-Y", "verify", "-f", approversFile, "-I", SIGNER, "-n", SIGNATURE_NAMESPACE, "-s", sigFile],
            { input: text, env: {}, timeout: 10_000 }
        );
        if (r.status === 0) return "good";
        // It gives 255 for a changed text, another key, another purpose and a broken signature alike.
        return r.status === null ? "unchecked" : "wrong";
    } catch {
        return "unchecked";
    } finally {
        if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
}

const refuse = (why: string, wrong = false) =>
    new RouterRefusalError(`this command needs a signed approval: ${why}. Nothing ran.`, "REFUSE_NO_AUTHORITY", wrong ? "WRONG_SIGNATURE" : undefined);

export const SIGNING_OFF_WARNING =
    `WARNING: signed approvals are off (no ${APPROVERS_FILE} on this PC, or not Linux). High-risk commands are approved with a typed name only.`;

// Each running core has its own numbers, in memory only: after a restart no old signature works.
export class SignedApprovals {
    private readonly numbers = new Map<string, { planId: string; issuedAt: number }>();

    constructor(private readonly options: { approversFile?: string; trustedUid?: number; now?: () => number } = {}) {}

    private now(): number {
        return (this.options.now ?? Date.now)();
    }

    private get approversFile(): string {
        return this.options.approversFile ?? APPROVERS_FILE;
    }

    keyFile(): KeyFile {
        return checkKeyFile(this.approversFile, this.options.trustedUid ?? 0);
    }

    // undefined: nothing in this plan needs a signature.
    forPlan(plan: Plan): SigningAnswer | undefined {
        if (!stepToSign(plan)) return undefined;
        const keyFile = this.keyFile();
        if (keyFile.state !== "on") return keyFile;
        for (const [n, { issuedAt }] of this.numbers) if (!this.isFresh(issuedAt)) this.numbers.delete(n);
        const number = crypto.randomBytes(32).toString("hex");
        this.numbers.set(number, { planId: plan.planId, issuedAt: this.now() });
        return { state: "on", number };
    }

    private isFresh(issuedAt: number): boolean {
        const age = this.now() - issuedAt;
        return age >= 0 && age < NUMBER_LIFETIME_MS;
    }

    // Throws unless the approval may run this. A good signature is used up here.
    check(action: SignedAction, input: unknown, approval: Partial<StepApproval> | undefined): void {
        if (!needsSignature(action.capability, input)) return;
        const keyFile = this.keyFile();
        if (keyFile.state === "off") return;
        if (keyFile.state === "broken") throw refuse(`the trusted key file can't be used: ${keyFile.problem}`);

        const signed: { number?: unknown; value?: unknown } | null | undefined = approval?.signature;
        if (!approval || signed === undefined || signed === null) throw refuse("it has none");
        if (typeof signed.number !== "string" || typeof signed.value !== "string") throw refuse("the signature is not in the right form", true);

        const verdict = verifySignature(this.approversFile, approvalText(action, approval, signed.number), signed.value);
        if (verdict === "unchecked") throw refuse(`${SSH_KEYGEN} could not check the signature`);
        if (verdict === "wrong") throw refuse("the signature is wrong, or was made for something else", true);

        const issued = this.numbers.get(signed.number);
        this.numbers.delete(signed.number);
        if (!issued || issued.planId !== action.planId || !this.isFresh(issued.issuedAt)) {
            throw refuse("the signature was already used or is too old");
        }
    }
}
