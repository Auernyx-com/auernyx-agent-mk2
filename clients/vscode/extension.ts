import * as vscode from "vscode";
import { createCore } from "../../core/server";
import * as fs from "fs";
import * as path from "path";
import { DAEMON_BUSY, DAEMON_CHANGED, DAEMON_OTHER_REPO, DAEMON_OUTDATED, DAEMON_UNAUTHORIZED, DAEMON_UNROUTABLE, isSameFolder, tryRunViaDaemon } from "../../core/daemonClient";
import { Approval, createHumanApproval } from "../../core/approvals";
import { loadConfig } from "../../core/config";
import { Plan, planForIntent } from "../../core/planner";
import { CapabilityName, getCapabilityMeta } from "../../core/policy";
import { reportedFailure, stillLockedMessage } from "../../core/reportedFailure";
import { runLifecycle } from "../../core/runLifecycle";
import { isJudgmentActive } from "../../core/provenance";
import { isAuernyxRepo, notAuernyxRepo } from "../../core/sealState";

/**
 * Auernyx Mk2 - VS Code Extension
 * 
 * This is one of two independent agents in Mk2:
 * 1. VS Code Extension (this file) - for VS Code users
 * 2. Headless Agent (clients/cli/*) - for CLI and browser UI users
 * 
 * The VS Code extension operates independently and does not require the daemon.
 * 
 * Execution flow:
 * - First attempts to delegate to daemon (if running) for optional shared state
 * - Runs locally if the daemon was never reached, or the person picks "Run locally"
 * - Read-only plans are approved automatically; any other plan is shown first
 * - Uses VS Code APIs for UI (input boxes, dialogs, status bar)
 */

function getJudgmentClipArtLines(): string[] {
    // CLIP ART DROP-IN SECTION
    // Paste ASCII art lines here later to visually enhance the Judgment banner.
    // Keep it plain text (no ANSI colors); this renders in an Output Channel.
    return [];
}

async function tryOpenJudgmentArt(repoRoot: string, channel: vscode.OutputChannel): Promise<void> {
    // IMAGE DROP-IN SECTION
    // If you want to use a real image (like the one you attached), place it at:
    //   <repoRoot>/clients/vscode/aeurnyx socal face.png
    //   <repoRoot>/clients/vscode/obsedeansjudgement.png
    // or (fallback)
    //   <repoRoot>/assets/judgment.png
    // VS Code can render PNGs directly in an editor tab.
    const candidates = [
        vscode.Uri.joinPath(vscode.Uri.file(repoRoot), "clients", "vscode", "aeurnyx socal face.png"),
        vscode.Uri.joinPath(vscode.Uri.file(repoRoot), "clients", "vscode", "obsedeansjudgement.png"),
        vscode.Uri.joinPath(vscode.Uri.file(repoRoot), "assets", "judgment.png")
    ];

    let found: vscode.Uri | null = null;
    for (const uri of candidates) {
        try {
            await vscode.workspace.fs.stat(uri);
            found = uri;
            break;
        } catch {
            // continue
        }
    }

    if (!found) {
        channel.appendLine(`(Judgment art not found. Checked: ${candidates.map((u) => u.fsPath).join(" | ")})`);
        return;
    }

    channel.appendLine(`Judgment art: ${found.fsPath}`);
    // Open the image (best-effort). This is intentionally non-blocking UX.
    await vscode.commands.executeCommand("vscode.open", found);
}

// The daemon answered the plan, then went away before any step was sent.
const DAEMON_GONE = "daemon_gone";
const READ_ONLY_DAEMON = "write_disabled: the daemon was started without writes enabled";
// Nothing ran, so a read-only command may still run here if the person says so.
const NOTHING_RAN_TITLES: Record<string, string> = {
    [DAEMON_BUSY]: "DAEMON BUSY",
    [DAEMON_GONE]: "DAEMON STOPPED",
    [DAEMON_CHANGED]: "DAEMON CHANGED",
    [DAEMON_OTHER_REPO]: "DAEMON IS FOR ANOTHER REPO",
    [DAEMON_OUTDATED]: "DAEMON NEEDS A RESTART",
    // Most often a daemon started for another repo: each repo saves its own secret.
    [DAEMON_UNAUTHORIZED]: "DAEMON DID NOT ACCEPT THE SECRET"
};

// Every step counts: a plan can start with a read-only preview and then write.
function isReadOnlyPlan(plan: Plan): boolean {
    return plan.steps.length > 0 && plan.steps.every(
        (s) => s.type === "READ_ONLY" && getCapabilityMeta(s.tool?.name)?.readOnly === true
    );
}

// VS Code sends only the typed words, so a write that takes details (which
// snapshot, which suggestion) would silently ignore them. These run without any.
const WRITES_WITHOUT_DETAILS: ReadonlySet<CapabilityName> = new Set<CapabilityName>([
    "baselinePre",
    "governanceSelfTest",
    "governanceUnlock",
    "skjoldrFirewallExportBaseline",
    "mondayInfractionReview" // without details it only lists what is open
]);
const NEEDS_DETAILS = "needs_details";
const NOT_CONNECTED = "not_connected";

function needsDetails(plan: Plan, apply: boolean): boolean {
    return plan.steps.some((s) =>
        s.tool.name === "searchDocPreview" // can't even preview without a document
        || (apply && s.type !== "READ_ONLY" && !WRITES_WITHOUT_DETAILS.has(s.tool.name)));
}

// Refused before anyone is asked to approve it.
function refusedUpFront(plan: Plan, apply: boolean): { code: string; reason: string } | undefined {
    // Neither can work yet: capabilities/docker.ts always refuses, and
    // capabilities/skadiLeadScan.ts doesn't send the token its worker requires.
    if (plan.steps.some((s) => s.tool.name === "docker")) {
        return { code: NOT_CONNECTED, reason: "Docker isn't connected: this version has no Docker module, so the command can't do anything yet. Nothing ran." };
    }
    if (plan.steps.some((s) => s.tool.name === "skadiLeadScan")) {
        return { code: NOT_CONNECTED, reason: "Skadi isn't connected: its worker requires an admin token that Auernyx doesn't send yet, so a scan would be turned away. Nothing ran." };
    }
    if (needsDetails(plan, apply)) {
        return { code: NEEDS_DETAILS, reason: "VS Code can't pass on the details this command takes, such as which item to change. Nothing ran." };
    }
    return undefined;
}

// What an infraction review found; undefined for any other command.
function infractionReviewLines(outputs: unknown): string[] | undefined {
    if (!Array.isArray(outputs)) return undefined;
    const output = outputs.map((o) => o?.output).find((o) => o?.status === "awaiting_disposition" || o?.status === "no_open_infractions");
    if (!output) return undefined;
    if (output.status === "no_open_infractions") return ["No open infractions."];
    const open: Array<{ summary?: string }> = Array.isArray(output.infractions) ? output.infractions : [];
    return [
        `${open.length} open infraction(s) listed in the Auernyx panel. No decisions were recorded.`,
        ...open.map((i) => String(i.summary)),
        "To record decisions, send them as input through the daemon API (/plan, then /step)."
    ];
}

type PlanApproval = Approval & { acknowledgedRollbackPointIds?: string[] };

// null: the person did not approve.
async function getPlanApproval(
    plan: Plan,
    options: { repoRoot: string; via: "daemon" | "local"; apply: boolean }
): Promise<PlanApproval | null> {
    const readOnly = isReadOnlyPlan(plan);
    // Read-only in the policy, but it logs what it finds when writes are enabled.
    const logsFindings = plan.steps.some((s) => s.tool.name === "fenerisPrep");
    if (readOnly && !logsFindings) return createHumanApproval("read-only auto-approved");

    const apply = options.apply && !readOnly;
    const detail = [
        apply ? "This will make changes."
            : logsFindings ? "This may add entries to the Feneris infraction log."
            : "Preview only: nothing will be changed.",
        "",
        `Command: ${plan.intent}`,
        `Repo: ${options.repoRoot}`,
        `Runs: ${options.via === "daemon" ? "through the daemon" : "in VS Code, without the daemon"}`,
        ...plan.steps.map((s) => `${s.id}: ${s.tool.name} (${s.type})`),
        `Risk: ${plan.riskClass}`,
        ...(apply ? plan.requiredEvidence.map((e) => `You confirm: ${e.description}`) : []),
        ...(apply ? plan.rollbackPoints.map((r) => `To undo: ${r.description}`) : [])
    ].join("\n");

    // A modal box adds its own Cancel button.
    const pick = await vscode.window.showWarningMessage(
        apply ? "Approve these changes?" : readOnly ? "Approve this command?" : "Approve this preview?",
        { modal: true, detail },
        "Approve"
    );
    if (pick !== "Approve") return null;

    const reason = await vscode.window.showInputBox({
        prompt: `Reason for approving ${plan.steps.map((s) => s.tool.name).join(", ")}`,
        placeHolder: apply ? "Why are you allowing this change?" : "Why are you running this?",
        ignoreFocusOut: true,
        validateInput: (v) => (v.trim().length > 0 ? null : "Reason is required")
    });
    if (!reason?.trim()) return null;
    if (!apply) return createHumanApproval(reason.trim());

    // Typed by the person, never filled in for them. If none is configured,
    // the write is refused with that reason.
    const expected = loadConfig(options.repoRoot).governance.approverIdentity.trim();
    let identity: string | undefined;
    if (expected) {
        identity = (await vscode.window.showInputBox({
            prompt: `Approver identity required. Type identity (expected: ${expected})`,
            ignoreFocusOut: true,
            validateInput: (v) => (v.trim().length > 0 ? null : "Identity is required")
        }))?.trim();
        if (!identity) return null;
    }

    // The audit record of a governance unlock says APPLY was typed, so it must be.
    if (plan.riskClass === "HIGH") {
        const typed = await vscode.window.showInputBox({
            prompt: "High risk: type APPLY to go ahead",
            ignoreFocusOut: true,
            validateInput: (v) => (v === "APPLY" ? null : "Type APPLY, in capitals")
        });
        if (typed !== "APPLY") return null;
    }

    return {
        ...createHumanApproval(reason.trim(), { identity, apply: true, confirm: "APPLY" }),
        // The rollback notes were shown in the box above.
        acknowledgedRollbackPointIds: plan.rollbackPoints.map((r) => r.id)
    };
}

// After a receipt failure: list what the finished steps did, so nobody re-runs
// a write that already happened.
function appendStepOutputs(channel: vscode.OutputChannel, outputs: unknown): void {
    if (!Array.isArray(outputs) || outputs.length === 0) return;
    channel.appendLine("Steps that already ran:");
    channel.appendLine(JSON.stringify(outputs, null, 2));
}

type RefusalLike = { code?: string; reason?: string } | undefined;

function refusalSummary(refusal: RefusalLike): { code: string; reason: string } {
    const code = String(refusal?.code ?? "refused");
    return { code, reason: String(refusal?.reason ?? code) };
}

function nextValidStateForRefusal(code: string, reason: string, mayHaveRun: boolean): string {
    if (/receipt_(unavailable|incomplete):/.test(reason)) {
        return "Free disk space or fix permissions on .auernyx/receipts. Check which steps already ran before trying again.";
    }
    if (mayHaveRun) return "Open the receipt and check what ran before trying again.";
    if (code === DAEMON_BUSY) return "Wait for the daemon to finish, then try again.";
    if (reason === "preflight_git_dirty") return "Commit or stash your changes, then try again.";
    if (reason === "preflight_git_unavailable") return "Make sure git is installed and this folder is a git repo, then try again.";
    if (reason === READ_ONLY_DAEMON) return "Restart the daemon with AUERNYX_WRITE_ENABLED=1, or stop it to run this in VS Code.";
    if (reason === "risk_tolerance_insufficient") return "High-risk commands need the Kintsugi risk tolerance at CONTROLLED. To propose that with the CLI: propose apply enable-riskTolerance-controlled --apply (it asks you to type APPLY).";
    if (reason.includes("approverIdentity not configured")) return "Set governance.approverIdentity in config/auernyx.config.json first. On a sealed repo that edit needs a re-seal.";
    if (reason.startsWith("SEALED_APPROVER_MISMATCH")) return "Type the approver identity exactly as named in the seal, not as in an edited config.";
    if (reason.startsWith("AUDIT_INVARIANT_VIOLATION: Ledger integrity")) return "Put logs/ledger.ndjson back from a backup and try again. After that, run infraction review.";
    if (reason.startsWith("this command needs a signed approval")) return "VS Code can't sign yet: run and approve this one from the terminal, with the CLI.";
    if (reason.startsWith("signing_records_unreadable")) return "Fix the permissions on .auernyx and logs, or put the damaged files back from a backup.";
    if (reason.startsWith("signing_key_expired")) return "Accept a new key from the terminal, with the CLI: signing accept-key.";
    if (reason.startsWith("no_authority")) return "Type the approver identity exactly as set in config/auernyx.config.json (governance.approverIdentity).";
    if (code === "REFUSE_JUDGMENT_ACTIVE" || reason === "obsidian_judgment_active") return "Monitor-only: run Scan/Memory; fix provenance or enable write to create genesis.";
    if (code === "approval_required" || code === "step_approval_required") return "Provide explicit approval (human) for the requested capability.";
    if (code === DAEMON_CHANGED || code === DAEMON_GONE) return "Nothing ran. Try again.";
    if (code === NEEDS_DETAILS) return "For rollback, propose and skjoldr, use the CLI. For anything else, send the details as input through the daemon API (/plan, then /step).";
    if (code === NOT_CONNECTED) return "Nothing to do here: Auernyx has to be changed first to support this command.";
    if (code === DAEMON_OTHER_REPO) return "Stop that daemon, or start one for this repo, then try again.";
    if (code === DAEMON_OUTDATED) return "Restart the daemon, then try again.";
    if (code === "REFUSE_SYSTEM_LOCKED") return "Nothing but memory, self-test, unlock and re-seal runs until this is cleared. Find out why it closed, then run governance unlock with the CLI.";
    if (code === "REFUSE_NOT_ALLOWLISTED") return "This command is not on the list in config/allowlist.json, or that file is missing or damaged. On a sealed repo, turning it on needs a re-seal.";
    if (code === "REFUSE_BY_COMMAND") return "The command itself refused; the reason above says why.";
    if (code === "COMMAND_FAILED") return "The command hit an error; the reason above says what went wrong.";
    if (code === "REFUSE_WRITE_GATE_MISSING") return "Set AUERNYX_WRITE_ENABLED=1 and use an Apply command/flag.";
    if (code === "REFUSE_CANON_NOT_IGNORED") return "Add .canon/ and var/canon/ to .gitignore, then retry Apply.";
    if (code === "PRECONDITIONS_NOT_MET") return "Ensure git is available and working tree is clean (or explicitly allow dirty for apply).";
    return "Try a read-only command (Scan/Memory) or open the receipt for details.";
}

async function showRefused(
    repoRoot: string,
    channel: vscode.OutputChannel,
    refusal: RefusalLike,
    receiptDirPath?: string,
    mayHaveRun = false
): Promise<void> {
    const { code, reason } = refusalSummary(refusal);
    // "Refused" would read as "nothing happened".
    const title = mayHaveRun ? "CHECK THE RECEIPT" : code === "COMMAND_FAILED" ? "FAILED" : "REFUSED";
    channel.appendLine(title);
    channel.appendLine(`Reason: ${reason}`);
    channel.appendLine(`Next valid state: ${nextValidStateForRefusal(code, reason, mayHaveRun)}`);

    const receiptFinal = receiptDirPath
        ? vscode.Uri.joinPath(vscode.Uri.file(receiptDirPath), "final.json")
        : undefined;
    const hasFinal = receiptFinal ? await uriExists(receiptFinal) : false;

    const buttons: string[] = [];
    if (code === "REFUSE_JUDGMENT_ACTIVE") buttons.push("Run Scan (Monitor)");
    if (receiptDirPath) buttons.push(hasFinal ? "Open Receipt" : "Reveal Receipt");
    buttons.push("Dismiss");

    const picked = await vscode.window.showErrorMessage(
        title,
        { modal: true, detail: `${code}\n${reason}\n\nNext valid state: ${nextValidStateForRefusal(code, reason, mayHaveRun)}` },
        ...buttons
    );

    if (picked === "Run Scan (Monitor)") {
        await vscode.commands.executeCommand("auernyx.scanRepo");
        return;
    }

    if ((picked === "Open Receipt" || picked === "Reveal Receipt") && receiptDirPath) {
        if (picked === "Open Receipt" && hasFinal && receiptFinal) {
            await vscode.commands.executeCommand("vscode.open", receiptFinal);
            return;
        }
        await vscode.commands.executeCommand("revealFileInOS", vscode.Uri.file(receiptDirPath));
        return;
    }

    void repoRoot;
}

async function uriExists(uri: vscode.Uri): Promise<boolean> {
    try {
        await vscode.workspace.fs.stat(uri);
        return true;
    } catch {
        return false;
    }
}

async function pickRepoRoot(): Promise<string | undefined> {
    const folders = vscode.workspace.workspaceFolders;
    if (!folders || folders.length === 0) return undefined;

    // Prefer a folder that looks like the Auernyx Mk2 repo root.
    // This avoids accidentally treating a parent workspace (e.g. c:\Projects) as the repoRoot.
    for (const folder of folders) {
        const marker = vscode.Uri.joinPath(folder.uri, "config", "auernyx.config.json");
        if (await uriExists(marker)) return folder.uri.fsPath;
    }

    // Fallback to first folder if no marker is found.
    return folders[0].uri.fsPath;
}

export async function activate(context: vscode.ExtensionContext) {
    const repoRoot = await pickRepoRoot();

    if (!repoRoot) {
        vscode.window.showWarningMessage("Auernyx: No workspace open.");
        return;
    }

    const root: string = repoRoot;

    // VS Code starts this in every folder it opens. In any other repo, leave no
    // files behind; a command only says why it does nothing.
    if (!isAuernyxRepo(root)) {
        for (const name of ["ask", "askApply", "scanRepo", "fenerisPrep", "fenerisPrepApply"]) {
            context.subscriptions.push(vscode.commands.registerCommand(`auernyx.${name}`, async () => {
                vscode.window.showWarningMessage(`Auernyx: ${notAuernyxRepo(root)} Reload the window after adding one.`);
            }));
        }
        return;
    }

    const core = createCore(root);

    const rails = vscode.window.createOutputChannel("Auernyx");
    context.subscriptions.push(rails);

    const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);

    const uiState: {
        repoRoot: string;
        status: "READY" | "RUNNING" | "REFUSED";
        lastIntent?: string;
        lastReasonCode?: string;
        lastReceiptPath?: string;
    } = {
        repoRoot: root,
        status: isJudgmentActive(root) ? "REFUSED" : "READY",
    };

    const renderStatus = () => {
        status.text = `Auernyx: ${uiState.status}`;
        status.tooltip = [
            `Where: ${uiState.repoRoot}`,
            "What: Ask Auernyx • Scan Repo • Prepare Feneris Port",
            "Why no: REFUSED is intentional; follow the Next valid state",
            uiState.lastIntent ? `Last intent: ${uiState.lastIntent}` : undefined,
            uiState.lastReasonCode ? `Last reason: ${uiState.lastReasonCode}` : undefined,
            uiState.lastReceiptPath ? `Last receipt: ${uiState.lastReceiptPath}` : undefined
        ].filter(Boolean).join("\n");
    };

    renderStatus();
    status.show();
    context.subscriptions.push(status);

    if (isJudgmentActive(root)) {
        const judgmentChannel = vscode.window.createOutputChannel("Auernyx Judgment");
        context.subscriptions.push(judgmentChannel);

        for (const line of getJudgmentClipArtLines()) judgmentChannel.appendLine(line);
        judgmentChannel.appendLine("You know what you did.");
        judgmentChannel.show(true);

        // Best-effort: show dropped-in image art if present.
        void tryOpenJudgmentArt(root, judgmentChannel);
    }

    async function runWithRails(params: {
        intent: string;
        daemonInput?: unknown;
        apply?: boolean;
    }): Promise<void> {
        uiState.status = "RUNNING";
        uiState.lastIntent = params.intent;
        uiState.lastReasonCode = undefined;
        uiState.lastReceiptPath = undefined;
        renderStatus();

        rails.show(true);
        rails.appendLine("Step 1: Intake");
        rails.appendLine(`Intent: ${params.intent}`);

        try {
            rails.appendLine("Step 2: Check");

            const opts = {
                repoRoot: root,
                onSlowStep: () => rails.appendLine("Daemon is still working. Closing this won't stop the run."),
            };
            const apply = params.apply === true;
            const notApproved = async () => {
                uiState.status = "REFUSED";
                uiState.lastReasonCode = "approval_required";
                renderStatus();
                await showRefused(root, rails, { code: "approval_required", reason: "User did not approve" });
            };
            const refuseUpFront = async (refusal: { code: string; reason: string }) => {
                uiState.status = "REFUSED";
                uiState.lastReasonCode = refusal.code;
                renderStatus();
                await showRefused(root, rails, refusal);
            };
            // True if a step reported a failure, which is then shown.
            const showReportedFailure = async (outputs: unknown, receiptDirPath?: string): Promise<boolean> => {
                const reason = reportedFailure(outputs);
                if (!reason) return false;
                uiState.status = "REFUSED";
                uiState.lastReasonCode = "reported_failure";
                renderStatus();
                appendStepOutputs(rails, outputs);
                await showRefused(root, rails, { code: "reported_failure", reason }, receiptDirPath, true);
                return true;
            };
            const sayRan = (name: string, plan: Plan | undefined, outputs: unknown) => {
                const previewOnly = plan !== undefined && !apply && !isReadOnlyPlan(plan);
                const review = infractionReviewLines(outputs);
                const message = previewOnly ? `Preview only, nothing changed (${name}).` : review?.[0] ?? [`Ran ${name}.`, stillLockedMessage(outputs)].filter(Boolean).join(" ");
                rails.appendLine(message);
                for (const line of review?.slice(1) ?? []) rails.appendLine(line);
                vscode.window.showInformationMessage(`Auernyx: ${message}`);
            };

            // Try daemon first. Without an approval it only answers with the plan.
            let daemon = await tryRunViaDaemon(opts, params.intent, params.daemonInput);
            const daemonPlan = daemon?.error === "step_approval_required"
                ? (daemon.result as { plan?: Plan } | undefined)?.plan
                : undefined;
            if (daemon && daemonPlan) {
                const daemonRepoRoot = daemon.daemonRepoRoot;
                if (!daemonRepoRoot) {
                    daemon = {
                        ok: false,
                        error: DAEMON_OUTDATED,
                        reason: "The daemon is an older version that doesn't say which repo it works on. Restart it to use it from VS Code. Nothing ran."
                    };
                } else if (!isSameFolder(daemonRepoRoot, root)) {
                    daemon = {
                        ok: false,
                        error: DAEMON_OTHER_REPO,
                        reason: `The daemon works on ${daemonRepoRoot}, but VS Code has ${root} open. Nothing ran.`
                    };
                } else {
                    const upFront = refusedUpFront(daemonPlan, apply);
                    if (upFront) return await refuseUpFront(upFront);
                    const approval = await getPlanApproval(daemonPlan, { repoRoot: root, via: "daemon", apply });
                    if (!approval) return await notApproved();
                    daemon = await tryRunViaDaemon(
                        { ...opts, approved: { planId: daemonPlan.planId, daemonRepoRoot } },
                        params.intent, params.daemonInput, approval
                    ) ?? { ok: false, error: DAEMON_GONE, reason: "The daemon went away before the command was sent. Nothing ran." };
                }
            }

            const sayUnroutable = () => {
                vscode.window.showInformationMessage(`Auernyx: Unroutable intent: "${params.intent}"`);
                uiState.status = "READY";
                renderStatus();
            };
            if (daemon?.reason === DAEMON_UNROUTABLE) {
                rails.appendLine("Capability: (unroutable)");
                return sayUnroutable();
            }

            const capability = core.router.route({ raw: params.intent });
            const localPlan = capability ? planForIntent(core.router, params.intent, params.daemonInput) : undefined;

            const nothingRanTitle = NOTHING_RAN_TITLES[daemon?.error ?? ""];
            if (daemon && nothingRanTitle && localPlan && isReadOnlyPlan(localPlan)) {
                const why = daemon.reason ?? "Nothing ran.";
                rails.appendLine(`${nothingRanTitle}: ${why}`);
                const picked = await vscode.window.showErrorMessage(nothingRanTitle, { modal: true, detail: why }, "Run locally", "Dismiss");
                if (picked !== "Run locally") {
                    uiState.status = "READY";
                    uiState.lastReasonCode = daemon.error;
                    renderStatus();
                    return;
                }
                rails.appendLine("Running locally, without the daemon.");
                daemon = null;
            }
            if (daemon !== null) {
                // VS Code may have writes enabled; it is the daemon that doesn't.
                if (daemon.reason === "write_disabled") daemon.reason = READ_ONLY_DAEMON;
                uiState.lastReceiptPath = daemon.receiptDirPath;
                if (daemon.ledgerProblem) rails.appendLine(`WARNING: ${daemon.ledgerProblem}`);
                if (!daemon.ok) {
                    uiState.status = "REFUSED";
                    uiState.lastReasonCode = String(daemon.error ?? "daemon_error");
                    renderStatus();
                    if (daemon.reason) appendStepOutputs(rails, daemon.result);
                    await showRefused(root, rails, { code: daemon.error ?? "daemon_error", reason: daemon.reason ?? daemon.error ?? "daemon error" }, daemon.receiptDirPath, daemon.mayHaveRun);
                    return;
                }

                rails.appendLine("Step 3: Receipt");
                rails.appendLine("Via: daemon");
                if (daemon.receiptDirPath) rails.appendLine(`Receipt: ${daemon.receiptDirPath}`);
                const outputs = (daemon.result as { outputs?: unknown } | undefined)?.outputs;
                if (await showReportedFailure(outputs, daemon.receiptDirPath)) return;
                sayRan(daemon.capability ?? "capability", daemonPlan, outputs);
                uiState.status = "READY";
                renderStatus();
                return;
            }

            rails.appendLine(`Capability: ${capability ?? "(unroutable)"}`);
            if (!localPlan) return sayUnroutable();

            const upFront = refusedUpFront(localPlan, apply);
            if (upFront) return await refuseUpFront(upFront);
            const approval = await getPlanApproval(localPlan, { repoRoot: root, via: "local", apply });
            if (!approval) return await notApproved();

            const lifecycle = await runLifecycle({
                router: core.router,
                ctx: { repoRoot: root, sessionId: core.sessionId, ledger: core.ledger },
                intent: params.intent,
                input: params.daemonInput,
                stepApprovals: localPlan.steps.map((s) => ({ ...approval, stepId: s.id })),
            });

            rails.appendLine("Step 3: Receipt");
            rails.appendLine(`Receipt: ${lifecycle.receipt?.dirPath ?? "(none)"}`);
            uiState.lastReceiptPath = lifecycle.receipt?.dirPath;
            if (lifecycle.ledgerProblem) rails.appendLine(`WARNING: ${lifecycle.ledgerProblem}`);

            if (!lifecycle.ok) {
                uiState.status = "REFUSED";
                uiState.lastReasonCode = String(lifecycle.refusal?.code ?? lifecycle.refusal?.reason ?? "refused");
                renderStatus();
                if (lifecycle.receiptFailure) appendStepOutputs(rails, lifecycle.result);
                await showRefused(root, rails, lifecycle.refusal, lifecycle.receipt?.dirPath, Boolean(lifecycle.writesStarted));
                return;
            }

            if (await showReportedFailure(lifecycle.result, lifecycle.receipt?.dirPath)) return;

            uiState.status = "READY";
            renderStatus();
            sayRan(String(lifecycle.capability ?? capability), localPlan, lifecycle.result);

            rails.appendLine("\nCloseout reminder:");
            rails.appendLine("Run baseline pre-check at start, baseline post-check at end of workday; SHA-256 hash + verify + push to git before closing.");
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            rails.appendLine("ERROR");
            rails.appendLine(msg);
            uiState.status = "REFUSED";
            uiState.lastReasonCode = msg;
            renderStatus();
            vscode.window.showErrorMessage(`Auernyx: ${msg}`);
        }
    }

    context.subscriptions.push(
        vscode.commands.registerCommand("auernyx.ask", async () => {
            const input = await vscode.window.showInputBox({ prompt: "Auernyx (one verb): scan | memory | baseline pre | baseline post | feneris | …" });
            if (!input) return;

            await runWithRails({ intent: input, apply: false });
        }),

        vscode.commands.registerCommand("auernyx.askApply", async () => {
            const input = await vscode.window.showInputBox({ prompt: "Auernyx APPLY (armed): scan | memory | baseline pre | baseline post | feneris | …" });
            if (!input) return;

            await runWithRails({ intent: input, apply: true });
        }),

        vscode.commands.registerCommand("auernyx.scanRepo", async () => {
            await runWithRails({ intent: "scan", apply: false });
        }),

        vscode.commands.registerCommand("auernyx.fenerisPrep", async () => {
            await runWithRails({ intent: "feneris", apply: false });
        }),

        vscode.commands.registerCommand("auernyx.fenerisPrepApply", async () => {
            await runWithRails({ intent: "feneris", apply: true });
        })
    );

    console.log("Auernyx Agent loaded.");
}

export function deactivate() {}
