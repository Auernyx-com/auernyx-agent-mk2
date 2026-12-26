import { spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { StepApproval } from "../../core/approvals";
import { sha256Hex, stableStringify } from "../../core/crypto";
import type { Plan } from "../../core/planner";
import { approvalText, SIGNATURE_NAMESPACE, SignedApprovals, SIGNING_OFF_WARNING, SSH_KEYGEN, stepToSign, type SigningAnswer } from "../../core/signedApproval";

// Outside every repo. ssh-keygen asks for its passphrase itself, on the terminal:
// there is no flag or variable for it on purpose.
const keyFile = () => path.join(os.homedir(), ".config", "auernyx", "approver_key");

// Hidden characters (colors, right-to-left marks) could make this read as something else.
const visible = (text: string) =>
    text.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, (c) => `\\u{${c.codePointAt(0)!.toString(16)}}`);

// No agent or helper program may sign or answer for the person. "never": on a
// desktop ssh-keygen would open a helper window instead of asking here.
const signingEnv = () => ({
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("SSH_"))),
    SSH_ASKPASS_REQUIRE: "never",
});

// A key without a passphrase signs without asking anybody. It is the one that opens
// with an empty passphrase; security keys are no exception. Any other trouble with
// the file (255) is left to the signing itself, which says what is wrong.
function passphraseProblem(): string | undefined {
    const { status } = spawnSync(SSH_KEYGEN, ["-y", "-P", "", "-f", keyFile()], { env: signingEnv(), stdio: "ignore", timeout: 10_000 });
    if (status === 0) return `The key ${keyFile()} has no passphrase, so it would sign without asking you. Add one (ssh-keygen -p -f ${keyFile()}).`;
    return status === null ? `${SSH_KEYGEN} could not check that the key has a passphrase.` : undefined;
}

function hasTerminal(): boolean {
    try {
        fs.closeSync(fs.openSync("/dev/tty", "r+"));
        return true;
    } catch {
        return false;
    }
}

// The plan comes from the side that checks. Its ID is what gets signed, so it must
// really stand for the command that is shown.
function isPlanFor(plan: Plan, intent: string, input: unknown): boolean {
    const { planId, ...draft } = plan;
    const hash = (v: unknown) => sha256Hex(stableStringify(v ?? null));
    return planId === hash(draft) && plan.intent === intent && plan.inputHash === hash(input) && hash(stepToSign(plan)?.input) === hash(input);
}

// Adds a signature when the side that checks asks for one.
// problem: it can't be signed, and nothing ran.
export function signApproval<A extends Partial<StepApproval>>(
    approval: A,
    asked: { signing: SigningAnswer | undefined; plan: Plan; repoRoot: string; intent: string; input: unknown }
): { approval: A } | { problem: string } {
    const { signing, plan, repoRoot, intent, input } = asked;
    // "broken" goes on unsigned: the refusal then says why and leaves a receipt.
    // A daemon from before signed approvals gives no answer, and would run this unsigned.
    // One from before the key records says "off" when only the key file is gone.
    if ((!signing || signing.state === "off") && stepToSign(plan) && new SignedApprovals().status(repoRoot).state !== "off") {
        return { problem: "This command needs a signed approval, but the daemon is an older version that doesn't check it. Restart the daemon." };
    }
    // eslint-disable-next-line no-console
    if (signing?.state === "off") console.error(SIGNING_OFF_WARNING);
    const step = signing?.state === "on" ? stepToSign(plan) : undefined;
    if (signing?.state !== "on" || !step) return { approval };

    if (!isPlanFor(plan, intent, input)) return { problem: "The plan to sign is not for this command." };
    if (!hasTerminal()) return { problem: "This command needs a signed approval, and the passphrase can only be typed in a terminal." };
    if (!fs.existsSync(keyFile())) return { problem: `This command needs a signed approval, but there is no key at ${keyFile()}.` };
    const noPassphrase = passphraseProblem();
    if (noPassphrase) return { problem: noPassphrase };

    // eslint-disable-next-line no-console
    console.error([
        "You are signing this:",
        `  Command:  ${visible(intent)}`,
        ...(input === undefined ? [] : [`  Details:  ${visible(JSON.stringify(input))}`]),
        `  Repo:     ${visible(repoRoot)}`,
        `  Risk:     ${plan.riskClass}`,
        `  Reason:   ${visible(String(approval.reason))}`,
        ...(signing.keyChange ? [`  New key:  ${visible(String(signing.keyChange.key))}, valid from ${visible(String(signing.keyChange.validAfter))}`] : []),
        ...(approval.allowDirty ? ["  Allowed:  uncommitted changes in the repo"] : []),
        "Valid for this one action, until 5 minutes after you started the command.",
    ].join("\n"));

    const text = approvalText({ repoRoot, capability: step.tool.name, planId: plan.planId, stepId: step.id }, approval, signing.number, signing.keyChange);
    const r = spawnSync(SSH_KEYGEN, ["-q", "-Y", "sign", "-f", keyFile(), "-n", SIGNATURE_NAMESPACE], {
        input: text, env: signingEnv(), encoding: "utf8", stdio: ["pipe", "pipe", "inherit"],
    });
    if (r.status !== 0 || !r.stdout) return { problem: "The approval was not signed." };
    return { approval: { ...approval, signature: { number: signing.number, value: r.stdout, ...(signing.keyChange ? { keyChange: signing.keyChange } : {}) } } };
}
