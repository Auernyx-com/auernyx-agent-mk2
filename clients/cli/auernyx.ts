#!/usr/bin/env node

/**
 * Auernyx Mk2 - Headless CLI Client
 * 
 * This is one of two independent agents in Mk2:
 * 1. VS Code Extension (clients/vscode/extension.ts) - for VS Code users
 * 2. Headless Agent (this file + auernyx-daemon.ts) - for CLI and browser UI users
 * 
 * The headless agent operates independently and does not require VS Code.
 * 
 * Execution flow:
 * - First attempts to delegate to daemon (if running) for shared state
 * - Falls back to local execution if daemon unavailable
 * - No VS Code dependencies - uses readline for interactive approval
 */

import { createCore } from "../../core/server";
import { DAEMON_BUSY, tryRunViaDaemon } from "../../core/daemonClient";
import { createHumanApproval } from "../../core/approvals";
import { capabilityRequiresApproval, CapabilityName, getCapabilityMeta } from "../../core/policy";
import { runLifecycle } from "../../core/runLifecycle";
import { loadConfig } from "../../core/config";
import { planForIntent } from "../../core/planner";
import { reportedFailure } from "../../core/reportedFailure";
import { isAuernyxRepo, notAuernyxRepo } from "../../core/sealState";
import { DISPOSITION_DECISIONS } from "../../core/monday";
import * as readline from "readline";

function planLooksReadOnly(plan: any): boolean {
    const steps = plan?.steps;
    if (!Array.isArray(steps) || steps.length === 0) return false;
    return steps.every((s: any) => String(s?.type ?? "").toUpperCase() === "READ_ONLY");
}

async function promptApproval(capability: string): Promise<string | null> {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const question = (q: string) => new Promise<string>((resolve) => rl.question(q, resolve));

    try {
        const answer = (await question(`Approval required for ${capability}. Type a reason (or leave blank to cancel): `)).trim();
        return answer.length > 0 ? answer : null;
    } finally {
        rl.close();
    }
}

async function promptText(prompt: string): Promise<string | null> {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const question = (q: string) => new Promise<string>((resolve) => rl.question(q, resolve));

    try {
        const answer = (await question(prompt)).trim();
        return answer.length > 0 ? answer : null;
    } finally {
        rl.close();
    }
}

function usageAndExit(): never {
    // eslint-disable-next-line no-console
    console.error(
        [
            "Usage:",
            "  auernyx <intent...>",
            "",
            "Common examples:",
            "  auernyx scan [<path>]",
            "  auernyx memory",
            "  auernyx baseline pre",
            "  auernyx rollback list [--limit <n>]",
            "  auernyx rollback restore <KGS_ID> [--policy-only]",
            "  auernyx propose [--limit <n>]",
            "  auernyx propose apply <SUGGESTION_ID>",
            "  auernyx governance self-test",
            "  auernyx governance unlock [--accept-loss <hash>]",
            "  auernyx infraction review [--id <ID> --decision <confirmed|closed|false_positive|waived>]",
            "  auernyx analyze dependency --package <NAME> --from <VERSION> --to <VERSION>",
            "  auernyx skjoldr status",
            "  auernyx skjoldr apply-profile <NAME>",
            "  auernyx skjoldr apply-ruleset <FILE>",
            "  auernyx skjoldr export-baseline",
            "  auernyx skjoldr restore-baseline [--snapshot <FILE>] [--hash <SHA256>]",
            "",
            "Non-interactive approvals:",
            "  --reason <TEXT>         Approval reason (skips prompts)",
            "  --identity <TEXT>       Approver identity (when required)",
            "  --apply                 Arm mutating operations (required)",
            "  --allow-dirty           Allow apply on dirty working tree",
            "  --confirm APPLY         The typed word high-risk commands and 'propose apply' need",
            "                          with --apply; without it you are asked for it",
            "",
            "Execution routing:",
            "  --no-daemon             Force local execution (skip daemon)",
            "  --local                 Alias for --no-daemon",
            "",
            "Exit codes:",
            "  0  ran, and its own answer is OK",
            "  1  wrong usage          2  no such command",
            "  3  refused              4  not approved",
            "  5  something ran or may have: check the receipt, don't just retry",
            "  6  ran, but its own answer is a failure (ok:false or approved:false)",
            "  99 crashed"
        ].join("\n")
    );
    process.exit(1);
}

const VALUE_FLAGS = ["--reason", "--approve-reason", "--identity", "--confirm", "--limit", "--package", "--from", "--to", "--ecosystem", "--accept-loss", "--snapshot", "--hash", "--id", "--decision"];
const SWITCHES = ["--apply", "--allow-dirty", "--no-daemon", "--local", "--policy-only"];

type Flags = ReadonlyMap<string, string>;

// The words of the command, apart from the flags and what belongs to them. A
// reason or a name must never pick the command or count as a flag.
function parseArgv(argv: string[]): { words: string[]; flags: Flags } {
    const stop = (problem: string): never => {
        // eslint-disable-next-line no-console
        console.error(`${problem}. Nothing ran. Run auernyx --help for the list.`);
        process.exit(1);
    };
    const words: string[] = [];
    const flags = new Map<string, string>();
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === "--help" || arg === "-h") usageAndExit();
        if (SWITCHES.includes(arg)) {
            flags.set(arg, "");
        } else if (VALUE_FLAGS.includes(arg)) {
            const value = argv[++i];
            if (value === undefined || SWITCHES.includes(value) || VALUE_FLAGS.includes(value)) {
                stop(`${arg} needs a value${value === undefined ? "" : `, but ${value} comes next`}`);
            }
            flags.set(arg, value);
        } else if (arg.startsWith("--")) {
            stop(`Unknown flag ${arg}`);
        } else {
            words.push(arg);
        }
    }
    return { words, flags };
}

function parseIntFlag(flags: Flags, name: string): number | undefined {
    const raw = flags.get(name);
    if (raw === undefined) return undefined;
    const n = Number(raw);
    return Number.isFinite(n) ? n : undefined;
}

function parseApprovalFlags(flags: Flags): {
    nonInteractive: boolean;
    reason?: string;
    identity?: string;
    apply: boolean;
    allowDirty: boolean;
    confirm?: "APPLY";
} {
    const reason = (flags.get("--reason") ?? flags.get("--approve-reason"))?.trim();
    return {
        nonInteractive: !!reason,
        reason,
        identity: flags.get("--identity")?.trim(),
        apply: flags.has("--apply"),
        allowDirty: flags.has("--allow-dirty"),
        confirm: flags.get("--confirm") === "APPLY" ? "APPLY" : undefined
    };
}

function buildStructuredInput(words: string[], flags: Flags): { daemonInput: unknown; daemonIntent: string; controlled: boolean } {
    if (words.length === 0) usageAndExit();

    const primary = (words[0] ?? "").toLowerCase();

    // Default: no structured input, pass through raw intent.
    let daemonIntent = words.join(" ").trim();
    let daemonInput: unknown = undefined;
    let controlled = false;

    if (primary === "scan") {
        const target = words[1];
        if (typeof target === "string") daemonInput = { targetDir: target };
        return { daemonInput, daemonIntent, controlled };
    }

    if (primary === "analyze" && (words[1] ?? "").toLowerCase() === "dependency") {
        // Only the fixed words are routed: a package name could contain any other command's.
        daemonIntent = "analyze dependency";
        daemonInput = {
            packageName: flags.get("--package"),
            oldVersion: flags.get("--from"),
            newVersion: flags.get("--to"),
            ecosystem: flags.get("--ecosystem")
        };
        return { daemonInput, daemonIntent, controlled };
    }

    if (primary === "rollback") {
        const action = (words[1] ?? "list").toLowerCase();
        if (action === "list") {
            const limit = parseIntFlag(flags, "--limit");
            daemonInput = { action: "list", ...(typeof limit === "number" ? { limit } : {}) };
            return { daemonInput, daemonIntent, controlled };
        }
        if (action === "restore") {
            const kgsId = (words[2] ?? "").trim();
            if (!kgsId) {
                // eslint-disable-next-line no-console
                console.error("Missing KGS_ID for rollback restore");
                process.exit(1);
            }
            daemonInput = { action: "restore", kgsId, ...(flags.has("--policy-only") ? { policyOnly: true } : {}) };
            controlled = true;
            return { daemonInput, daemonIntent, controlled };
        }
        return { daemonInput, daemonIntent, controlled };
    }

    if (primary === "propose") {
        const sub = (words[1] ?? "").toLowerCase();
        const limit = parseIntFlag(flags, "--limit");

        if (sub === "apply") {
            const suggestionId = (words[2] ?? "").trim();
            if (!suggestionId) {
                // eslint-disable-next-line no-console
                console.error("Missing SUGGESTION_ID for propose apply");
                process.exit(1);
            }
            daemonInput = {
                apply: true,
                suggestionId,
                ...(typeof limit === "number" ? { limit } : {})
            };

            // Ensure the router maps this to proposeFixes.
            daemonIntent = `propose fixes apply ${suggestionId}`;
            controlled = true;
            return { daemonInput, daemonIntent, controlled };
        }

        daemonInput = { ...(typeof limit === "number" ? { limit } : {}) };
        // Ensure routing is stable.
        daemonIntent = "propose fixes";
        return { daemonInput, daemonIntent, controlled };
    }

    if (primary === "governance") {
        const sub = (words[1] ?? "").toLowerCase();
        if (sub === "self-test" || sub === "selftest") {
            daemonIntent = "governance self-test";
        } else if (sub === "unlock") {
            daemonIntent = "governance unlock";
            const acceptLoss = flags.get("--accept-loss");
            if (acceptLoss !== undefined) daemonInput = { acceptLoss };
        }
        return { daemonInput, daemonIntent, controlled };
    }

    if (primary === "infraction") {
        const id = flags.get("--id")?.trim();
        const decision = flags.get("--decision")?.trim();
        if (id === undefined && decision === undefined) return { daemonInput, daemonIntent, controlled };
        if (!id || !DISPOSITION_DECISIONS.some((d) => d === decision)) {
            // eslint-disable-next-line no-console
            console.error(`A decision needs --id <ID> and --decision <${DISPOSITION_DECISIONS.join("|")}>. Nothing ran.`);
            process.exit(1);
        }
        const rationale = (flags.get("--reason") ?? flags.get("--approve-reason"))?.trim();
        daemonInput = { dispositions: [{ infraction_id: id, decision, ...(rationale ? { rationale } : {}) }] };
        daemonIntent = "infraction review";
        return { daemonInput, daemonIntent, controlled };
    }

    if (primary === "skjoldr") {
        const sub = (words[1] ?? "").toLowerCase();
        if (sub === "status") {
            daemonIntent = "skjoldr status";
            return { daemonInput, daemonIntent, controlled };
        }

        if (sub === "apply-profile") {
            const profile = (words[2] ?? "").trim();
            if (!profile) {
                // eslint-disable-next-line no-console
                console.error("Missing profile name for skjoldr apply-profile");
                process.exit(1);
            }
            daemonInput = { profile };
            daemonIntent = `skjoldr apply profile ${profile}`;
            controlled = true;
            return { daemonInput, daemonIntent, controlled };
        }

        if (sub === "apply-ruleset") {
            const rulesetPath = (words[2] ?? "").trim();
            if (!rulesetPath) {
                // eslint-disable-next-line no-console
                console.error("Missing ruleset file path for skjoldr apply-ruleset");
                process.exit(1);
            }
            daemonInput = { rulesetPath };
            daemonIntent = `skjoldr apply ruleset file ${rulesetPath}`;
            controlled = true;
            return { daemonInput, daemonIntent, controlled };
        }

        if (sub === "export-baseline") {
            daemonIntent = "skjoldr export baseline";
            return { daemonInput, daemonIntent, controlled };
        }

        if (sub === "restore-baseline") {
            const snapshot = flags.get("--snapshot");
            const hash = flags.get("--hash");
            daemonInput = {
                ...(snapshot ? { baselineSnapshotPath: snapshot } : {}),
                ...(hash ? { baselineSnapshotHash: hash } : {})
            };
            daemonIntent = "skjoldr restore baseline";
            controlled = true;
            return { daemonInput, daemonIntent, controlled };
        }

        return { daemonInput, daemonIntent, controlled };
    }

    return { daemonInput, daemonIntent, controlled };
}

function buildNextCommandHint(args: {
    raw: string;
    effectiveControlled: boolean;
    identityRequiredForControlled: boolean;
    hasNoDaemon: boolean;
    hasReason: boolean;
    hasConfirmApply: boolean;
    hasApplyFlag: boolean;
    hasAllowDirtyFlag: boolean;
    hasIdentity: boolean;
}): string {
    const base = `auernyx ${args.raw}`.trim();
    const extra: string[] = [];

    if (!args.hasNoDaemon) extra.push("--local");
    if (args.effectiveControlled && !args.hasApplyFlag) extra.push("--apply");
    if (args.effectiveControlled && args.hasAllowDirtyFlag) extra.push("--allow-dirty");

    // For controlled operations, provide a non-interactive copy/paste path.
    if (args.effectiveControlled && !args.hasReason) extra.push('--reason "<WHY>"');
    if (args.effectiveControlled && args.identityRequiredForControlled && !args.hasIdentity) extra.push('--identity "<IDENTITY>"');

    return extra.length ? `${base} ${extra.join(" ")}` : base;
}

// After a receipt failure: show what the finished steps did, so nobody re-runs
// a write that already happened.
function printStepOutputs(outputs: unknown): void {
    if (!Array.isArray(outputs) || outputs.length === 0) return;
    // eslint-disable-next-line no-console
    console.error("Steps that already ran:\n" + JSON.stringify(outputs, null, 2));
}

// The command ran, but its own answer is a failure. Scripts must see that too.
function exitIfReportedFailure(result: unknown): void {
    const failure = reportedFailure(result);
    if (!failure) return;
    // eslint-disable-next-line no-console
    console.error(failure);
    // Not process.exit(): that could cut off the result still being printed.
    process.exitCode = 6;
}

// --apply is enough for ordinary writes. A high-risk one, or a policy change,
// needs the word typed: here, or as --confirm APPLY in a script.
// enter-failed-closed only tightens, so it never has to wait for a word.
function needsTypedApply(riskClass: unknown, input: unknown): boolean {
    if (riskClass !== "LOW" && riskClass !== "MEDIUM") return true;
    const proposal = input as { apply?: unknown; suggestionId?: unknown } | undefined;
    return proposal?.apply === true && proposal.suggestionId !== "enter-failed-closed";
}

async function confirmTypedApply(command: string, confirmFlag: "APPLY" | undefined): Promise<void> {
    if (confirmFlag === "APPLY") return;
    if (process.stdin.isTTY && (await promptText(`${command} needs a typed confirmation. Type APPLY to go ahead: `)) === "APPLY") return;
    // eslint-disable-next-line no-console
    console.error(`${command} needs APPLY typed, in capitals. In a script, add: --confirm APPLY. Nothing ran.`);
    process.exit(4);
}

function onSlowStep(): void {
    // eslint-disable-next-line no-console
    console.error("Daemon is still working. Stopping this command won't stop the run.");
}

async function main() {
    const repoRoot = process.cwd();
    const argv = process.argv.slice(2);
    const raw = argv.join(" ").trim();

    if (!raw) {
        // eslint-disable-next-line no-console
        console.error("Usage: auernyx <intent>");
        process.exit(1);
    }

    const { words, flags } = parseArgv(argv);

    if (!isAuernyxRepo(repoRoot)) {
        // eslint-disable-next-line no-console
        console.error(notAuernyxRepo(repoRoot));
        process.exit(3);
    }

    const noDaemon = flags.has("--no-daemon") || flags.has("--local") || process.env.AUERNYX_NO_DAEMON === "1";

    const approvalFlags = parseApprovalFlags(flags);

    // Minimal structured inputs (deterministic) for supported commands.
    const { daemonIntent, daemonInput, controlled } = buildStructuredInput(words, flags);

    const cfg = loadConfig(repoRoot);
    const identityRequiredForControlled = cfg.governance.approverIdentity.trim().length > 0;

    const hasReasonFlag = flags.has("--reason") || flags.has("--approve-reason");
    const hasConfirmApplyFlag = approvalFlags.confirm === "APPLY";
    const hasApplyFlag = approvalFlags.apply;
    const hasAllowDirtyFlag = approvalFlags.allowDirty;
    const hasIdentityFlag = flags.has("--identity");

    // Try daemon first (unless explicitly disabled).
    let daemonResp = noDaemon ? null : await tryRunViaDaemon({ repoRoot }, daemonIntent, daemonInput);
    if (daemonResp !== null) {
        if (
            daemonResp !== null &&
            !daemonResp.ok &&
            (daemonResp.error === "approval_required" || daemonResp.error === "step_approval_required")
        ) {
            const cap = daemonResp.capability ?? "capability";
            const capName = (typeof daemonResp.capability === "string" ? daemonResp.capability : undefined) as CapabilityName | undefined;
            const meta = capName ? getCapabilityMeta(capName) : undefined;
            const daemonPlan = (daemonResp as any)?.result?.plan;
            const effectiveControlled = controlled || (meta ? !meta.readOnly : !planLooksReadOnly(daemonPlan));

            // READ_ONLY: no prompts; still emits approvals for audit trail.
            const reasonInput = effectiveControlled
                ? (approvalFlags.nonInteractive ? approvalFlags.reason! : await promptApproval(cap))
                : (typeof approvalFlags.reason === "string" && approvalFlags.reason.trim().length > 0 ? approvalFlags.reason.trim() : "read-only auto-approved");
            if (effectiveControlled && !reasonInput) process.exit(4);
            const reason = typeof reasonInput === "string" && reasonInput.trim().length > 0 ? reasonInput.trim() : "read-only auto-approved";

            const identity = effectiveControlled && identityRequiredForControlled
                ? (approvalFlags.nonInteractive ? approvalFlags.identity : await promptText(`Approver identity required. Type identity (expected: ${cfg.governance.approverIdentity}): `))
                : null;
            if (effectiveControlled && identityRequiredForControlled && (!identity || identity.trim().length === 0)) process.exit(4);

            if (effectiveControlled && approvalFlags.apply && needsTypedApply(daemonPlan?.riskClass, daemonInput)) {
                await confirmTypedApply(cap, approvalFlags.confirm);
            }

            const daemonRollbackPointIds: string[] = effectiveControlled && approvalFlags.apply && Array.isArray(daemonPlan?.rollbackPoints)
                ? (daemonPlan.rollbackPoints as any[]).map((rp: any) => String(rp?.id ?? "")).filter(Boolean)
                : [];

            const approval = {
                ...createHumanApproval(reason, {
                    identity: identity ?? undefined,
                    apply: effectiveControlled && approvalFlags.apply ? true : undefined,
                    allowDirty: effectiveControlled && approvalFlags.apply && approvalFlags.allowDirty ? true : undefined,
                    confirm: effectiveControlled && approvalFlags.apply ? "APPLY" : undefined
                }),
                ...(daemonRollbackPointIds.length > 0 ? { acknowledgedRollbackPointIds: daemonRollbackPointIds } : {}),
            };

            const retry = await tryRunViaDaemon({ repoRoot, onSlowStep }, daemonIntent, daemonInput, approval);
            if (retry === null) {
                // daemon disappeared before any step was sent; fall through to local
                daemonResp = null;
            } else {
                daemonResp = retry;
            }
        }

        // If we ended up with write_disabled from a read-only daemon, reroute controlled ops locally.
        // This is not a bypass: local execution still requires approvals + confirm APPLY.
        if (daemonResp !== null && !daemonResp.ok && String(daemonResp.error ?? "").trim() === "write_disabled") {
            const capName = (typeof daemonResp.capability === "string" ? daemonResp.capability : undefined) as CapabilityName | undefined;
            const meta = capName ? getCapabilityMeta(capName) : undefined;
            const effectiveControlled = controlled || (meta ? !meta.readOnly : false);

            if (effectiveControlled) {
                const next = buildNextCommandHint({
                    raw,
                    effectiveControlled,
                    identityRequiredForControlled,
                    hasNoDaemon: noDaemon,
                    hasReason: hasReasonFlag,
                    hasConfirmApply: hasConfirmApplyFlag,
                    hasApplyFlag,
                    hasAllowDirtyFlag,
                    hasIdentity: hasIdentityFlag
                });

                // Informational only: we're about to recover by routing locally.
                // Use stdout so scripts don't treat this as a failure.
                // eslint-disable-next-line no-console
                console.log("NOTICE: Controlled op hit read-only daemon; routing locally.");
                // eslint-disable-next-line no-console
                console.log("NEXT (copy/paste): " + next);
                daemonResp = null;
            }
        }

        if (daemonResp !== null) {
            // eslint-disable-next-line no-console
            if (daemonResp.ledgerProblem) console.error(daemonResp.ledgerProblem);
            if (!daemonResp.ok) {
                // eslint-disable-next-line no-console
                console.error(daemonResp.error ?? "daemon error");
                if (daemonResp.reason) {
                    // eslint-disable-next-line no-console
                    console.error(daemonResp.reason);
                    printStepOutputs(daemonResp.result);
                }
                if (daemonResp.error === DAEMON_BUSY) {
                    // eslint-disable-next-line no-console
                    console.error("Try again shortly. For a read-only command, --local runs it without the daemon.");
                }
                // 5: something ran or may have, so a script must not just retry.
                process.exit(daemonResp.mayHaveRun ? 5 : 3);
            }

            // eslint-disable-next-line no-console
            console.log(JSON.stringify({ capability: daemonResp.capability, result: daemonResp.result }, null, 2));
            exitIfReportedFailure(daemonResp.result);
            return;
        }
    }

    const core = createCore(repoRoot);
    const capability = core.router.route({ raw: daemonIntent });
    if (!capability) {
        // eslint-disable-next-line no-console
        console.error(`Unroutable intent: ${daemonIntent}\nStart with the command itself, for example: auernyx governance self-test`);
        process.exit(2);
    }

    const localInput = daemonInput;

    // Mutating steps require confirm=APPLY at execution time.
    const meta = getCapabilityMeta(capability as CapabilityName);
    const effectiveControlled = controlled || !meta.readOnly;

    // Governed execution requires per-step approvals.
    // READ_ONLY: auto-approve to remove production friction while keeping receipts/auditability.
    const reasonInput = effectiveControlled
        ? (approvalFlags.nonInteractive ? approvalFlags.reason! : await promptApproval(capability))
        : (typeof approvalFlags.reason === "string" && approvalFlags.reason.trim().length > 0 ? approvalFlags.reason.trim() : "read-only auto-approved");
    if (effectiveControlled && !reasonInput) process.exit(4);
    const reason = typeof reasonInput === "string" && reasonInput.trim().length > 0 ? reasonInput.trim() : "read-only auto-approved";

    const identity = effectiveControlled && identityRequiredForControlled
        ? (approvalFlags.nonInteractive ? approvalFlags.identity : await promptText(`Approver identity required. Type identity (expected: ${cfg.governance.approverIdentity}): `))
        : null;
    if (effectiveControlled && identityRequiredForControlled && (!identity || identity.trim().length === 0)) process.exit(4);

    const plan = planForIntent(core.router, daemonIntent, localInput);
    if (effectiveControlled && approvalFlags.apply && needsTypedApply(plan.riskClass, localInput)) {
        await confirmTypedApply(capability, approvalFlags.confirm);
    }

    const approval = createHumanApproval(reason, {
        identity: identity ?? undefined,
        apply: effectiveControlled && approvalFlags.apply ? true : undefined,
        allowDirty: effectiveControlled && approvalFlags.apply && approvalFlags.allowDirty ? true : undefined,
        confirm: effectiveControlled && approvalFlags.apply ? "APPLY" : undefined
    });

    const stepApprovals = plan.steps.map((s) => ({
        ...approval,
        stepId: s.id,
        ...(approvalFlags.apply && s.rollbackPointId
            ? { acknowledgedRollbackPointIds: [s.rollbackPointId] }
            : {}),
    }));

    const lifecycle = await runLifecycle({
        router: core.router,
        ctx: { repoRoot, sessionId: core.sessionId, ledger: core.ledger },
        intent: daemonIntent,
        input: localInput,
        stepApprovals,
    });

    if (!lifecycle.ok) {
        if (lifecycle.refusal?.code === "write_disabled" && effectiveControlled && !cfg.writeEnabled) {
            // eslint-disable-next-line no-console
            console.error("NEXT: Enable writes with AUERNYX_WRITE_ENABLED=1 or set writeEnabled:true in config/auernyx.config.json");
        }
        // eslint-disable-next-line no-console
        console.error(lifecycle.refusal?.code ?? lifecycle.refusal?.reason ?? "refused");
        // The reason is already on stderr (runLifecycle prints receipt failures).
        if (lifecycle.receiptFailure) printStepOutputs(lifecycle.result);
        if (lifecycle.writesStarted) {
            // eslint-disable-next-line no-console
            console.error(`${lifecycle.refusal?.reason}\nThese steps may have changed something, and it was not undone: ${lifecycle.writesStarted.join(",")}. Check the receipt before running this again: ${lifecycle.receipt?.dirPath}`);
        }
        process.exit(lifecycle.writesStarted ? 5 : 3);
    }

    // eslint-disable-next-line no-console
    console.log(JSON.stringify({ capability: lifecycle.capability, result: lifecycle.result, receipt: lifecycle.receipt }, null, 2));
    exitIfReportedFailure(lifecycle.result);
}

main().catch((err) => {
    // eslint-disable-next-line no-console
    console.error(err);
    process.exit(99);
});
