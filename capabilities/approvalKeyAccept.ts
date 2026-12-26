import { approvalIdentity } from "../core/approvals";
import { loadConfig } from "../core/config";
import { appendInfraction, infractionLogProblem } from "../core/feneris";
import { asRefusal, beforeAnyChange, RouterRefusalError } from "../core/governanceRefusal";
import { planReseal } from "../core/provenance";
import type { RouterContext } from "../core/router";
import { hasBeenSealed } from "../core/sealState";
import { appendKeyRecord, KEY_CHANGE_REASONS, keyLimit, logKeyRecord, planKeyAccept, type KeyChangeReason, type KeyRecord } from "../core/signingRecords";

// approvalKeyAccept (2026-12-26, Justin's decisions): accepts the key in
// /etc/auernyx/approvers for signed approvals here. The first one is the "signing starts
// here" record, every later one a change of key. Until then the commands that need a
// signature are refused.
//
// Without { apply: true } it only shows what would happen. With it: the approver named in
// the seal, typed APPLY, and a signature made with the NEW key.
//
// It runs under the lock, Judgment and FAILED_CLOSED, because a stolen key can't wait
// for a repair. It clears none of them.

export async function approvalKeyAccept(ctx: RouterContext, input?: unknown): Promise<unknown> {
    const asked = (input ?? {}) as { apply?: unknown; why?: unknown };
    const refuse = (error: string, whatWouldBeRequired: string, extra: object = {}) => {
        ctx.ledger?.append(ctx.sessionId, "signing.accept_key.refused", { reason: error });
        return { ok: false, error, whatWouldBeRequired, ...extra };
    };

    if (!ctx.signing) throw asRefusal(new Error("direct_execution_disabled"));
    if (asked.why !== undefined && !KEY_CHANGE_REASONS.some((r) => r === asked.why)) {
        return refuse("WHY_UNKNOWN", `The reason for the change must be one of: ${KEY_CHANGE_REASONS.join(", ")}`);
    }
    const why = asked.why as KeyChangeReason | undefined;
    if (!hasBeenSealed(ctx.repoRoot)) {
        return refuse("NOT_SEALED", "Keys are only accepted on a sealed install. The first run with writes enabled (AUERNYX_WRITE_ENABLED=1) seals it");
    }
    const keyFile = ctx.signing.keyFile();
    if (keyFile.state !== "on") {
        return refuse("NO_USABLE_KEY", keyFile.state === "off" ? "There is no key file on this PC (or it is not Linux), so there is no key to accept" : `The key file can't be used: ${keyFile.problem}`);
    }
    const key = ctx.signed?.key ?? keyFile;

    const plan = planKeyAccept(ctx.repoRoot, key, why, ctx.signing.now());
    // An old key can be accepted, but it is due or locked at once.
    const limit = keyLimit(key.validAfter, ctx.signing.now());
    const shown = { key: key.fingerprint, validAfter: key.validAfter, ...(limit ? { keyLimit: limit.message } : {}) };
    if (plan.state === "nothing") return { ok: true, nothingToAccept: true, ...shown, message: "This key is already accepted here." };
    if (plan.state === "refused") return refuse(plan.error, plan.detail, shown);

    const approver = sealedApprover(ctx.repoRoot);
    const summary = {
        ...shown,
        firstKey: plan.first,
        ...(plan.oldKey ? { replaces: { key: plan.oldKey.key, validAfter: plan.oldKey.validAfter } } : {}),
        ...(plan.records.problem ? { recordsProblem: plan.records.problem } : {}),
        flagged: plan.flagged,
        ...(plan.oldKeyApprovals ? { oldKeyApprovals: plan.oldKeyApprovals } : {}),
    };

    if (!asked.apply) {
        return {
            ok: true,
            preview: true,
            ...summary,
            approverSource: approver.source,
            whatWouldBeRequired:
                "No key was accepted. If this is the right key (compare it with: ssh-keygen -lf <your key>.pub), run it with --apply" +
                (plan.first ? "" : ` and --why ${KEY_CHANGE_REASONS.join("|")}`) +
                (plan.oldKey ? ". The old key is then revoked for good" : "") + ". It is signed with the new key.",
        };
    }

    if (!ctx.signed?.keyChange) throw beforeAnyChange(new RouterRefusalError("this command needs a signed approval: it has none. Nothing ran.", "REFUSE_NO_AUTHORITY"));
    if (ctx.approval?.confirm !== "APPLY") return refuse("HIL_REQUIRED", "Accepting a key needs typed APPLY (approval.confirm=APPLY)");
    if (!plan.first && !why) return refuse("WHY_REQUIRED", `Say why the key changes: --why ${KEY_CHANGE_REASONS.join("|")}`, summary);

    if (!approver.identity) {
        return refuse("SEALED_APPROVER_UNKNOWN", "Nothing here names the approver: set governance.approverIdentity, or put the sealed config or genesis.json back from a backup", summary);
    }
    const provided = approvalIdentity(ctx.approval);
    if (provided !== approver.identity) {
        ctx.ledger?.append(ctx.sessionId, "signing.accept_key.refused", { reason: "SEALED_APPROVER_MISMATCH" });
        // As in the router: a forgotten identity is a slip, a wrong one is an infraction.
        throw beforeAnyChange(new RouterRefusalError(
            `SEALED_APPROVER_MISMATCH: The approval's identity must be the approver named in the seal (${approver.source})`,
            "REFUSE_NO_AUTHORITY",
            provided ? "WRONG_IDENTITY" : undefined
        ));
    }

    // A flagged change always gets its review: the infraction is there before the key counts.
    const logProblem = plan.flagged.length ? infractionLogProblem(ctx.repoRoot) : undefined;
    if (logProblem) {
        return refuse("INFRACTION_LOG_DAMAGED", `This change is flagged and must open an infraction, but: ${logProblem} Put the log back from a backup, or move it aside and keep it`, summary);
    }

    const record = appendKeyRecord(ctx.repoRoot, plan, { ...ctx.signed, keyChange: ctx.signed.keyChange }, {
        why: plan.first ? "start" : why!,
        reason: String(ctx.approval?.reason ?? ""),
        approvedBy: provided,
    }, (r) => { if (r.flagged.length) openInfraction(ctx.repoRoot, r); });
    const warnings = [
        ...(logKeyRecord(ctx, record) ? [] : ["The key is accepted, but the audit ledger entry about it was not saved."]),
        ...(plan.oldKeyApprovals && !plan.oldKeyApprovals.complete ? ["The audit ledger is damaged or was started again, so the list of what the old key approved may not be complete."] : []),
    ];
    return { ok: true, accepted: { seq: record.seq, record_hash: record.record_hash }, why: record.why, ...summary, ...(warnings.length ? { warnings } : {}) };
}

// While the seal holds, the config is the sealed one. Otherwise it may be what was edited.
function sealedApprover(repoRoot: string): { identity: string | null; source: string | null } {
    const plan = planReseal(repoRoot);
    if (plan.state === "needs_reseal") return plan.approver;
    return { identity: loadConfig(repoRoot).governance.approverIdentity.trim() || null, source: "the sealed config" };
}

// Open until a human reviews it, so /health is not ok.
function openInfraction(repoRoot: string, record: KeyRecord): void {
    appendInfraction(repoRoot, {
        schema: "aesir.governance.infraction.v1",
        infraction_id: `feneris-key-change-${record.seq}-${record.record_hash.slice(0, 12)}`,
        scope: "trunk",
        rule_id: "FENERIS.SIGNING.KEY_CHANGE",
        severity: "warn",
        status: "open",
        detected_by: { actor_id: "feneris", method: "key_change" },
        timestamps: { detected_at: record.created_at },
        evidence: [{ ref: `signing:${String(record.seq).padStart(6, "0")}.json`, sha256: record.record_hash, kind: "key_record" }],
        feneris_assessment: {
            score: { scope: 5, severity: 7, sensitivity: 8, blast_radius: 5 },
            origin_point: "check:key-change|component:approvalKeyAccept",
            rationale: "The key that approves high-risk commands was changed in a way that needs a second look. Whoever holds the new key can approve everything here.",
        },
        notes: `Key ${record.key_change.key} was accepted (${record.why}: ${record.reason}). Flagged: ${record.flagged.join("; ")}.`,
    }, { writeEnabled: true });
}
