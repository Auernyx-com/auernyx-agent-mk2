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
import { DAEMON_BUSY, DAEMON_OTHER_REPO, DAEMON_OUTDATED, DAEMON_UNROUTABLE, isSameFolder, tryRunViaDaemon } from "../../core/daemonClient";
import { createHumanApproval } from "../../core/approvals";
import { capabilityRequiresApproval, CapabilityName, getCapabilityMeta } from "../../core/policy";
import { runLifecycle } from "../../core/runLifecycle";
import { loadConfig } from "../../core/config";
import { planForIntent } from "../../core/planner";
import { needsSignature, runsWithOldKey, SignedApprovals } from "../../core/signedApproval";
import { reportedFailure, stillLockedMessage } from "../../core/reportedFailure";
import { isAuernyxRepo, notAuernyxRepo } from "../../core/sealState";
import { DISPOSITION_DECISIONS } from "../../core/monday";
import { KEY_CHANGE_REASONS } from "../../core/signingRecords";
import * as fs from "fs";
import * as path from "path";
import * as readline from "readline";
import { signApproval } from "./signApproval";

function planLooksReadOnly(plan: any): boolean {
    const steps = plan?.steps;
    if (!Array.isArray(steps) || steps.length === 0) return false;
    return steps.every((s: any) => String(s?.type ?? "").toUpperCase() === "READ_ONLY");
}

function promptApproval(capability: string): Promise<string | null> {
    return promptText(`Approval required for ${capability}. Type a reason (or leave blank to cancel): `);
}

async function promptText(prompt: string): Promise<string | null> {
    // An earlier question may have used up piped input; it never closes twice.
    if (process.stdin.readableEnded) return null;
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    // Closed input is no answer. Without this, node would just stop with exit code 0.
    const question = (q: string) => new Promise<string>((resolve) => {
        rl.once("close", () => resolve(""));
        rl.question(q, resolve);
    });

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
            "  auernyx search doc preview <FILE>",
            "  auernyx search doc apply <FILE>",
            "  auernyx memory",
            "  auernyx baseline pre",
            "  auernyx rollback list [--limit <n>]",
            "  auernyx rollback restore <KGS_ID> [--policy-only]",
            "  auernyx propose [--limit <n>]",
            "  auernyx propose apply <SUGGESTION_ID>",
            "  auernyx governance self-test",
            "  auernyx governance unlock [--accept-loss <hash>]",
            "  auernyx provenance reseal --apply                 Shows what changed since the seal; seals nothing",
            "  auernyx provenance reseal --hash <HASH> --apply   Seals it, with the hash that was shown",
            `  auernyx signing accept-key [--why <${KEY_CHANGE_REASONS.join("|")}>]`,
            "                                                    Shows the key for signed approvals; add --apply to accept it",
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

const VALUE_FLAGS = ["--reason", "--approve-reason", "--identity", "--confirm", "--limit", "--package", "--from", "--to", "--ecosystem", "--accept-loss", "--snapshot", "--hash", "--id", "--decision", "--why"];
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

// The same path with the links in its folders followed, also when it doesn't exist (yet).
// A link in the last place stays: that is the file the person named.
function realFolder(p: string): string {
    const parent = path.dirname(p);
    if (parent === p) return p;
    try {
        return path.join(fs.realpathSync(parent), path.basename(p));
    } catch {
        return path.join(realFolder(parent), path.basename(p));
    }
}

function buildStructuredInput(words: string[], flags: Flags): { daemonInput: unknown; daemonIntent: string; controlled: boolean; preview?: boolean } {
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

    if (primary === "search" && /^doc(s|ument|uments)?$/i.test(words[1] ?? "")) {
        const sub = (words[2] ?? "").toLowerCase();
        const paths = words.slice(sub === "preview" || sub === "apply" ? 3 : 2);
        if (paths.length !== 1 || !paths[0].trim()) {
            // eslint-disable-next-line no-console
            console.error("search doc needs one file path. Put quotes around a path with spaces. Nothing ran.");
            process.exit(1);
        }
        // One file, one entry, however its path was typed. Outside the repo it starts with "..", or is a
        // full path on another Windows drive.
        const fromRepo = path.relative(realFolder(process.cwd()), realFolder(path.resolve(paths[0].trim())));
        daemonInput = { docPath: path.isAbsolute(fromRepo) ? ".." : fromRepo };
        // Only the fixed words are routed: a file named apply.md must not pick the write command.
        controlled = sub === "apply";
        daemonIntent = controlled ? "search doc apply" : "search doc preview";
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

    // The same words the router takes for a re-seal.
    if (/^((provenance )?re ?seal|provenancereseal)\b/.test(daemonIntent.toLowerCase().replace(/[-_\s]+/g, " "))) {
        const governanceHash = flags.get("--hash")?.trim();
        // Without the hash it stays a preview, so nobody seals what they have not seen.
        if (governanceHash !== undefined) daemonInput = { apply: true, governanceHash };
        controlled = true;
        return { daemonInput, daemonIntent, controlled };
    }

    // The same words the router takes for it.
    if (/^(signing accept key|approvalkeyaccept)\b/.test(daemonIntent.toLowerCase().replace(/[-_\s]+/g, " "))) {
        const why = flags.get("--why")?.trim();
        if (why !== undefined && !KEY_CHANGE_REASONS.some((r) => r === why)) {
            // eslint-disable-next-line no-console
            console.error(`--why must be one of: ${KEY_CHANGE_REASONS.join(", ")}. Nothing ran.`);
            process.exit(1);
        }
        const apply = flags.has("--apply");
        daemonInput = { ...(apply ? { apply } : {}), ...(why ? { why } : {}) };
        daemonIntent = "signing accept-key";
        controlled = true;
        return { daemonInput, daemonIntent, controlled, preview: !apply };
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

function exitNotApproved(command: string, missing: string, flag: string): never {
    // eslint-disable-next-line no-console
    console.error(`${command} needs ${missing}. Nothing ran. In a script, add: ${flag}`);
    process.exit(4);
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
    const stillLocked = stillLockedMessage(result);
    // eslint-disable-next-line no-console
    if (stillLocked) console.error(stillLocked);
    const failure = reportedFailure(result);
    if (!failure) return;
    // eslint-disable-next-line no-console
    console.error(failure);
    // Not process.exit(): that could cut off the result still being printed.
    process.exitCode = 6;
}

// --apply is enough for ordinary writes. A high-risk one, or a policy change,
// needs the word typed: here, or as --confirm APPLY in a script.
// Whatever needs a signature needs the word too.
function needsTypedApply(riskClass: unknown, capability: CapabilityName | undefined, input: unknown): boolean {
    if (riskClass !== "LOW" && riskClass !== "MEDIUM") return true;
    return capability !== undefined && needsSignature(capability, input);
}

// The name for the approval, or null when none is needed. A re-seal or a new key is approved by the
// person named in the seal, and the config, which may be what changed, can't say who that is.
async function askIdentity(capability: string, input: unknown, configured: string, given: { identity?: string; nonInteractive: boolean }): Promise<string | null> {
    const accept = capability === "approvalKeyAccept";
    const bySeal = accept || capability === "provenanceReseal";
    if ((!configured || accept) && !(bySeal && needsSignature(capability, input))) return null; // the preview needs no name
    const who = bySeal ? "the approver named in the seal" : `expected: ${configured}`;
    const identity = given.identity || (given.nonInteractive ? null : await promptText(`Approver identity required. Type identity (${who}): `));
    if (!identity?.trim()) exitNotApproved(capability, "the approver's identity", '--identity "<APPROVER>"');
    return identity;
}

function exitNotSigned(problem: string): never {
    // eslint-disable-next-line no-console
    console.error(`${problem} Nothing ran.`);
    process.exit(4);
}

async function confirmTypedApply(command: string, confirmFlag: "APPLY" | undefined): Promise<void> {
    if (confirmFlag === "APPLY") return;
    if (process.stdin.isTTY && (await promptText(`${command} needs a typed confirmation. Type APPLY to go ahead: `)) === "APPLY") return;
    // eslint-disable-next-line no-console
    console.error(`${command} needs APPLY typed, in capitals. In a script, add: --confirm APPLY. Nothing ran.`);
    process.exit(4);
}

function exitUnroutable(intent: string): never {
    // eslint-disable-next-line no-console
    console.error(`Unroutable intent: ${intent}\nStart with the command itself, for example: auernyx governance self-test`);
    process.exit(2);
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

    const keyLimit = new SignedApprovals().keyLimit(repoRoot);
    // eslint-disable-next-line no-console
    if (keyLimit) console.error(`WARNING: ${keyLimit.message}`);

    const noDaemon = flags.has("--no-daemon") || flags.has("--local") || process.env.AUERNYX_NO_DAEMON === "1";

    const approvalFlags = parseApprovalFlags(flags);

    // Minimal structured inputs (deterministic) for supported commands.
    const { daemonIntent, daemonInput, controlled, preview } = buildStructuredInput(words, flags);

    // The lifecycle runs a writing command only when armed. The input asks for no
    // change here, so a preview needs no --apply and no typed word.
    const armed = approvalFlags.apply || preview === true;

    const cfg = loadConfig(repoRoot);
    const configuredApprover = cfg.governance.approverIdentity.trim();

    // Try daemon first (unless explicitly disabled).
    let daemonResp = noDaemon ? null : await tryRunViaDaemon({ repoRoot }, daemonIntent, daemonInput);
    // It only has a plan so far. A daemon for another repo would run it there.
    const approved = {
        planId: (daemonResp?.result as { plan?: { planId?: string } } | undefined)?.plan?.planId,
        daemonRepoRoot: daemonResp?.daemonRepoRoot
    };
    if (daemonResp?.error === "step_approval_required") {
        if (!approved.daemonRepoRoot) {
            daemonResp = {
                ok: false,
                error: DAEMON_OUTDATED,
                reason: "The daemon is an older version that doesn't say which repo it works on. Restart it, or use --local. Nothing ran."
            };
        } else if (!isSameFolder(approved.daemonRepoRoot, repoRoot)) {
            daemonResp = {
                ok: false,
                error: DAEMON_OTHER_REPO,
                reason: `The daemon works on ${approved.daemonRepoRoot}, but you are in ${repoRoot}. Nothing ran. Stop that daemon, or start one for this repo. --local runs the command without the daemon.`
            };
        }
    }
    // A daemon from before the key limit would run this. Without it, it is refused here, with a receipt.
    if (keyLimit?.locked && daemonResp?.error === "step_approval_required" && daemonResp.capability
        && !runsWithOldKey(daemonResp.capability as CapabilityName, daemonInput)) daemonResp = null;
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
            if (effectiveControlled && !reasonInput) exitNotApproved(cap, "a reason", '--reason "<WHY>"');
            const reason = typeof reasonInput === "string" && reasonInput.trim().length > 0 ? reasonInput.trim() : "read-only auto-approved";

            const identity = effectiveControlled ? await askIdentity(cap, daemonInput, configuredApprover, approvalFlags) : null;

            if (effectiveControlled && approvalFlags.apply && needsTypedApply(daemonPlan?.riskClass, capName, daemonInput)) {
                await confirmTypedApply(cap, approvalFlags.confirm);
            }

            const daemonRollbackPointIds: string[] = effectiveControlled && armed && Array.isArray(daemonPlan?.rollbackPoints)
                ? (daemonPlan.rollbackPoints as any[]).map((rp: any) => String(rp?.id ?? "")).filter(Boolean)
                : [];

            let approval = {
                ...createHumanApproval(reason, {
                    identity: identity ?? undefined,
                    apply: effectiveControlled && armed ? true : undefined,
                    allowDirty: effectiveControlled && armed && approvalFlags.allowDirty ? true : undefined,
                    confirm: effectiveControlled && armed ? "APPLY" : undefined
                }),
                ...(daemonRollbackPointIds.length > 0 ? { acknowledgedRollbackPointIds: daemonRollbackPointIds } : {}),
            };

            if (approval.apply && approved.daemonRepoRoot) {
                const signing = (daemonResp.result as any)?.signing;
                const signed = signApproval(approval, { signing, plan: daemonPlan, repoRoot: approved.daemonRepoRoot, intent: daemonIntent, input: daemonInput });
                if ("problem" in signed) exitNotSigned(signed.problem);
                approval = signed.approval;
            }

            const retry = await tryRunViaDaemon({ repoRoot, onSlowStep, approved }, daemonIntent, daemonInput, approval);
            if (retry === null) {
                // daemon disappeared before any step was sent; fall through to local
                daemonResp = null;
            } else {
                daemonResp = retry;
            }
        }

        if (daemonResp !== null) {
            // eslint-disable-next-line no-console
            if (daemonResp.ledgerProblem) console.error(daemonResp.ledgerProblem);
            if (!daemonResp.ok) {
                if (daemonResp.reason === DAEMON_UNROUTABLE) exitUnroutable(daemonIntent);
                // eslint-disable-next-line no-console
                console.error(daemonResp.error ?? "daemon error");
                if (daemonResp.reason) {
                    // eslint-disable-next-line no-console
                    console.error(daemonResp.reason);
                    printStepOutputs(daemonResp.result);
                }
                if (daemonResp.reason === "write_disabled") {
                    // eslint-disable-next-line no-console
                    console.error("NEXT: The daemon was started without writes enabled. To allow writes, restart it with AUERNYX_WRITE_ENABLED=1.");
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
    if (!capability) exitUnroutable(daemonIntent);

    const localInput = daemonInput;

    // Mutating steps require confirm=APPLY at execution time.
    const meta = getCapabilityMeta(capability as CapabilityName);
    const effectiveControlled = controlled || !meta.readOnly;

    // Governed execution requires per-step approvals.
    // READ_ONLY: auto-approve to remove production friction while keeping receipts/auditability.
    const reasonInput = effectiveControlled
        ? (approvalFlags.nonInteractive ? approvalFlags.reason! : await promptApproval(capability))
        : (typeof approvalFlags.reason === "string" && approvalFlags.reason.trim().length > 0 ? approvalFlags.reason.trim() : "read-only auto-approved");
    if (effectiveControlled && !reasonInput) exitNotApproved(capability, "a reason", '--reason "<WHY>"');
    const reason = typeof reasonInput === "string" && reasonInput.trim().length > 0 ? reasonInput.trim() : "read-only auto-approved";

    const identity = effectiveControlled ? await askIdentity(capability, localInput, configuredApprover, approvalFlags) : null;

    const plan = planForIntent(core.router, daemonIntent, localInput);
    if (effectiveControlled && approvalFlags.apply && needsTypedApply(plan.riskClass, capability, localInput)) {
        await confirmTypedApply(capability, approvalFlags.confirm);
    }

    const approval = createHumanApproval(reason, {
        identity: identity ?? undefined,
        apply: effectiveControlled && armed ? true : undefined,
        allowDirty: effectiveControlled && armed && approvalFlags.allowDirty ? true : undefined,
        confirm: effectiveControlled && armed ? "APPLY" : undefined
    });

    const stepApprovals = plan.steps.map((s) => ({
        ...approval,
        stepId: s.id,
        ...(armed && s.rollbackPointId
            ? { acknowledgedRollbackPointIds: [s.rollbackPointId] }
            : {}),
    }));
    // A plan that needs a signature has one step.
    if (approval.apply) {
        const signed = signApproval(stepApprovals[0], { signing: core.signing.forPlan(plan, repoRoot), plan, repoRoot: path.resolve(repoRoot), intent: daemonIntent, input: localInput });
        if ("problem" in signed) exitNotSigned(signed.problem);
        stepApprovals[0] = signed.approval;
    }

    const lifecycle = await runLifecycle({
        router: core.router,
        ctx: { repoRoot, sessionId: core.sessionId, ledger: core.ledger },
        intent: daemonIntent,
        input: localInput,
        stepApprovals,
    });

    if (!lifecycle.ok) {
        const reason = lifecycle.refusal?.reason;
        // eslint-disable-next-line no-console
        console.error(lifecycle.refusal?.code ?? "refused");
        // The reason is already on stderr (runLifecycle prints receipt failures).
        if (lifecycle.receiptFailure) printStepOutputs(lifecycle.result);
        // With writesStarted it is printed below.
        // eslint-disable-next-line no-console
        else if (reason && !lifecycle.writesStarted) console.error(reason);
        if (reason === "write_disabled") {
            // eslint-disable-next-line no-console
            console.error("NEXT: Enable writes with AUERNYX_WRITE_ENABLED=1.");
        }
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
