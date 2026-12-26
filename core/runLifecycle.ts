import * as fs from "fs";
import * as path from "path";
import type { Approval, StepApproval } from "./approvals";
import type { Router, RouterContext } from "./router";
import { legitimacyGate } from "./legitimacyGate";
import { planForIntent, type Plan, type PlanStep } from "./planner";
import { createReceiptWriter, ReceiptUnavailableError, writeRequestRecord, type ReceiptFailure, type ReceiptWriter } from "./receipts";
import { loadConfig } from "./config";
import { evidenceFromExternalRef, evidenceFromFileHash, evidenceFromPastedText, type Evidence } from "./evidence";
import { ApprovalRequiredError } from "./approvals";
import { activateJudgment, appendProvenanceAudit, clearJudgment, ensureGenesisRecord, recordSealedCopyIfMissing, verifyProvenance } from "./provenance";
import { sha256Hex, stableStringify } from "./crypto";
import { computeReceiptHash, RECEIPT_HASH_VERSION } from "./receiptHash";
import { gitStatusPorcelain, isDirtyPorcelain } from "./git";
import { canonGitignoreStatus, computePlanHash, computePseudoDiff, loadVsCodePolicy } from "./vscodePolicy";
import { GovernanceRefusalError, isBeforeAnyChange, isMarkedRefusal, RouterRefusalError, type RefusalRule } from "./governanceRefusal";
import { recordRefusalInfraction } from "./refusalInfraction";
import { approvalText } from "./signedApproval";
import { getApproverIdentity } from "./kintsugi/memory";

type DecisionCode = "OK_PREVIEW_ONLY" | "OK_APPLIED";
// Locked: the Kotlin verifier has the same list (DecisionCodes.kt).
type RefusalCode =
    | "REFUSE_SYSTEM_LOCKED"
    | "REFUSE_JUDGMENT_ACTIVE"
    | "REFUSE_NO_AUTHORITY"
    | "REFUSE_NOT_ALLOWLISTED"
    | "REFUSE_BY_COMMAND"
    | "REFUSE_WRITE_GATE_MISSING"
    | "REFUSE_PROTECTED_PATH"
    | "REFUSE_CANON_NOT_IGNORED"
    | "REFUSE_AUDIT_WEAKENING"
    | "REFUSE_AMBIGUOUS_REQUEST"
    // Not a refusal: the command hit an error.
    | "COMMAND_FAILED";

const notOkStatus = (code: string) => code === "COMMAND_FAILED" ? "FAILED" : "REFUSED";


export type RunLifecycleResult = {
    ok: boolean;
    capability?: string;
    plan?: Plan;
    result?: unknown;
    refusal?: { code: string; reason: string };
    missingStepIds?: string[];
    warnings?: string[];
    receipt?: { runId: string; dirPath: string };
    // Set when the receipt is missing or incomplete; ok is then always false.
    receiptFailure?: { file: string; code: string };
    // Set when the audit ledger or the infraction log could not take the entry for this run.
    ledgerProblem?: string;
    // Set when ok is false but these writing steps had started, so they may
    // have changed something. A gate refusal never sets it.
    writesStarted?: string[];
};

export type EvidenceInput =
    | { type: "pasted_text"; text: string; notes?: string }
    | { type: "file_hash"; path: string; notes?: string }
    | { type: "external_ref"; ref: string; notes?: string };

type RunLifecycleArgs = {
    router: Router;
    ctx: RouterContext;
    intent: string;
    input?: unknown;
    // Optional: execute only a single step from the planned steps.
    executeStepId?: string;
    // Legacy approval: for single-step plans (mapped to step-1), and for the
    // read-only steps of a longer plan that is not armed.
    approval?: Approval;
    // Preferred path: per-step approvals.
    stepApprovals?: StepApproval[];
    evidence?: EvidenceInput[];
    // The client's id for this request, saved in the receipt before any step.
    requestId?: string;
    // Only the plan is wanted (/plan): nothing runs, so nothing goes in the ledger
    // unless the plan itself is refused.
    planOnly?: boolean;
};

// What the run had done, kept outside executeRun so a receipt failure can say so.
type RunProgress = {
    receiptOpened: boolean;
    outputs: unknown[];
    completedStepIds: string[];
    runningStepId?: string;
    writesStarted: string[];
    // Set when the refusal also belongs in the Feneris infraction log.
    infractionRule?: RefusalRule;
};

// Placeholder reason for a run stopped only because its receipt failed;
// runLifecycle replaces it with the details.
const RECEIPT_STOP = "receipt_stop";

// Every client comes through here, so this is the one place a run or a refusal
// goes into the audit ledger.
export async function runLifecycle(args: RunLifecycleArgs): Promise<RunLifecycleResult> {
    const result = await runWithReceipt(args);
    const planGiven = args.planOnly && (result.ok || Boolean(result.missingStepIds));
    // A broken receipt already has its own entry.
    if (planGiven || result.receiptFailure) return result;
    return recordInLedger(args, result.ok ? "lifecycle.run" : "lifecycle.refused", {
        intent: args.intent,
        capability: result.capability,
        ...(args.executeStepId ? { stepId: args.executeStepId } : {}),
        ...(args.requestId ? { requestId: args.requestId } : {}),
        ...(result.ok ? {} : { refusal: result.refusal }),
        ...(result.writesStarted ? { writesStarted: result.writesStarted } : {}),
        receipt: result.receipt,
    }, result);
}

// Not saved is said in the reply; the run itself already happened.
function recordInLedger(args: RunLifecycleArgs, event: string, data: unknown, result: RunLifecycleResult): RunLifecycleResult {
    let problem: string | undefined;
    try {
        const entry = args.ctx.ledger?.append(args.ctx.sessionId, event, data) as { persisted?: boolean } | undefined;
        if (entry?.persisted === false) problem = "the entry was not saved";
    } catch (err) {
        problem = err instanceof Error ? err.message : String(err);
    }
    if (!problem) return result;
    // eslint-disable-next-line no-console
    console.error(`[ledger] ${event} NOT in the audit ledger (run ${result.receipt?.runId ?? "none"}): ${problem}`);
    return addLedgerProblem(result, `This run is not in the audit ledger: ${problem}. Its receipt has the record.`);
}

function addLedgerProblem(result: RunLifecycleResult, problem: string): RunLifecycleResult {
    return { ...result, ledgerProblem: [result.ledgerProblem, problem].filter(Boolean).join(" ") };
}

// Runs last, when the receipt has its final content. The run stays refused
// whether or not the infraction could be saved.
function recordInfraction(args: RunLifecycleArgs, rule: RefusalRule | undefined, result: RunLifecycleResult): RunLifecycleResult {
    const { refusal, receipt } = result;
    if (!rule || result.ok || !refusal || !receipt) return result;
    const problem = recordRefusalInfraction(args.ctx.repoRoot, { rule, capability: result.capability ?? "unknown", refusal, receipt });
    if (!problem) return result;
    // eslint-disable-next-line no-console
    console.error(`[feneris] refusal NOT in the infraction log (run ${receipt.runId}): ${problem}`);
    return addLedgerProblem(result, `This refusal is not in the Feneris infraction log: ${problem.replace(/\.$/, "")}. Its receipt has the record.`);
}

async function runWithReceipt(args: RunLifecycleArgs): Promise<RunLifecycleResult> {
    // Loaded first: a broken config throws before a receipt folder is made.
    const cfg = loadConfig(args.ctx.repoRoot);
    const vscodePolicy = loadVsCodePolicy(args.ctx.repoRoot);

    let receipt: ReceiptWriter;
    try {
        // Receipts are always-on for audit cleanliness.
        const writer = createReceiptWriter(args.ctx.repoRoot, { receiptsEnabled: true });
        if (!writer) throw new ReceiptUnavailableError({ file: "receipt folder", code: "disabled", detail: "receipts are disabled" });
        receipt = writer;
    } catch (err) {
        if (!(err instanceof ReceiptUnavailableError)) throw err;
        const refusal = { code: "REFUSE_AUDIT_WEAKENING", reason: `${err.message}; no steps run` };
        return reportReceiptFailure(args, err.failure, refusal, { ok: false });
    }

    const progress: RunProgress = { receiptOpened: false, outputs: [], completedStepIds: [], writesStarted: [] };
    const result = await executeRun(args, cfg, vscodePolicy, receipt, progress);
    if (progress.writesStarted.length && (!result.ok || receipt.failure())) result.writesStarted = progress.writesStarted;

    // Every return path passes here: no run reports success on a broken receipt.
    const failure = receipt.failure();
    if (!failure) return recordInfraction(args, progress.infractionRule, result);

    const parts = [`${progress.receiptOpened ? "receipt_incomplete" : "receipt_unavailable"}:${failure.file}:${failure.code}`];
    if (progress.completedStepIds.length) parts.push(`steps already run: ${progress.completedStepIds.join(",")}`);
    if (progress.runningStepId) parts.push(`step failed partway: ${progress.runningStepId}`);
    parts.push(progress.completedStepIds.length || progress.runningStepId ? "changes not undone" : "no steps run");

    // A run already refused for its own reason keeps that code and reason. A crash
    // keeps only its reason: the broken receipt is the audit problem.
    const own = result.refusal && result.refusal.reason !== RECEIPT_STOP ? result.refusal : undefined;
    const ownCode = own?.code === "COMMAND_FAILED" ? undefined : own?.code;
    const refusal = {
        code: ownCode ?? "REFUSE_AUDIT_WEAKENING",
        reason: [...(own ? [own.reason] : []), ...parts].join("; "),
    };
    receipt.replaceRecord("final.json", { ok: false, status: "REFUSED", decision_code: refusal.code, stage: "receipt", ...(progress.writesStarted.length ? { writesStarted: progress.writesStarted } : {}), refusal });
    correctGovernanceRecord(receipt, refusal);
    return recordInfraction(args, progress.infractionRule, reportReceiptFailure(args, failure, refusal, {
        ...result,
        ok: false,
        ...(progress.outputs.length ? { result: progress.outputs } : {}),
    }));
}

// governance.json is written before the last receipt files, so it can already
// say OK_* or COMMAND_FAILED with a valid hash when the receipt breaks. Turn it into the refusal.
function correctGovernanceRecord(receipt: ReceiptWriter, refusal: { code: string; reason: string }) {
    let record: any;
    try {
        record = JSON.parse(fs.readFileSync(path.join(receipt.dirPath, "governance.json"), "utf8"));
    } catch {
        return; // Missing or half-written: it claims nothing, and verify-receipts flags it.
    }
    const code = String(record?.decision_code);
    if (!code.startsWith("OK_") && code !== "COMMAND_FAILED") return;
    receipt.replaceRecord("governance.json", {
        ...record,
        decision_code: refusal.code,
        message: refusal.reason,
        receipt_hash_sha256: computeReceiptHash(refusal.code, record.plan_hash_sha256, record.diff_hash_sha256, refusal.reason),
    });
}

// The receipt can't hold this refusal, so it goes to stderr, the ledger when
// one is available, and the caller.
function reportReceiptFailure(
    args: RunLifecycleArgs,
    failure: ReceiptFailure,
    refusal: { code: string; reason: string },
    result: RunLifecycleResult
): RunLifecycleResult {
    // eslint-disable-next-line no-console
    console.error(`[receipts] ${refusal.code}: ${refusal.reason} (run ${result.receipt?.runId ?? "none"}): ${failure.detail}`);
    const receiptFailure = { file: failure.file, code: failure.code };
    return recordInLedger(args, "lifecycle.receipt_failed", {
        intent: args.intent,
        capability: result.capability,
        refusal,
        receipt: result.receipt,
        receiptFailure,
    }, { ...result, refusal, receiptFailure });
}

async function executeRun(
    args: RunLifecycleArgs,
    cfg: ReturnType<typeof loadConfig>,
    vscodePolicy: ReturnType<typeof loadVsCodePolicy>,
    receipt: ReceiptWriter,
    progress: RunProgress
): Promise<RunLifecycleResult> {
    // GOVERNANCE LAW (must remain true):
    // - Single execution path: all real execution flows through runLifecycle.
    // - Plan-based execution only: router will reject any unmarked execution.
    // - Step-scoped approvals: every executed step requires a StepApproval.
    // - Receipts are mandatory: success and refusal produce an end-to-end trail.
    //   No step starts, and no run reports success, once the receipt has failed.
    const classifyToCanonicalRefusal = (err: unknown): { code: RefusalCode; message: string; protectedPathViolation: boolean; rule?: RefusalRule } => {
        if (err instanceof RouterRefusalError) {
            return { code: err.code, message: err.message, protectedPathViolation: false, rule: err.rule };
        }

        if (err instanceof GovernanceRefusalError) {
            const { refusalReason, notes, whatWouldBeRequired } = err.refusal;
            const message = `${refusalReason}: ${notes ?? whatWouldBeRequired}`;
            // Protected path violations must be hard-coded to the canonical refusal code.
            if (refusalReason === "LEDGER_PROTECTION") return { code: "REFUSE_PROTECTED_PATH", message, protectedPathViolation: true, rule: "PROTECTED_PATH" };
            if (refusalReason === "AUDIT_INVARIANT_VIOLATION") return { code: "REFUSE_AUDIT_WEAKENING", message, protectedPathViolation: false, rule: "AUDIT_INVARIANT" };
            if (refusalReason === "NO_AUTHORITY") return { code: "REFUSE_NO_AUTHORITY", message, protectedPathViolation: false };
            return { code: "REFUSE_BY_COMMAND", message, protectedPathViolation: false };
        }

        if (err instanceof ApprovalRequiredError) {
            // Approval missing is treated as "not armed" => preview-only in this governance model.
            return { code: "REFUSE_WRITE_GATE_MISSING", message: "approval_required", protectedPathViolation: false };
        }

        const msg = err instanceof Error ? err.message : String(err);

        // Mapping rules (hard, deterministic)
        if (msg === "apply_flag_required" || msg === "confirm_required" || msg === "write_disabled") {
            return { code: "REFUSE_WRITE_GATE_MISSING", message: msg, protectedPathViolation: false };
        }

        if (msg === "canon_not_gitignored") {
            return { code: "REFUSE_CANON_NOT_IGNORED", message: msg, protectedPathViolation: false };
        }

        if (msg === "preflight_git_dirty" || msg === "preflight_git_unavailable") {
            // Keep code stable; put specifics in message/evidence.
            return { code: "REFUSE_WRITE_GATE_MISSING", message: msg, protectedPathViolation: false };
        }

        // Intent is ambiguous enough to risk side effects.
        if (msg === "ambiguous_side_effect_request") {
            return { code: "REFUSE_AMBIGUOUS_REQUEST", message: msg, protectedPathViolation: false };
        }

        if (msg === "risk_tolerance_insufficient") {
            return { code: "REFUSE_WRITE_GATE_MISSING", message: msg, protectedPathViolation: false };
        }

        if (msg === RECEIPT_STOP || isMarkedRefusal(err)) {
            return { code: "REFUSE_AUDIT_WEAKENING", message: msg, protectedPathViolation: false };
        }

        return { code: "COMMAND_FAILED", message: msg, protectedPathViolation: false };
    };

    const now = new Date();
    const timestampUtc = now.toISOString();
    const timestampLocal = now.toString();

    const captureGit = (name: "pre" | "post") => {
        const st = gitStatusPorcelain(args.ctx.repoRoot);
        receipt.writeJson(`git/status.${name}.json`, st);
        receipt.writeText(`git/status.${name}.porcelain.txt`, st.ok ? (st.porcelain ?? "") : `ERROR: ${st.error ?? "git_error"}`);
        return st;
    };

    const intake = { intent: args.intent, input: args.input };
    receipt.writeJson("intake.json", intake);
    if (args.requestId) writeRequestRecord(receipt, args.requestId, args.executeStepId);
    receipt.ensureEmptyFile("approvals.ndjson");
    receipt.ensureEmptyFile("toolcalls.ndjson");

    // A folder that won't take its first files is no receipt: stop here, before
    // provenance or any step touches anything.
    if (receipt.failure()) {
        return { ok: false, refusal: { code: "REFUSE_AUDIT_WEAKENING", reason: RECEIPT_STOP }, receipt: receipt.finalize() };
    }
    progress.receiptOpened = true;

    // Provenance verification happens before any human-facing response.
    // If provenance fails, enter Obsidian's Judgment and restrict privileged execution.
    const provenanceWriteEnabled = loadConfig(args.ctx.repoRoot).writeEnabled;
    ensureGenesisRecord(args.ctx.repoRoot, { writeEnabled: provenanceWriteEnabled });
    const prov = verifyProvenance(args.ctx.repoRoot);
    if (!prov.ok) {
        appendProvenanceAudit(args.ctx.repoRoot, { kind: "provenance.fail", data: prov });
        receipt.appendEvent("provenance.fail", prov);
        const marker = activateJudgment(args.ctx.repoRoot, prov);
        // Writes are refused anyway (the router checks the seal), but say so.
        if (!marker.written) receipt.appendEvent("judgment.write_failed", { error: marker.error });

        // Allow read-only intents to continue; refuse privileged operations.
        // We do not attempt to explain here beyond the refusal/receipt.
        const plannedCapability = args.router.route({ raw: args.intent }) ?? undefined;
        if (plannedCapability) {
            try {
                // Import lazily to avoid cycles: classify via planner/meta when executing.
                // Router enforcement will block non-readOnly anyway.
                void plannedCapability;
            } catch {
                // ignore
            }
        }
    } else {
        // Provenance ok => clear any prior judgment marker.
        clearJudgment(args.ctx.repoRoot);
        receipt.appendEvent("provenance.ok");
        // A seal from before sealed copies gets its copy now (config proven by hash).
        if (recordSealedCopyIfMissing(args.ctx.repoRoot, { writeEnabled: provenanceWriteEnabled }).written) {
            receipt.appendEvent("provenance.sealed_copy_restored");
        }
    }

    const gitPre = vscodePolicy.git_rules.capture_status_porcelain_pre ? captureGit("pre") : { ok: false, error: "git_capture_disabled" };

    // The reasons typed with an approval are part of the request too.
    const reasons = [args.approval, ...(Array.isArray(args.stepApprovals) ? args.stepApprovals : [])].map((a) => String(a?.reason ?? ""));
    const gate = [args.intent, ...reasons].map(legitimacyGate).find((g) => !g.ok) ?? { ok: true as const };
    if (!gate.ok) {
        const canon = canonGitignoreStatus(args.ctx.repoRoot);
        const gitPost = vscodePolicy.git_rules.capture_status_porcelain_post ? captureGit("post") : { ok: false, error: "git_capture_disabled" };

        const refusal = { code: "REFUSE_AMBIGUOUS_REQUEST" as const, message: `illegitimate_request:${gate.reason}` };
        receipt.writeJson("legitimacy.json", gate);
        receipt.appendEvent("refusal", refusal);
        receipt.writeJson("governance.json", {
            decision_code: refusal.code,
            write_gate: { env: cfg.writeEnabled, armed: false },
            git_porcelain_pre: gitPre.ok ? (gitPre.porcelain ?? "") : "",
            git_porcelain_post: gitPost.ok ? (gitPost.porcelain ?? "") : "",
            canon_gitignore_ok: canon.ok,
            protected_path_violation: false,
            plan_hash_sha256: "",
            diff_hash_sha256: "",
            receipt_hash_sha256: computeReceiptHash(refusal.code, "", "", refusal.message),
            receipt_hash_version: RECEIPT_HASH_VERSION,
            message: refusal.message,
            timestamp_local: timestampLocal,
            timestamp_utc: timestampUtc,
            repo_root: args.ctx.repoRoot,
            invocation: intake,
        });
        receipt.writeJson("final.json", { ok: false, status: "REFUSED", stage: "legitimacy", refusal: { code: refusal.code, reason: refusal.message } });
        const finalized = receipt.finalize();
        return {
            ok: false,
            refusal: { code: refusal.code, reason: refusal.message },
            receipt: finalized
        };
    }

    receipt.writeJson("legitimacy.json", gate);

    let plan: Plan;
    try {
        plan = planForIntent(args.router, args.intent, args.input);
    } catch (e) {
        const canon = canonGitignoreStatus(args.ctx.repoRoot);
        const gitPost = vscodePolicy.git_rules.capture_status_porcelain_post ? captureGit("post") : { ok: false, error: "git_capture_disabled" };
        const msg = e instanceof Error ? e.message : String(e);
        const refusal = { code: "REFUSE_AMBIGUOUS_REQUEST" as const, message: `unroutable_intent:${msg}` };
        receipt.appendEvent("unroutable", { intent: args.intent, error: msg });
        receipt.writeJson("governance.json", {
            decision_code: refusal.code,
            write_gate: { env: cfg.writeEnabled, armed: false },
            git_porcelain_pre: gitPre.ok ? (gitPre.porcelain ?? "") : "",
            git_porcelain_post: gitPost.ok ? (gitPost.porcelain ?? "") : "",
            canon_gitignore_ok: canon.ok,
            protected_path_violation: false,
            plan_hash_sha256: "",
            diff_hash_sha256: "",
            receipt_hash_sha256: computeReceiptHash(refusal.code, "", "", refusal.message),
            receipt_hash_version: RECEIPT_HASH_VERSION,
            message: refusal.message,
            timestamp_local: timestampLocal,
            timestamp_utc: timestampUtc,
            repo_root: args.ctx.repoRoot,
            invocation: intake,
        });
        receipt.writeJson("final.json", { ok: false, status: "REFUSED", stage: "planning", refusal: { code: refusal.code, reason: refusal.message } });
        const finalized = receipt.finalize();
        return {
            ok: false,
            refusal: { code: refusal.code, reason: refusal.message },
            receipt: finalized
        };
    }

    receipt.writeJson("plan.json", plan);

    const plannedCapability = plan.steps[0]?.tool?.name;
    const proposedFiles: string[] = (() => {
        switch (plannedCapability) {
            case "searchDocApply":
            case "searchDocPreview":
                return ["docs/SEARCH.md"];
            case "fenerisPrep":
                return [];
            case "baselinePre":
                return [
                    "artifacts/known_good/entries/*.kgs.json",
                    "artifacts/known_good/snapshots/<KGS_ID>/*",
                    ".auernyx/kintsugi/policy/history/*.policy.json",
                    ".auernyx/kintsugi/policy/active.policy.json",
                    ".auernyx/kintsugi/known_good/entries/*.kgs.json"
                ];
            case "baselinePost":
                return [];
            case "proposeFixes":
                return [".auernyx/kintsugi/policy/history/*.policy.json", ".auernyx/kintsugi/policy/active.policy.json"];
            case "governanceSelfTest":
                return ["logs/governance.lock.json"];
            case "governanceUnlock":
                // Also lifts Kintsugi FAILED_CLOSED (policy snapshot + active policy).
                return ["logs/governance.lock.json", ".auernyx/kintsugi/policy/history/*.policy.json", ".auernyx/kintsugi/policy/active.policy.json"];
            case "provenanceReseal":
                // Apply only; the preview writes nothing.
                return [".auernyx/provenance/seals/*.json", ".auernyx/provenance/sealed/*.json", ".auernyx/kintsugi/ledger/records/*"];
            case "approvalKeyAccept":
                // Apply only; the preview writes nothing.
                return [".auernyx/provenance/signing/*.json", ".auernyx/kintsugi/ledger/records/*"];
            case "rollbackKnownGood":
                return [".auernyx/kintsugi/policy/history/*.policy.json", ".auernyx/kintsugi/policy/active.policy.json"];
            default:
                return [];
        }
    })();

    const diffPreview = computePseudoDiff({ capability: plannedCapability as any, proposedFiles });
    const planHashSha256 = computePlanHash(plan);
    receipt.writeText("diff.preview.txt", diffPreview.text);
    receipt.writeJson("preview.json", {
        timestamp_local: timestampLocal,
        timestamp_utc: timestampUtc,
        repo_root: args.ctx.repoRoot,
        invocation: { intent: args.intent, input: args.input, executeStepId: args.executeStepId ?? null },
        proposed_files: proposedFiles,
        plan_hash_sha256: planHashSha256,
        diff_hash_sha256: diffPreview.sha256,
        plan_risk_class: plan.riskClass,
        rollback_points: plan.rollbackPoints,
    });

    // Rollback referential integrity: every step.rollbackPointId must resolve to a declared rollback point.
    // A dangling reference is a planning defect that undermines the audit trail.
    {
        const rollbackPointIds = new Set(plan.rollbackPoints.map((rp) => rp.id));
        const dangling = plan.steps
            .filter((s) => s.rollbackPointId && !rollbackPointIds.has(s.rollbackPointId))
            .map((s) => `${s.id}:${s.rollbackPointId}`);
        if (dangling.length > 0) {
            const gitPost = vscodePolicy.git_rules.capture_status_porcelain_post ? captureGit("post") : { ok: false, error: "git_capture_disabled" };
            const canonLocal = canonGitignoreStatus(args.ctx.repoRoot);
            const refusal: { code: RefusalCode; message: string; protectedPathViolation: boolean } = {
                code: "REFUSE_AUDIT_WEAKENING",
                message: `dangling_rollback_ref:${dangling.join(",")}`,
                protectedPathViolation: false
            };
            receipt.appendEvent("rollback.dangling_ref", { dangling });
            receipt.writeJson("governance.json", {
                decision_code: refusal.code,
                write_gate: { env: cfg.writeEnabled, armed: false },
                git_porcelain_pre: gitPre.ok ? (gitPre.porcelain ?? "") : "",
                git_porcelain_post: gitPost.ok ? (gitPost.porcelain ?? "") : "",
                canon_gitignore_ok: canonLocal.ok,
                protected_path_violation: false,
                plan_hash_sha256: planHashSha256,
                diff_hash_sha256: diffPreview.sha256,
                receipt_hash_sha256: computeReceiptHash(refusal.code, planHashSha256, diffPreview.sha256, refusal.message),
                receipt_hash_version: RECEIPT_HASH_VERSION,
                message: refusal.message,
                timestamp_local: timestampLocal,
                timestamp_utc: timestampUtc,
                repo_root: args.ctx.repoRoot,
                invocation: intake,
            });
            receipt.writeJson("final.json", { ok: false, status: "REFUSED", stage: "preflight", planId: plan.planId, refusal: { code: refusal.code, reason: refusal.message } });
            const finalized = receipt.finalize();
            return {
                ok: false,
                capability: plannedCapability,
                plan,
                refusal: { code: refusal.code, reason: refusal.message },
                receipt: finalized
            };
        }
    }

    // Ambiguity hard-stop for mutating intents that are too vague.
    const intentText = String(args.intent ?? "").trim().toLowerCase();
    const looksVague = /^(fix(\s+it)?|clean(\s+up)?|make\s+it\s+work|do\s+it|handle\s+it)\b/.test(intentText);
    const plannedIsMutating = plan.steps.some((s) => String(s.type).toUpperCase() !== "READ_ONLY");
    if (plannedIsMutating && looksVague) {
        const canon = canonGitignoreStatus(args.ctx.repoRoot);
        const gitPost = vscodePolicy.git_rules.capture_status_porcelain_post ? captureGit("post") : { ok: false, error: "git_capture_disabled" };
        const refusal: { code: RefusalCode; message: string; protectedPathViolation: boolean } = {
            code: "REFUSE_AMBIGUOUS_REQUEST",
            message: "ambiguous_side_effect_request",
            protectedPathViolation: false
        };
        receipt.appendEvent("refusal", refusal);
        receipt.writeJson("governance.json", {
            decision_code: refusal.code,
            write_gate: { env: cfg.writeEnabled, armed: false },
            git_porcelain_pre: gitPre.ok ? (gitPre.porcelain ?? "") : "",
            git_porcelain_post: gitPost.ok ? (gitPost.porcelain ?? "") : "",
            canon_gitignore_ok: canon.ok,
            protected_path_violation: false,
            plan_hash_sha256: planHashSha256,
            diff_hash_sha256: diffPreview.sha256,
            receipt_hash_sha256: computeReceiptHash(refusal.code, planHashSha256, diffPreview.sha256, refusal.message),
            receipt_hash_version: RECEIPT_HASH_VERSION,
            message: refusal.message,
            timestamp_local: timestampLocal,
            timestamp_utc: timestampUtc,
            repo_root: args.ctx.repoRoot,
            invocation: intake,
        });
        receipt.writeJson("final.json", { ok: false, status: "REFUSED", stage: "preflight", refusal: { code: refusal.code, reason: refusal.message } });
        const finalized = receipt.finalize();
        return {
            ok: false,
            capability: plannedCapability,
            plan,
            refusal: { code: refusal.code, reason: refusal.message },
            receipt: finalized
        };
    }

    const evidenceOut: Evidence[] = [];
    if (Array.isArray(args.evidence) && args.evidence.length > 0) {
        for (const ev of args.evidence) {
            try {
                if (ev.type === "pasted_text") {
                    const evi = evidenceFromPastedText(String(ev.text ?? ""), ev.notes);
                    evidenceOut.push(evi);
                    receipt.writeText(`evidence/${evi.id}.txt`, String(ev.text ?? ""));
                    receipt.writeJson(`evidence/${evi.id}.json`, evi);
                } else if (ev.type === "file_hash") {
                    const evi = evidenceFromFileHash(String(ev.path ?? ""), ev.notes);
                    evidenceOut.push(evi);
                    receipt.writeJson(`evidence/${evi.id}.json`, evi);
                } else if (ev.type === "external_ref") {
                    const evi = evidenceFromExternalRef(String(ev.ref ?? ""), ev.notes);
                    evidenceOut.push(evi);
                    receipt.writeJson(`evidence/${evi.id}.json`, evi);
                }
            } catch (e) {
                receipt.appendEvent("evidence.error", { error: e instanceof Error ? e.message : String(e) });
            }
        }
    }

    // Execute the plan steps. (Planner may emit N steps.)
    // A legacy approval is never mapped to a write in a multi-step plan.
    // This keeps the invariants: every executed step has an explicit StepApproval.
    const requestedStepId = typeof args.executeStepId === "string" ? args.executeStepId.trim() : "";
    const approvals: StepApproval[] = Array.isArray(args.stepApprovals) ? [...args.stepApprovals] : [];
    if (approvals.length === 0 && args.approval) {
        const fallbackStepId = (plan.steps[0]?.id ?? "").trim();
        const stepId = (requestedStepId || fallbackStepId).trim();

        const isSingleStepPlan = plan.steps.length === 1;
        const isSingleRequestedStep = Boolean(requestedStepId);
        const stepExists = stepId.length > 0 && plan.steps.some((s) => s.id === stepId);

        if (stepExists && (isSingleStepPlan || isSingleRequestedStep)) {
            approvals.push({ ...args.approval, stepId });
        } else if (!requestedStepId && args.approval.apply !== true) {
            // Not armed: it covers the read-only steps before the first write.
            for (const s of plan.steps) {
                if (String(s.type).toUpperCase() !== "READ_ONLY") break;
                approvals.push({ ...args.approval, stepId: s.id });
            }
        }
    }
    const planStepIds = new Set(plan.steps.map((s) => s.id));
    const unknownApprovalStepIds = new Set<string>();
    const duplicateApprovalStepIds = new Set<string>();

    const byStepId = new Map<string, StepApproval>();
    for (const a of approvals) {
        if (!a || typeof a.stepId !== "string") continue;
        const sid = a.stepId.trim();
        if (!sid) continue;

        if (!planStepIds.has(sid)) {
            unknownApprovalStepIds.add(sid);
            continue;
        }

        if (byStepId.has(sid)) {
            duplicateApprovalStepIds.add(sid);
        }

        // Keep last-write-wins, but normalize stepId.
        byStepId.set(sid, { ...a, stepId: sid });
    }

    if (unknownApprovalStepIds.size > 0) {
        const unknown = Array.from(unknownApprovalStepIds).sort();
        receipt.appendEvent("approval.unknown_step", { unknownStepIds: unknown, knownStepIds: Array.from(planStepIds).sort() });
        const gitPost = vscodePolicy.git_rules.capture_status_porcelain_post ? captureGit("post") : { ok: false, error: "git_capture_disabled" };
        const canon = canonGitignoreStatus(args.ctx.repoRoot);
        const refusal: { code: RefusalCode; message: string; protectedPathViolation: boolean } = {
            code: "REFUSE_AMBIGUOUS_REQUEST",
            message: `unknown_step_approval:${unknown.join(",")}`,
            protectedPathViolation: false
        };
        receipt.writeJson("final.json", {
            ok: false,
            status: "REFUSED",
            stage: "approval",
            planId: plan.planId,
            refusal: { code: refusal.code, reason: refusal.message }
        });
        receipt.writeJson("governance.json", {
            decision_code: refusal.code,
            write_gate: { env: cfg.writeEnabled, armed: false },
            git_porcelain_pre: gitPre.ok ? (gitPre.porcelain ?? "") : "",
            git_porcelain_post: gitPost.ok ? (gitPost.porcelain ?? "") : "",
            canon_gitignore_ok: canon.ok,
            protected_path_violation: false,
            plan_hash_sha256: planHashSha256,
            diff_hash_sha256: diffPreview.sha256,
            receipt_hash_sha256: computeReceiptHash(refusal.code, planHashSha256, diffPreview.sha256, refusal.message),
            receipt_hash_version: RECEIPT_HASH_VERSION,
            message: refusal.message,
            timestamp_local: timestampLocal,
            timestamp_utc: timestampUtc,
            repo_root: args.ctx.repoRoot,
            invocation: intake,
        });
        const finalized = receipt.finalize();
        return {
            ok: false,
            capability: plan.steps[0]?.tool?.name,
            plan,
            refusal: { code: refusal.code, reason: refusal.message },
            receipt: finalized
        };
    }

    const warnings: string[] = [];
    if (duplicateApprovalStepIds.size > 0) {
        receipt.appendEvent("approval.duplicate", { stepIds: Array.from(duplicateApprovalStepIds).sort(), policy: "last_write_wins" });
        warnings.push("duplicate_step_approval_last_write_wins");
    }

    const approverIdentity = getApproverIdentity(args.ctx.repoRoot);
    const outputs = progress.outputs;
    const stepIds = plan.steps.map((s) => s.id);
    const requestedIndex = requestedStepId ? stepIds.indexOf(requestedStepId) : -1;
    if (requestedStepId && requestedIndex < 0) {
        receipt.appendEvent("refusal", { code: "unknown_step", stepId: requestedStepId, knownStepIds: stepIds });
        const gitPost = vscodePolicy.git_rules.capture_status_porcelain_post ? captureGit("post") : { ok: false, error: "git_capture_disabled" };
        const canon = canonGitignoreStatus(args.ctx.repoRoot);
        const refusal: { code: RefusalCode; message: string; protectedPathViolation: boolean } = {
            code: "REFUSE_AMBIGUOUS_REQUEST",
            message: `unknown_step:${requestedStepId}`,
            protectedPathViolation: false
        };
        receipt.writeJson("final.json", {
            ok: false,
            status: "REFUSED",
            stage: "execution",
            planId: plan.planId,
            ...(warnings.length ? { warnings } : {}),
            refusal: { code: refusal.code, reason: refusal.message }
        });
        receipt.writeJson("governance.json", {
            decision_code: refusal.code,
            write_gate: { env: cfg.writeEnabled, armed: false },
            git_porcelain_pre: gitPre.ok ? (gitPre.porcelain ?? "") : "",
            git_porcelain_post: gitPost.ok ? (gitPost.porcelain ?? "") : "",
            canon_gitignore_ok: canon.ok,
            protected_path_violation: false,
            plan_hash_sha256: planHashSha256,
            diff_hash_sha256: diffPreview.sha256,
            receipt_hash_sha256: computeReceiptHash(refusal.code, planHashSha256, diffPreview.sha256, refusal.message),
            receipt_hash_version: RECEIPT_HASH_VERSION,
            message: refusal.message,
            timestamp_local: timestampLocal,
            timestamp_utc: timestampUtc,
            repo_root: args.ctx.repoRoot,
            invocation: intake,
        });
        const finalized = receipt.finalize();
        return {
            ok: false,
            capability: plan.steps[0]?.tool?.name,
            plan,
            ...(warnings.length ? { warnings } : {}),
            refusal: { code: refusal.code, reason: refusal.message },
            receipt: finalized
        };
    }

    // PREVIEW-ONLY short-circuit: if the plan includes any non-readonly steps but is not armed, do not execute.
    // This must still emit receipts and return OK_PREVIEW_ONLY.
    //
    // Was unconditionally plan.steps[0] — for a multi-step plan (searchDocApply
    // ships one today: step-1 preview/READ_ONLY, step-2 apply/CONTROLLED_WRITE),
    // targeting step-2 via executeStepId with a fully valid, armed approval for
    // step-2 (and none at all for step-1, which is never being executed) still
    // read step-1's missing approval here, silently fell back to preview-only,
    // and never ran step-2 at all — with no refusal code explaining why.
    // Verified directly before fixing: a real 2-step plan, step-2 targeted with
    // a valid armed approval, step-2's capability function never actually ran.
    const targetStepIndex = requestedStepId && requestedIndex >= 0 ? requestedIndex : 0;
    const firstApproval = byStepId.get(plan.steps[targetStepIndex]?.id ?? "");
    const armed = (firstApproval as any)?.apply === true;
    const canon = canonGitignoreStatus(args.ctx.repoRoot);

    // Same bug family as the armed check just above, found the same way —
    // by exercising a real 2-step plan through /step rather than reasoning
    // about it. plannedIsMutating (line ~317) is deliberately plan-wide: it
    // gates the vague-intent legitimacy check against the whole proposed
    // plan, which is the right scope there. But reusing that same plan-wide
    // flag here meant targeting step-1 (READ_ONLY) of the searchDocApply
    // plan required approval.apply === true anyway, purely because step-2
    // elsewhere in the *plan* happens to be mutating — a caller correctly
    // omitting apply for a read-only preview step got silently short-
    // circuited into preview_only_not_armed instead of actually running it.
    // Verified directly: /step targeting step-1 with a plain, non-apply
    // approval returned ok:true but result:[] — nothing executed. Scoped to
    // just the step(s) this invocation is actually about to run (mirrors the
    // start/endExclusive slicing the execution loop below uses).
    //
    // A whole plan that isn't armed runs its read-only steps and stops before
    // the first write.
    const firstWrite = plan.steps.findIndex((s) => String(s.type).toUpperCase() !== "READ_ONLY");
    const stopBeforeWrite = !requestedStepId && !armed && firstWrite > 0;
    const start = requestedStepId ? requestedIndex : 0;
    const endExclusive = requestedStepId ? requestedIndex + 1 : stopBeforeWrite ? firstWrite : plan.steps.length;
    const stepsAboutToRun = plan.steps.slice(start, endExclusive);
    const targetIsMutating = stepsAboutToRun.some((s) => s && String(s.type).toUpperCase() !== "READ_ONLY");

    if (targetIsMutating && !armed) {
        const gitPost = vscodePolicy.git_rules.capture_status_porcelain_post ? captureGit("post") : { ok: false, error: "git_capture_disabled" };
        const decision: DecisionCode = "OK_PREVIEW_ONLY";
        receipt.appendEvent("preview_only", { reason: "not_armed" });
        receipt.writeJson("outputs.json", {
            outputs: [
                {
                    stepId: plan.steps[0]?.id ?? "step-1",
                    tool: plan.steps[0]?.tool,
                    output: {
                        mode: "preview",
                        decision_code: decision,
                        proposed_files: proposedFiles,
                        plan_hash_sha256: planHashSha256,
                        diff_hash_sha256: diffPreview.sha256,
                    }
                }
            ]
        });
        const okMessage = "preview_only_not_armed";
        receipt.writeJson("governance.json", {
            decision_code: decision,
            write_gate: { env: cfg.writeEnabled, armed: false },
            git_porcelain_pre: gitPre.ok ? (gitPre.porcelain ?? "") : "",
            git_porcelain_post: gitPost.ok ? (gitPost.porcelain ?? "") : "",
            canon_gitignore_ok: canon.ok,
            protected_path_violation: false,
            plan_hash_sha256: planHashSha256,
            diff_hash_sha256: diffPreview.sha256,
            receipt_hash_sha256: computeReceiptHash(decision, planHashSha256, diffPreview.sha256, okMessage),
            receipt_hash_version: RECEIPT_HASH_VERSION,
            message: okMessage,
            timestamp_local: timestampLocal,
            timestamp_utc: timestampUtc,
            repo_root: args.ctx.repoRoot,
            invocation: intake,
        });
        receipt.writeJson("final.json", {
            ok: true,
            status: "OK",
            decision_code: decision,
            planId: plan.planId,
            steps: []
        });
        const finalized = receipt.finalize();
        return {
            ok: true,
            // The step actually being gated here, not always steps[0] — same
            // fix as the armed check itself just above: for a multi-step
            // plan with a specific step targeted, the capability under
            // preview is that step's, not necessarily the plan's first one.
            capability: plan.steps[targetStepIndex]?.tool?.name,
            plan,
            result: [],
            receipt: finalized,
        };
    }

    // Tracks whichever step was actually being processed, for the catch
    // block below — a plain try/catch can't see the loop's own `const step`
    // (different block scope), so without this the catch-all execution
    // error always reported steps[0] as "capability" regardless of which
    // step actually threw.
    let lastAttemptedStep: PlanStep | undefined;

    try {
        for (let i = start; i < endExclusive; i++) {
            const step = plan.steps[i];
            lastAttemptedStep = step;
            const approval = byStepId.get(step.id);
            if (!approval) {
                const missingStepIds = (requestedStepId ? [step.id] : plan.steps.slice(i, endExclusive).map((s) => s.id));
                receipt.appendEvent("approval.missing", { missingStepIds });
                receipt.writeJson("outputs.json", { outputs });
                const gitPost = vscodePolicy.git_rules.capture_status_porcelain_post ? captureGit("post") : { ok: false, error: "git_capture_disabled" };
                const canon = canonGitignoreStatus(args.ctx.repoRoot);
                const refusal: { code: RefusalCode; message: string; protectedPathViolation: boolean } = {
                    code: "REFUSE_WRITE_GATE_MISSING",
                    message: `step_approval_required:${missingStepIds.join(",")}`,
                    protectedPathViolation: false
                };
                receipt.writeJson("final.json", {
                    ok: false,
                    status: "REFUSED",
                    stage: "approval",
                    planId: plan.planId,
                    missingStepIds,
                    ...(warnings.length ? { warnings } : {}),
                    refusal: { code: refusal.code, reason: refusal.message }
                });
                receipt.writeJson("governance.json", {
                    decision_code: refusal.code,
                    write_gate: { env: cfg.writeEnabled, armed: false },
                    git_porcelain_pre: gitPre.ok ? (gitPre.porcelain ?? "") : "",
                    git_porcelain_post: gitPost.ok ? (gitPost.porcelain ?? "") : "",
                    canon_gitignore_ok: canon.ok,
                    protected_path_violation: false,
                    plan_hash_sha256: planHashSha256,
                    diff_hash_sha256: diffPreview.sha256,
                    receipt_hash_sha256: computeReceiptHash(refusal.code, planHashSha256, diffPreview.sha256, refusal.message),
                    receipt_hash_version: RECEIPT_HASH_VERSION,
                    message: refusal.message,
                    timestamp_local: timestampLocal,
                    timestamp_utc: timestampUtc,
                    repo_root: args.ctx.repoRoot,
                    invocation: intake,
                });
                const finalized = receipt.finalize();
                return {
                    ok: false,
                    capability: step.tool?.name, // the step actually missing approval, not always steps[0]
                    plan,
                    missingStepIds,
                    ...(warnings.length ? { warnings } : {}),
                    refusal: { code: refusal.code, reason: refusal.message },
                    receipt: finalized
                };
            }

            // Evidence validation: every declared requirement on this step must be satisfied
            // before execution is allowed. user_assertion is satisfied by the step approval
            // carrying a known approver identity — the HIL's identity in the system IS the
            // assertion. All other types require a matching collected evidence item.
            const missingEvidenceIds: string[] = [];
            for (const req of step.requiredEvidence) {
                if (req.type === "user_assertion") {
                    if (!approverIdentity.trim()) {
                        missingEvidenceIds.push(`${req.id}:user_assertion:no_approver_identity`);
                    }
                } else {
                    if (!evidenceOut.some((ev) => ev.type === req.type)) {
                        missingEvidenceIds.push(`${req.id}:${req.type}:not_provided`);
                    }
                }
            }
            if (missingEvidenceIds.length > 0) {
                receipt.appendEvent("evidence.missing", { stepId: step.id, missingEvidenceIds });
                receipt.writeJson("outputs.json", { outputs });
                const gitPost = vscodePolicy.git_rules.capture_status_porcelain_post ? captureGit("post") : { ok: false, error: "git_capture_disabled" };
                const canonPost = canonGitignoreStatus(args.ctx.repoRoot);
                const refusal: { code: RefusalCode; message: string; protectedPathViolation: boolean } = {
                    code: "REFUSE_WRITE_GATE_MISSING",
                    message: `step_evidence_required:${step.id}:${missingEvidenceIds.join(",")}`,
                    protectedPathViolation: false
                };
                receipt.writeJson("final.json", {
                    ok: false,
                    status: "REFUSED",
                    stage: "evidence",
                    planId: plan.planId,
                    stepId: step.id,
                    missingEvidenceIds,
                    ...(warnings.length ? { warnings } : {}),
                    refusal: { code: refusal.code, reason: refusal.message }
                });
                receipt.writeJson("governance.json", {
                    decision_code: refusal.code,
                    write_gate: { env: cfg.writeEnabled, armed },
                    git_porcelain_pre: gitPre.ok ? (gitPre.porcelain ?? "") : "",
                    git_porcelain_post: gitPost.ok ? (gitPost.porcelain ?? "") : "",
                    canon_gitignore_ok: canonPost.ok,
                    protected_path_violation: false,
                    plan_hash_sha256: planHashSha256,
                    diff_hash_sha256: diffPreview.sha256,
                    receipt_hash_sha256: computeReceiptHash(refusal.code, planHashSha256, diffPreview.sha256, refusal.message),
                    receipt_hash_version: RECEIPT_HASH_VERSION,
                    message: refusal.message,
                    timestamp_local: timestampLocal,
                    timestamp_utc: timestampUtc,
                    repo_root: args.ctx.repoRoot,
                    invocation: intake,
                });
                const finalized = receipt.finalize();
                return {
                    ok: false,
                    capability: step.tool?.name, // the step actually missing evidence, not always steps[0]
                    plan,
                    ...(warnings.length ? { warnings } : {}),
                    refusal: { code: refusal.code, reason: refusal.message },
                    receipt: finalized
                };
            }

            const isMutatingStep = String(step.type).toUpperCase() !== "READ_ONLY";
            const applyArmed = (approval as any)?.apply === true;
            const allowDirty = (approval as any)?.allowDirty === true;

            // Rollback acknowledgment gate: if this step declares a rollback point, the step
            // approval must explicitly list that ID in acknowledgedRollbackPointIds before
            // execution is allowed. The operator must demonstrate they know how to back out.
            if (isMutatingStep && step.rollbackPointId) {
                const acked: string[] = Array.isArray((approval as any)?.acknowledgedRollbackPointIds)
                    ? (approval as any).acknowledgedRollbackPointIds as string[]
                    : [];
                if (!acked.includes(step.rollbackPointId)) {
                    receipt.appendEvent("rollback.unacknowledged", { stepId: step.id, rollbackPointId: step.rollbackPointId });
                    receipt.writeJson("outputs.json", { outputs });
                    const gitPost = vscodePolicy.git_rules.capture_status_porcelain_post ? captureGit("post") : { ok: false, error: "git_capture_disabled" };
                    const canonPost = canonGitignoreStatus(args.ctx.repoRoot);
                    const refusal: { code: RefusalCode; message: string; protectedPathViolation: boolean } = {
                        code: "REFUSE_WRITE_GATE_MISSING",
                        message: `rollback_acknowledgment_required:${step.id}:${step.rollbackPointId}`,
                        protectedPathViolation: false
                    };
                    receipt.writeJson("final.json", {
                        ok: false,
                        status: "REFUSED",
                        stage: "execution",
                        planId: plan.planId,
                        stepId: step.id,
                        rollbackPointId: step.rollbackPointId,
                        ...(warnings.length ? { warnings } : {}),
                        refusal: { code: refusal.code, reason: refusal.message }
                    });
                    receipt.writeJson("governance.json", {
                        decision_code: refusal.code,
                        write_gate: { env: cfg.writeEnabled, armed },
                        git_porcelain_pre: gitPre.ok ? (gitPre.porcelain ?? "") : "",
                        git_porcelain_post: gitPost.ok ? (gitPost.porcelain ?? "") : "",
                        canon_gitignore_ok: canonPost.ok,
                        protected_path_violation: false,
                        plan_hash_sha256: planHashSha256,
                        diff_hash_sha256: diffPreview.sha256,
                        receipt_hash_sha256: computeReceiptHash(refusal.code, planHashSha256, diffPreview.sha256, refusal.message),
                        receipt_hash_version: RECEIPT_HASH_VERSION,
                        message: refusal.message,
                        timestamp_local: timestampLocal,
                        timestamp_utc: timestampUtc,
                        repo_root: args.ctx.repoRoot,
                        invocation: intake,
                    });
                    const finalized = receipt.finalize();
                    return {
                        ok: false,
                        capability: step.tool?.name, // the step actually missing its rollback ack, not always steps[0]
                        plan,
                        ...(warnings.length ? { warnings } : {}),
                        refusal: { code: refusal.code, reason: refusal.message },
                        receipt: finalized
                    };
                }
            }

            // Additional preconditions for APPLY (beyond router checks):
            // - git answers: without it nobody can see what is uncommitted, so allowDirty doesn't help
            // - dirty tree allowed only if explicitly requested
            // - canon paths must be gitignored
            if (isMutatingStep && applyArmed) {
                // Asked here too when the policy keeps git status out of the receipt.
                const tree = vscodePolicy.git_rules.capture_status_porcelain_pre ? gitPre : gitStatusPorcelain(args.ctx.repoRoot);
                if (!tree.ok) {
                    throw new Error("preflight_git_unavailable");
                }
                if (isDirtyPorcelain(tree.porcelain) && !allowDirty) {
                    throw new Error("preflight_git_dirty");
                }
                if (vscodePolicy.canon_rules.must_be_gitignored && !canon.ok) {
                    throw new Error("canon_not_gitignored");
                }
            }

            const approvalHash = sha256Hex(stableStringify(approval));
            receipt.appendNdjson("approvals.ndjson", { ...approval, approvalHash });
            // What the signature has to match, so it can be checked again later.
            if (approval.signature) {
                receipt.writeText(`signed-approval.${step.id}.txt`, approvalText(
                    { repoRoot: args.ctx.repoRoot, capability: step.tool.name, planId: plan.planId, stepId: step.id }, approval, approval.signature.number, approval.signature.keyChange));
            }
            receipt.appendNdjson("toolcalls.ndjson", { ts: new Date().toISOString(), stepId: step.id, tool: step.tool, input: step.input });
            receipt.appendEvent("step.start", { id: step.id, tool: step.tool });

            // Never act without a working receipt.
            if (receipt.failure()) throw new Error(RECEIPT_STOP);

            const ctx: RouterContext = {
                ...args.ctx,
                execution: { planId: plan.planId, stepId: step.id },
                onWriteStart: () => {
                    // On disk first: the receipt is what people check after a lost reply.
                    receipt.appendEvent("write.start", { id: step.id });
                    if (receipt.failure()) {
                        progress.runningStepId = undefined;
                        throw new Error(RECEIPT_STOP);
                    }
                    progress.writesStarted.push(step.id);
                }
            };

            progress.runningStepId = step.id;
            const out = await args.router.executeStep(step as any, ctx, approval);
            progress.runningStepId = undefined;
            progress.completedStepIds.push(step.id);
            outputs.push({ stepId: step.id, tool: step.tool, output: out });
            receipt.appendEvent("step.ok", { id: step.id, tool: step.tool });
        }

        if (stopBeforeWrite) receipt.appendEvent("preview_only", { reason: "not_armed", notRun: plan.steps.slice(endExclusive).map((s) => s.id) });

        const gitPost = vscodePolicy.git_rules.capture_status_porcelain_post ? captureGit("post") : { ok: false, error: "git_capture_disabled" };
        const changedFiles = (gitPost.ok ? (gitPost.porcelain ?? "") : "")
            .split("\n")
            .map((l) => l.trimEnd())
            .filter(Boolean)
            .map((l) => l.slice(3).trim())
            .filter(Boolean);

        // Same plan-wide-vs-targeted-step bug as targetIsMutating above,
        // found by the same test: reused plan.steps.some(...) here would
        // label the audit receipt's own decision_code "OK_APPLIED" for a
        // run that only actually executed step-1 (READ_ONLY) of the
        // searchDocApply plan, purely because step-2 elsewhere in the plan
        // happens to be mutating. stepsAboutToRun is exactly the step(s)
        // this invocation executed (same set the loop above just ran).
        const decision: DecisionCode = stepsAboutToRun.some((s) => s && String(s.type).toUpperCase() !== "READ_ONLY") ? "OK_APPLIED" : "OK_PREVIEW_ONLY";
        // Was a literal `true`, not the actual computed `armed` variable —
        // the catch block just below (armed: armed) already gets this
        // right. Provably true by the time this line runs for a genuinely
        // mutating step (executeStep's own apply_flag_required/confirm_required
        // checks already enforced it), but a READ_ONLY step never goes
        // through that enforcement, so a successful read-only run with no
        // apply flag at all still claimed armed:true. Found chasing an
        // independent review's "suspicious, unconfirmed" lead; confirmed
        // real via a direct probe (fenerisPrep, a READ_ONLY step, no
        // approval.apply anywhere, receipt still said armed:true).
        const okMessage = vscodePolicy.closeout_reminder.enabled ? vscodePolicy.closeout_reminder.message : "";
        receipt.writeJson("governance.json", {
            decision_code: decision,
            write_gate: { env: cfg.writeEnabled, armed },
            git_porcelain_pre: gitPre.ok ? (gitPre.porcelain ?? "") : "",
            git_porcelain_post: gitPost.ok ? (gitPost.porcelain ?? "") : "",
            canon_gitignore_ok: canon.ok,
            protected_path_violation: false,
            plan_hash_sha256: planHashSha256,
            diff_hash_sha256: diffPreview.sha256,
            receipt_hash_sha256: computeReceiptHash(decision, planHashSha256, diffPreview.sha256, okMessage),
            receipt_hash_version: RECEIPT_HASH_VERSION,
            message: okMessage,
            timestamp_local: timestampLocal,
            timestamp_utc: timestampUtc,
            repo_root: args.ctx.repoRoot,
            invocation: intake,
        });

        receipt.writeJson("outputs.json", { outputs });
        receipt.writeJson("final.json", {
            ok: true,
            status: "OK",
            decision_code: decision,
            planId: plan.planId,
            ...(warnings.length ? { warnings } : {}),
            steps: stepsAboutToRun.map((s) => s.id)
        });
        const finalized = receipt.finalize();
        return {
            ok: true,
            // The step(s) actually executed, not always steps[0] — verified
            // directly: targeting step-2 of a real 2-step plan (searchDocApply)
            // and successfully executing it reported capability: "searchDocPreview"
            // (step-1's tool) even though searchDocApply is what actually ran.
            capability: lastAttemptedStep?.tool?.name,
            plan,
            result: outputs,
            ...(warnings.length ? { warnings } : {}),
            receipt: finalized
        };
    } catch (e) {
        const { rule, ...refusal } = classifyToCanonicalRefusal(e);
        progress.infractionRule = rule;
        if (isBeforeAnyChange(e)) {
            progress.writesStarted = progress.writesStarted.filter((id) => id !== progress.runningStepId);
            progress.runningStepId = undefined;
        }
        const writesStarted = progress.writesStarted.length ? { writesStarted: progress.writesStarted } : {};
        receipt.appendEvent("step.error", { refusal, ...writesStarted });
        receipt.writeJson("outputs.json", { outputs });

        const gitPost = vscodePolicy.git_rules.capture_status_porcelain_post ? captureGit("post") : { ok: false, error: "git_capture_disabled" };
        receipt.writeJson("governance.json", {
            decision_code: refusal.code,
            write_gate: { env: cfg.writeEnabled, armed: armed },
            git_porcelain_pre: gitPre.ok ? (gitPre.porcelain ?? "") : "",
            git_porcelain_post: gitPost.ok ? (gitPost.porcelain ?? "") : "",
            canon_gitignore_ok: canon.ok,
            protected_path_violation: refusal.protectedPathViolation,
            plan_hash_sha256: planHashSha256,
            diff_hash_sha256: diffPreview.sha256,
            receipt_hash_sha256: computeReceiptHash(refusal.code, planHashSha256, diffPreview.sha256, refusal.message),
            receipt_hash_version: RECEIPT_HASH_VERSION,
            message: refusal.message,
            timestamp_local: timestampLocal,
            timestamp_utc: timestampUtc,
            repo_root: args.ctx.repoRoot,
            invocation: intake,
        });

        receipt.writeJson("final.json", {
            ok: false,
            status: notOkStatus(refusal.code),
            decision_code: refusal.code,
            stage: "execution",
            planId: plan.planId,
            ...(warnings.length ? { warnings } : {}),
            // Steps that may have changed something, not undone.
            ...writesStarted,
            refusal: { code: refusal.code, reason: refusal.message }
        });
        const finalized = receipt.finalize();
        return {
            ok: false,
            // Whichever step was actually being attempted when this threw,
            // not always steps[0] (falls back to plannedCapability if the
            // failure happened before the loop ever started an iteration).
            capability: lastAttemptedStep?.tool?.name ?? plannedCapability,
            plan,
            ...(warnings.length ? { warnings } : {}),
            refusal: { code: refusal.code, reason: refusal.message },
            receipt: finalized
        };
    }
}
