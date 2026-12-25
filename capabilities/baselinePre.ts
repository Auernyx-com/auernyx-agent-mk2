import type { RouterContext } from "../core/router";
import { approvalIdentity } from "../core/approvals";
import { policyChangeRefused } from "../core/governanceRefusal";
import { recordKnownGood } from "../core/knownGood";
import * as fs from "fs";
import * as path from "path";
import { getApproverIdentity, getKintsugiPolicy, policyHash, snapshotPolicyAndActivate } from "../core/kintsugi/memory";
import { recordKnownGoodSnapshot } from "../core/kintsugi/knownGood";

function readLedgerTailHash(repoRoot: string): string | undefined {
    const ledgerPath = path.join(repoRoot, "logs", "ledger.ndjson");
    if (!fs.existsSync(ledgerPath)) return undefined;
    const lines = fs.readFileSync(ledgerPath, "utf8").trim().split(/\r?\n/);
    const tail = lines.length ? lines[lines.length - 1] : undefined;
    if (!tail) return undefined;
    try {
        const parsed = JSON.parse(tail) as any;
        return typeof parsed?.hash === "string" ? parsed.hash : undefined;
    } catch {
        return undefined;
    }
}

export async function baselinePre(ctx: RouterContext, input?: unknown): Promise<unknown> {
    const reason = typeof (input as any)?.reason === "string" ? (input as any).reason : "baselinePre";
    // The router has checked the approval's identity. A name in the input is only a
    // claim, so it is kept apart and never saved as who approved.
    const approvedBy = approvalIdentity(ctx.approval)?.trim() || getApproverIdentity(ctx.repoRoot);
    const claimed = typeof (input as any)?.createdBy === "string" ? (input as any).createdBy.trim() : "";

    // First, because it can be refused: a refusal then leaves no half baseline.
    const policy = getKintsugiPolicy(ctx.repoRoot);
    const snap = await snapshotPolicyAndActivate(ctx.repoRoot, policy, {
        suggestionId: "baselinePre",
        reason,
        approvedBy,
        riskLevel: "CONTROLLED",
        blastRadius: ["kintsugi-policy"],
    }, policy).catch(policyChangeRefused);

    const entry = recordKnownGood(ctx.repoRoot, {
        createdBy: approvedBy,
        ...(claimed && claimed !== approvedBy ? { unverifiedCreatedBy: claimed } : {}),
        reason,
        ledgerHeadHash: readLedgerTailHash(ctx.repoRoot),
    });

    const kintsugiEntry = await recordKnownGoodSnapshot(ctx.repoRoot, {
        policySnapshotPath: snap.snapshotPath,
        policyHash: policyHash(policy),
        approvedBy,
        reason,
        kgsId: entry.kgsId,
    });

    return { entry, kintsugiEntry };
}
