// mondaySystemStatus — Monday-voiced full governance state surface
// Surfaces governance lock, Obsidian's Judgment, open infraction count and an old signing key in one call.
// Read-only. The human gets the complete picture of what the system is blocking on and why.

import type { RouterContext } from "../core/router";
import {
    loadMondayPersona,
    formatGovernanceLockForHuman,
    formatJudgmentForHuman,
    getTrulyOpenInfractions
} from "../core/monday";
import { infractionLogProblem } from "../core/feneris";
import { readGovernanceLock } from "../core/governanceLock";
import { activeJudgment } from "../core/provenance";
import { SignedApprovals } from "../core/signedApproval";

export async function mondaySystemStatus(ctx: RouterContext, _input?: unknown): Promise<unknown> {
    const persona = loadMondayPersona(ctx.repoRoot);
    const lock = readGovernanceLock(ctx.repoRoot);
    const judgment = activeJudgment(ctx.repoRoot);
    // Reconciled against recorded dispositions — see getTrulyOpenInfractions's
    // own comment for why this isn't just readOpenInfractions directly.
    const openInfractions = getTrulyOpenInfractions(ctx.repoRoot);

    // A damaged log reads as empty; never report that as "System is clear".
    const logProblem = infractionLogProblem(ctx.repoRoot);

    const keyLimit = (ctx.signing ?? new SignedApprovals()).keyLimit(ctx.repoRoot);

    const alerts: string[] = [];
    if (judgment) alerts.push("OBSIDIAN_JUDGMENT");
    if (lock.locked) alerts.push("GOVERNANCE_LOCK");
    if (keyLimit) alerts.push(keyLimit.locked ? "SIGNING_KEY_EXPIRED" : "SIGNING_KEY_DUE");
    if (logProblem) alerts.push("INFRACTION_LOG_UNREADABLE");
    else if (openInfractions.length > 0) alerts.push(`OPEN_INFRACTIONS(${openInfractions.length})`);

    const sections: Record<string, unknown> = {
        monday: persona.member,
        status: alerts.length === 0 ? "CLEAR" : "ATTENTION_REQUIRED",
        alerts
    };

    sections["obsidian_judgment"] = judgment
        ? { active: true, activated_at: judgment.activated_at, failure_code: judgment.failure.code, human_readable: formatJudgmentForHuman(judgment, ctx.repoRoot) }
        : { active: false };

    sections["governance_lock"] = lock.locked
        ? { active: true, reason: lock.reason ?? "(no reason recorded)", human_readable: formatGovernanceLockForHuman(lock, ctx.repoRoot) }
        : { active: false };

    if (keyLimit) sections["signing_key"] = { locked: keyLimit.locked, locked_from: keyLimit.lockedFrom, human_readable: keyLimit.message };

    // count is null, not 0: with a damaged log the real number is unknown.
    sections["open_infractions"] = logProblem
        ? { count: null, ids: [], problem: `${logProblem} Infractions may be open.` }
        : { count: openInfractions.length, ids: openInfractions.map(i => i.infraction_id) };

    sections["message"] = alerts.length === 0
        ? `${persona.member}: System is clear. No active judgment, no active lock, no open infractions.`
        : `${persona.member}: ${alerts.length} alert(s) require attention. Review details above.`;

    return sections;
}
