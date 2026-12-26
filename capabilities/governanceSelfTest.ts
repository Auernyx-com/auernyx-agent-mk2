import type { RouterContext } from "../core/router";
import { readGovernanceLock, writeGovernanceLock } from "../core/governanceLock";
import { runSelfTestChecks } from "../core/selfTestChecks";

export async function governanceSelfTest(ctx: RouterContext, _input?: unknown): Promise<unknown> {
    // The checks themselves live in core/selfTestChecks.ts, shared with
    // governanceUnlock so that clearing the lock re-checks the same things.
    const checks = await runSelfTestChecks(ctx);
    const now = checks.timestamp;
    const current = readGovernanceLock(ctx.repoRoot);
    const failedMessage = (reason?: string) =>
        `The self-test failed. The repo ${current.locked ? "was already locked and stays locked" : "is now locked"}: ${reason}`;

    // If integrity is already broken, lock immediately.
    if (checks.stoppedAtIntegrity) {
        const next = {
            locked: true,
            reason: current.locked && current.reason
                ? current.reason
                : checks.activePolicyProblem
                    ? `${checks.activePolicyProblem}. Run governanceUnlock with typed APPLY: it puts the last recorded policy back.`
                    : `The audit ledger failed its integrity check — the hash chain could not be verified.${checks.warnings.length ? " First issue: " + checks.warnings[0] : ""} No further operations are permitted until a human reviewer confirms the ledger is sound.`,
            lastSelfTest: { timestamp: now, ok: false, warnings: checks.warnings },
        };
        writeGovernanceLock(ctx.repoRoot, next);
        return { ok: false, message: failedMessage(next.reason), warnings: checks.warnings, lock: next };
    }

    // 2026-11-27: the reason used to be chosen on whether the tripwire write
    // was refused, which is the PASSING case. A working guard plus a critical
    // Ghost deviation therefore locked with "A write to a protected audit path
    // was not blocked". Each reason now names the check that actually failed.
    const tripwireFailed = checks.failedChecks.includes("tripwire");
    const ghostCriticalFail = checks.failedChecks.includes("ghost_critical");

    // Circuit breaker (Justin's decision, 2026-11-27): the self-test trips the
    // lock but never clears it. governanceUnlock is the only way out, because
    // it re-checks the main audit ledger as well as these same checks. A
    // passing self-test on a locked system records the pass and keeps the lock.
    if (checks.ok && current.locked) {
        const held = {
            locked: true,
            reason: current.reason ||
                "Locked before this self-test ran. The self-test passed, but it never clears the lock: run governanceUnlock, which re-checks everything before clearing it.",
            lastSelfTest: { timestamp: now, ok: true, warnings: checks.warnings },
        };
        writeGovernanceLock(ctx.repoRoot, held);
        return {
            ok: true,
            unlockRequired: true,
            message: `The self-test passed, but the repo is still locked: ${String(held.reason).replace(/[^.!?]$/, "$&.")} To clear it, run governance unlock with the CLI.`,
            warnings: checks.warnings,
            lock: held,
            refusal: checks.refusal,
            ghostVerification: checks.ghostResult && !checks.ghostResult.ok ? { deviations: checks.ghostResult.deviations } : undefined,
        };
    }

    const next = {
        locked: !checks.ok,
        reason: checks.ok
            ? undefined
            : tripwireFailed
                ? "A write to a protected audit path was not blocked — the guard that should have refused it did not respond correctly. This is a critical protection failure. System closed until this is manually reviewed and confirmed safe."
                : ghostCriticalFail
                    ? "Ghost verification detected a critical dual-witness deviation — the two protected path witnesses no longer agree on a critical system. Something may have modified one of the protection layers without authorization. Full stop until a human reviews both lists and confirms they match."
                    : "The governance self-test did not pass — a check the system runs on itself came back wrong. System closed as a precaution. Review the warnings, fix the issue, then run governanceUnlock: it re-checks everything before clearing the lock.",
        lastSelfTest: { timestamp: now, ok: checks.ok, warnings: checks.warnings },
    };

    // Preserve an existing stronger reason if already locked.
    if (current.locked && current.reason && !checks.ok) {
        next.reason = current.reason;
    }

    writeGovernanceLock(ctx.repoRoot, next);

    return {
        ok: checks.ok,
        message: checks.ok ? undefined : failedMessage(next.reason),
        warnings: checks.warnings,
        lock: next,
        refusal: checks.refusal,
        ghostVerification: checks.ghostResult && !checks.ghostResult.ok ? { deviations: checks.ghostResult.deviations } : undefined,
    };
}
