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
    // eslint-disable-next-line no-console
    if (signing?.state === "off") console.error(SIGNING_OFF_WARNING);
    // A daemon from before signed approvals gives no answer, and would run this unsigned.
    if (!signing && stepToSign(plan) && new SignedApprovals().keyFile().state !== "off") {
        return { problem: "This command needs a signed approval, but the daemon is an older version that doesn't check it. Restart the daemon." };
    }
    const step = signing?.state === "on" ? stepToSign(plan) : undefined;
    if (signing?.state !== "on" || !step) return { approval };

    if (!isPlanFor(plan, intent, input)) return { problem: "The plan to sign is not for this command." };
    if (!hasTerminal()) return { problem: "This command needs a signed approval, and the passphrase can only be typed in a terminal." };
    if (!fs.existsSync(keyFile())) return { problem: `This command needs a signed approval, but there is no key at ${keyFile()}.` };

    // eslint-disable-next-line no-console
    console.error([
        "You are signing this:",
        `  Command:  ${visible(intent)}`,
        ...(input === undefined ? [] : [`  Details:  ${visible(JSON.stringify(input))}`]),
        `  Repo:     ${visible(repoRoot)}`,
        `  Risk:     ${plan.riskClass}`,
        `  Reason:   ${visible(String(approval.reason))}`,
        ...(approval.allowDirty ? ["  Allowed:  uncommitted changes in the repo"] : []),
        "Valid for this one action, until 5 minutes after you started the command.",
    ].join("\n"));

    const text = approvalText({ repoRoot, capability: step.tool.name, planId: plan.planId, stepId: step.id }, approval, signing.number);
    // No agent or helper program may sign or answer for the person. "never": on a
    // desktop ssh-keygen would open a helper window instead of asking here.
    const env = {
        ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("SSH_"))),
        SSH_ASKPASS_REQUIRE: "never",
    };
    const r = spawnSync(SSH_KEYGEN, ["-q", "-Y", "sign", "-f", keyFile(), "-n", SIGNATURE_NAMESPACE], {
        input: text, env, encoding: "utf8", stdio: ["pipe", "pipe", "inherit"],
    });
    if (r.status !== 0 || !r.stdout) return { problem: "The approval was not signed." };
    return { approval: { ...approval, signature: { number: signing.number, value: r.stdout } } };
}
