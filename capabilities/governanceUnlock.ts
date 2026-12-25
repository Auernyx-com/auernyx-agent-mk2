import type { RouterContext } from "../core/router";
import { verifyLedgerIntegrity } from "../core/integrity";
import { recordLostLedger } from "../core/ledger";
import { appendInfraction, checkKintsugiPolicy } from "../core/feneris";
import { readGovernanceLock, tripGovernanceLock, writeGovernanceLock } from "../core/governanceLock";
import { runSelfTestChecks } from "../core/selfTestChecks";
import { acceptRecordLoss, isRiskToleranceFailClosed, lastRecordedPolicy, policyHash, readKintsugiPolicy, recordHumanApprovedPolicyChange, verifyKintsugiIntegrity } from "../core/kintsugi/memory";

export async function governanceUnlock(ctx: RouterContext, input?: unknown): Promise<unknown> {
    // A lost audit ledger is recorded first; that turns the lock on.
    recordLostLedger(ctx);
    let current = readGovernanceLock(ctx.repoRoot);

    // governanceUnlock is also the one way out of Kintsugi FAILED_CLOSED
    // (Justin's decision, 2026-11-27), including an unknown riskTolerance
    // value, which counts as FAILED_CLOSED. Leaving it drops only to
    // WITHIN_TOLERANCE, never to CONTROLLED.
    const { policy, problem } = readKintsugiPolicy(ctx.repoRoot);
    const failClosed = isRiskToleranceFailClosed(policy.riskTolerance);

    // An active policy that is damaged, missing, or not the last approved one
    // would fail the self-test checks below for good, so unlock also repairs it:
    // the last recorded policy goes back, at WITHIN_TOLERANCE.
    const kintsugi = await verifyKintsugiIntegrity(ctx.repoRoot, { initializePolicy: false });
    const policyProblem = problem?.detail ?? kintsugi.activePolicyProblem;
    const lost = kintsugi.recordProblems;
    const acceptLoss = String((input as { acceptLoss?: unknown } | undefined)?.acceptLoss ?? "").trim();
    // Accepting a loss also puts the last recorded policy back at WITHIN_TOLERANCE:
    // with records gone, nobody can show that a looser one was approved.
    const replacePolicy = failClosed || policyProblem !== undefined || (lost !== undefined && acceptLoss !== "");

    if (!current.locked && !replacePolicy && !lost) return { ok: true, alreadyUnlocked: true };

    // Leaving FAILED_CLOSED loosens the Kintsugi policy, so it needs typed
    // APPLY like every other loosening change, on top of the router's
    // approval + approver identity. Checked first: without it nothing is
    // verified or written, and a lock held at the same time stays held too.
    if (replacePolicy && ctx.approval?.confirm !== "APPLY") {
        ctx.ledger?.append(ctx.sessionId, "governance.unlock.refused", {
            reason: "HIL_REQUIRED",
            riskTolerance: policy.riskTolerance,
        });
        return {
            ok: false,
            error: "HIL_REQUIRED",
            whatWouldBeRequired: failClosed
                ? "Leaving Kintsugi FAILED_CLOSED needs typed APPLY (approval.confirm=APPLY)"
                : "Putting the last recorded Kintsugi policy back needs typed APPLY (approval.confirm=APPLY)",
            ...(policyProblem ? { policyProblem } : {}),
            riskTolerance: policy.riskTolerance,
        };
    }

    const integrity = verifyLedgerIntegrity(ctx.repoRoot, { maxEntries: Infinity });
    if (!integrity.ok) {
        const reason = "AUDIT_INVARIANT_VIOLATION";
        ctx.ledger?.append(ctx.sessionId, "governance.unlock.refused", {
            reason,
            warnings: integrity.warnings,
        });
        return {
            ok: false,
            error: reason,
            whatWouldBeRequired: "Ledger integrity must validate (hash chain)",
            warnings: integrity.warnings,
        };
    }

    // Lost or damaged Kintsugi records never come back without a backup, so the
    // approver can accept exactly the list they were shown (Justin, 2026-12-25).
    if (lost) {
        if (acceptLoss !== lost.hash) {
            ctx.ledger?.append(ctx.sessionId, "governance.unlock.refused", { reason: "KINTSUGI_RECORDS_LOST", problems: lost.list });
            return {
                ok: false,
                error: "KINTSUGI_RECORDS_LOST",
                problems: lost.list,
                confirm: { acceptLoss: lost.hash },
                whatWouldBeRequired: "Put the lost or damaged Kintsugi files back from a backup. Without one, accept exactly this list: " +
                    `run governanceUnlock with { acceptLoss: <confirm.acceptLoss> } and typed APPLY (CLI: governance unlock --accept-loss ${lost.hash}). ` +
                    "The loss stays on record, nothing is deleted, and the policy goes to WITHIN_TOLERANCE" +
                    (acceptLoss ? ". The hash given does not match this list: it changed since it was shown" : ""),
            };
        }
        // Locked until the policy is reset too: if a later step here fails, a looser
        // policy must not stay in use.
        tripGovernanceLock(ctx.repoRoot, "A loss of Kintsugi records is being accepted; run governanceUnlock again to finish");
        current = readGovernanceLock(ctx.repoRoot);
        const { accepted } = acceptRecordLoss(ctx.repoRoot, acceptLoss, String(ctx.approval?.reason ?? ""));
        ctx.ledger?.append(ctx.sessionId, "governance.unlock.loss_accepted", { accepted });
    }

    // 2026-11-27: the lock used to clear on the audit-ledger check above
    // alone. Only the self-test trips the lock, and none of its causes
    // (Kintsugi ledger integrity, the protected-path tripwire, a critical
    // Ghost deviation) live in the audit ledger, so unlock cleared every one
    // of them while the cause was still there. Re-run the self-test's own
    // checks and stay locked if any still fails.
    const checks = await runSelfTestChecks(ctx, { ignoreActivePolicy: replacePolicy });
    if (!checks.ok) {
        ctx.ledger?.append(ctx.sessionId, "governance.unlock.refused", {
            reason: "PRECONDITIONS_NOT_MET",
            failedChecks: checks.failedChecks,
            warnings: checks.warnings,
        });
        return {
            ok: false,
            error: "PRECONDITIONS_NOT_MET",
            failedChecks: checks.failedChecks,
            whatWouldBeRequired: "Every self-test check must pass again before the lock clears or FAILED_CLOSED lifts: fix what failed " +
                "(see failedChecks and warnings), then retry",
            warnings: checks.warnings,
            lockReason: current.reason,
        };
    }

    const result: { ok: true; unlockedFrom?: string; riskTolerance?: { from: unknown; to: "WITHIN_TOLERANCE" }; policyRepaired?: string } = { ok: true };

    // Policy first: if the Kintsugi write fails, the lock is left untouched.
    if (replacePolicy) {
        // The Feneris scan is refused in FAILED_CLOSED and would find nothing after
        // the repair, so what was wrong is read here and logged once repaired.
        const infraction = policyProblem ? checkKintsugiPolicy(ctx.repoRoot, checks.timestamp, policyProblem) : null;
        const recorded = policyProblem ? await lastRecordedPolicy(ctx.repoRoot) : policy;
        const after = { ...recorded, riskTolerance: "WITHIN_TOLERANCE" as const };
        // A change record must show a change, so when the policy in force already
        // equals the result, it says what the last recorded one was instead.
        const before = policyHash(policy) === policyHash(after) ? recorded : policy;
        await recordHumanApprovedPolicyChange(ctx.repoRoot, {
            suggestionId: "governance-unlock:failed-closed-exit",
            reason: (policyProblem ? `${policyProblem}. Last recorded policy put back at WITHIN_TOLERANCE` : "Leave FAILED_CLOSED") +
                ": typed APPLY given, audit ledger and every self-test check passed (governanceUnlock)",
            before,
            inForce: policy,
            after,
            riskLevel: "ELEVATED",
            blastRadius: ["kintsugi-policy"],
        });
        if (infraction) appendInfraction(ctx.repoRoot, infraction);
        ctx.ledger?.append(ctx.sessionId, "governance.unlock.failed_closed_exit", {
            from: policy.riskTolerance,
            to: "WITHIN_TOLERANCE",
            ...(policyProblem ? { policyProblem } : {}),
        });
        result.riskTolerance = { from: policy.riskTolerance, to: "WITHIN_TOLERANCE" };
        if (policyProblem) result.policyRepaired = policyProblem;
    }

    if (current.locked) {
        const unlocked = { locked: false, reason: undefined, lastSelfTest: { timestamp: checks.timestamp, ok: true, warnings: checks.warnings } };
        writeGovernanceLock(ctx.repoRoot, unlocked);
        ctx.ledger?.append(ctx.sessionId, "governance.unlock", { unlockedFrom: current.reason ?? "(unset)" });
        result.unlockedFrom = current.reason ?? "(unset)";
    }

    return result;
}
