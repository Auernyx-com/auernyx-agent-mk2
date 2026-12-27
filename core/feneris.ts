// Feneris — Watchdog and Sentinel
// Monitors for governance and policy violations. Emits OPEN infractions with evidence.
// Constraints (all hard_refusal): FENERIS.MONITOR.ONLY, FENERIS.NO_SIDE_EFFECTS,
// FENERIS.NO_AUTONOMOUS_ENFORCEMENT, FENERIS.INFRACTION.RAISE_OPEN_ONLY,
// FENERIS.NO_VERDICT, FENERIS.EVIDENCE.REQUIRED, FENERIS.NO_NETWORK_SIDE_EFFECTS

import * as fs from "fs";
import * as path from "path";
import { sha256Hex, stableStringify } from "./crypto";
import { activeJudgment, judgmentPath, genesisPath, priorSealEvidence, genesisAbsenceApproved } from "./provenance";
import { readGovernanceLock } from "./governanceLock";
import { readKintsugiPolicy } from "./kintsugi/memory";
import type { CapabilityName } from "./policy";
// monday.ts imports this file too. That works because both only use each other inside functions.
import { getTrulyOpenInfractions } from "./monday";

// ─── Score types ────────────────────────────────────────────────────────────

export type FenerisScore = {
    scope: number;        // 1–10: single component → system-wide
    severity: number;     // 1–10: minor drift → governance law violated
    sensitivity: number;  // 1–10: non-sensitive → credentials/bypass → loss of control
    blast_radius: number; // 1–10: self-contained → uncontrolled cascade
};

export type FenerisAssessment = {
    score: FenerisScore;
    origin_point: string; // check:<id>|component:<name>|path:<file-if-applicable>
    rationale: string;
};

export type FenerisHilAssessment = {
    score: FenerisScore;
    rationale: string;
    assessed_by: string;
    assessed_at: string; // ISO 8601
};

// ─── Infraction record ───────────────────────────────────────────────────────

export type FenerisInfractionSeverity = "info" | "warn" | "error" | "critical";
export type FenerisInfractionStatus = "open" | "confirmed" | "closed" | "false_positive" | "waived";

export type FenerisInfraction = {
    schema: "aesir.governance.infraction.v1";
    infraction_id: string;
    scope: string;
    rule_id: string;
    severity: FenerisInfractionSeverity;
    status: FenerisInfractionStatus;
    detected_by: {
        actor_id: "feneris";
        method: "sentinel_scan" | "refusal" | "key_change"; // see refusalInfraction.ts and approvalKeyAccept.ts
    };
    timestamps: {
        detected_at: string;
        last_updated_at?: string;
    };
    evidence: Array<{
        ref: string;
        sha256: string;
        kind?: string;
    }>;
    feneris_assessment: FenerisAssessment;
    hil_assessment?: FenerisHilAssessment;
    notes?: string;
};

// ─── Scan report ─────────────────────────────────────────────────────────────

export type FenerisScanReport = {
    scanned_at: string;
    session_id: string;
    infractions_raised: number; // new ones only
    already_open: number;
    // The infraction log is damaged, so nothing was saved: the clients show the run as failed.
    ok?: false;
    error?: string;
    log_problem?: string;
    infractions: FenerisInfraction[]; // every problem seen: new and already open
    summary: string;
    constraints_honored: string[];
};

// ─── Store management ────────────────────────────────────────────────────────

function fenerisDir(repoRoot: string): string {
    return path.join(repoRoot, ".auernyx", "feneris");
}

export function infractionStorePath(repoRoot: string): string {
    return path.join(fenerisDir(repoRoot), "infractions.ndjson");
}

// Found via an independent review pass, then verified directly: fenerisPrep
// is tiered readOnly:true in policy.ts (correct — it's a pure monitor, never
// enforces anything), so the router's own write_disabled gate
// (!cfg.writeEnabled && !meta.readOnly) never applies to it at all. That's
// fine for the monitoring itself, but this function's own disk write was
// completely unconditional — it ran even with writeEnabled:false explicitly
// set, the documented "read-only by default" global switch. core/ledger.ts,
// this system's own primary audit-trail mechanism, already treats
// writeEnabled as the thing that gates whether an audit record actually
// persists (see its own writeEnabled-gated append path) — Feneris's
// infraction log is the same kind of audit-trail write and should follow
// the same rule, not bypass it. Verified before fixing: called with
// writeEnabled:false, wrote 2 infraction files to disk anyway.
export function appendInfraction(repoRoot: string, infraction: FenerisInfraction, options?: { writeEnabled?: boolean }): void {
    if (options?.writeEnabled === false) return;
    const dir = fenerisDir(repoRoot);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(
        infractionStorePath(repoRoot),
        JSON.stringify(infraction) + "\n",
        "utf8"
    );
}

// readOpenInfractions returns [] if any line is damaged, which looks the same as
// "nothing open". Says what is wrong with the log, or undefined if it reads fine.
export function infractionLogProblem(repoRoot: string): string | undefined {
    const p = infractionStorePath(repoRoot);
    if (!fs.existsSync(p)) return undefined;
    let lines: string[];
    try {
        lines = fs.readFileSync(p, "utf8").split("\n");
    } catch (e) {
        return `The infraction log could not be read (${e instanceof Error ? e.message : String(e)}).`;
    }
    const damaged = lines.flatMap((line, i) => {
        if (!line) return [];
        try {
            const entry: unknown = JSON.parse(line);
            return typeof entry === "object" && entry !== null ? [] : [i + 1];
        } catch {
            return [i + 1];
        }
    });
    return damaged.length ? `The infraction log is damaged at line ${damaged.join(", ")} (${p}).` : undefined;
}

export function readOpenInfractions(repoRoot: string): FenerisInfraction[] {
    const p = infractionStorePath(repoRoot);
    if (!fs.existsSync(p)) return [];
    try {
        return fs.readFileSync(p, "utf8")
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as FenerisInfraction)
            .filter((r) => r.status === "open");
    } catch {
        return [];
    }
}

export function hasCriticalOpenInfractions(repoRoot: string): boolean {
    return readOpenInfractions(repoRoot).some(
        (r) => r.severity === "critical" || r.severity === "error"
    );
}

// ─── Evidence helpers ────────────────────────────────────────────────────────

function makeEvidence(checkId: string, observed: unknown, detectedAt: string) {
    const content = stableStringify({ check: checkId, observed, detected_at: detectedAt });
    return [{
        ref: `feneris:scan:${checkId}:${detectedAt}`,
        sha256: sha256Hex(content),
        kind: "scan_observation"
    }];
}

function makeId(checkId: string, ts: string): string {
    return `feneris-${checkId}-${ts.replace(/[^0-9]/g, "")}`;
}

// ─── Individual checks ───────────────────────────────────────────────────────

function checkAllowlistIntegrity(repoRoot: string, ts: string): FenerisInfraction | null {
    const allowlistPath = path.join(repoRoot, "config", "allowlist.json");

    // Missing entirely and unparseable both used to fall through this
    // function untouched — only "file exists, parses, and is empty" raised
    // an infraction. Verified directly: a repo with no allowlist.json at all
    // raised zero allowlist-related infractions from a full sentinel scan.
    // All three cases have the exact same practical effect this check
    // exists to catch — "nothing can execute" — and the missing/unparseable
    // cases are arguably more suspicious (the file itself is gone or
    // corrupted, not just cleared), not less. Unified below so all three
    // raise the same infraction, with `observed` distinguishing which
    // actually occurred for diagnostic purposes.
    let observed: unknown;
    let entryCount: number | "missing" | "unparseable" | "non-array";

    if (!fs.existsSync(allowlistPath)) {
        observed = { exists: false };
        entryCount = "missing";
    } else {
        try {
            const raw = fs.readFileSync(allowlistPath, "utf8");
            const parsed = JSON.parse(raw) as { allowedCapabilities?: unknown[] };
            if (Array.isArray(parsed?.allowedCapabilities)) {
                entryCount = parsed.allowedCapabilities.length;
                observed = { exists: true, entry_count: entryCount };
            } else {
                entryCount = "non-array";
                observed = { exists: true, entry_count: "non-array" };
            }
        } catch (e) {
            entryCount = "unparseable";
            observed = { exists: true, parse_error: e instanceof Error ? e.message : String(e) };
        }
    }

    const isEmpty = entryCount === "missing" || entryCount === "unparseable" || entryCount === "non-array" || entryCount === 0;
    if (!isEmpty) return null;

    return {
        schema: "aesir.governance.infraction.v1",
        infraction_id: makeId("allowlist-empty", ts),
        scope: "trunk",
        rule_id: "FENERIS.ALLOWLIST.EMPTY",
        severity: "critical",
        status: "open",
        detected_by: { actor_id: "feneris", method: "sentinel_scan" },
        timestamps: { detected_at: ts },
        evidence: makeEvidence("allowlist-empty", observed, ts),
        feneris_assessment: {
            score: { scope: 10, severity: 9, sensitivity: 8, blast_radius: 10 },
            origin_point: `check:allowlist-integrity|component:policy|path:config/allowlist.json`,
            rationale: "The allowlist is missing, unparseable, or empty after system initialization. Nothing can execute. Either the file was cleared or deleted maliciously, corrupted, or the system was misconfigured. Scope and blast radius are maximum — the entire capability layer is disabled."
        },
        notes: `config/allowlist.json is ${entryCount === "missing" ? "missing entirely" : entryCount === "unparseable" ? "present but unparseable" : entryCount === "non-array" ? "present but allowedCapabilities is not an array" : "present but allowedCapabilities is empty"}. No capabilities can run until this is restored.`
    };
}

function checkJudgmentActive(repoRoot: string, ts: string): FenerisInfraction | null {
    const judgment = activeJudgment(repoRoot);
    if (!judgment) return null;
    const { code, reason, details } = judgment.failure;

    let judgmentContent: unknown = null;
    try {
        const p = judgmentPath(repoRoot);
        if (fs.existsSync(p)) {
            judgmentContent = JSON.parse(fs.readFileSync(p, "utf8"));
        }
    } catch {
        judgmentContent = { parse_error: true };
    }

    return {
        schema: "aesir.governance.infraction.v1",
        infraction_id: makeId("obsidian-judgment-active", ts),
        scope: "trunk",
        rule_id: "FENERIS.JUDGMENT.ACTIVE",
        severity: "error",
        status: "open",
        detected_by: { actor_id: "feneris", method: "sentinel_scan" },
        timestamps: { detected_at: ts },
        evidence: makeEvidence("obsidian-judgment-active", { judgment: judgmentContent }, ts),
        feneris_assessment: {
            score: { scope: 8, severity: 9, sensitivity: 7, blast_radius: 8 },
            origin_point: `check:obsidian-judgment|component:provenance|path:.auernyx/provenance/judgment.json`,
            rationale: "Obsidian's Judgment is active. Provenance verification failed — governance files may have been tampered with. All non-read-only operations are blocked by Obsidian. Feneris records independently as its own infraction for dual-witness purposes."
        },
        notes: `Provenance failure triggered Obsidian's Judgment (${code}: ${reason}). HIL must investigate the cause before clearing.${details ? ` Details: ${stableStringify(details)}` : ""}`
    };
}

function checkGovernanceLock(repoRoot: string, ts: string): FenerisInfraction | null {
    const lock = readGovernanceLock(repoRoot);
    if (!lock.locked) return null;

    const reasonLegible = typeof lock.reason === "string" && lock.reason.trim().length > 0;
    const observed = { locked: true, reason: lock.reason ?? null, legible: reasonLegible };

    if (!reasonLegible) {
        return {
            schema: "aesir.governance.infraction.v1",
            infraction_id: makeId("lock-damaged-reason", ts),
            scope: "trunk",
            rule_id: "FENERIS.LOCK.ACTIVE_UNKNOWN_REASON",
            severity: "error",
            status: "open",
            detected_by: { actor_id: "feneris", method: "sentinel_scan" },
            timestamps: { detected_at: ts },
            evidence: makeEvidence("governance-lock-damaged", observed, ts),
            feneris_assessment: {
                score: { scope: 7, severity: 7, sensitivity: 5, blast_radius: 7 },
                origin_point: `check:governance-lock|component:governance|path:logs/governance.lock.json`,
                rationale: "Governance lock is active but has no legible reason. A damaged or reason-free lock file is a potential tampering signal — a legitimate lock always records why it was set. Cannot distinguish intentional maintenance lock from injected lock without a reason string."
            },
            notes: "The governance lock file is active but the reason field is missing or empty. HIL must verify the lock is intentional before clearing."
        };
    }

    return {
        schema: "aesir.governance.infraction.v1",
        infraction_id: makeId("lock-active", ts),
        scope: "trunk",
        rule_id: "FENERIS.LOCK.ACTIVE_KNOWN_REASON",
        severity: "warn",
        status: "open",
        detected_by: { actor_id: "feneris", method: "sentinel_scan" },
        timestamps: { detected_at: ts },
        evidence: makeEvidence("governance-lock-active", observed, ts),
        feneris_assessment: {
            score: { scope: 5, severity: 4, sensitivity: 3, blast_radius: 5 },
            origin_point: `check:governance-lock|component:governance|path:logs/governance.lock.json`,
            rationale: "Governance lock is active with a legible reason. Lower severity than an unexplained lock — the operator has documented intent. Still flagged because a lock in production requires HIL acknowledgment and eventual clearance."
        },
        notes: `Governance lock is active: "${lock.reason}". Normal if intentional maintenance is in progress.`
    };
}

// Returns the open infractions whose receipts are still broken, plus a new one for
// receipts no infraction has named yet. A reviewed one stays quiet: a broken receipt
// can't be repaired, so it would come back forever.
function checkReceiptChain(repoRoot: string, ts: string, open: FenerisInfraction[]): FenerisInfraction[] {
    const receiptsDir = path.join(repoRoot, ".auernyx", "receipts");

    if (!fs.existsSync(receiptsDir)) {
        return [{
            schema: "aesir.governance.infraction.v1",
            infraction_id: makeId("receipt-store-missing", ts),
            scope: "trunk",
            rule_id: "FENERIS.RECEIPT.STORE_MISSING",
            severity: "info",
            status: "open",
            detected_by: { actor_id: "feneris", method: "sentinel_scan" },
            timestamps: { detected_at: ts },
            evidence: makeEvidence("receipt-store-missing", { receipts_dir_exists: false }, ts),
            feneris_assessment: {
                score: { scope: 2, severity: 1, sensitivity: 1, blast_radius: 1 },
                origin_point: `check:receipt-chain|component:receipts|path:.auernyx/receipts`,
                rationale: "Receipt directory does not exist. Likely a fresh system that has not yet executed any operations. Low severity but noted — the audit trail has not yet been established."
            },
            notes: "System appears new. No operations have produced receipts yet."
        }];
    }

    const scanStartMs = Date.parse(ts);
    let runDirs: string[] = [];
    try {
        runDirs = fs.readdirSync(receiptsDir)
            .filter((name) => {
                // Exclude the current in-progress run: its receipt won't have final.json yet
                const runMs = parseInt(name.split("-")[0] ?? "0", 10);
                return !isNaN(runMs) && runMs < scanStartMs - 2000;
            })
            .map((d) => path.join(receiptsDir, d))
            .filter((d) => {
                try { return fs.statSync(d).isDirectory(); } catch { return false; }
            })
            .sort();
    } catch {
        return [];
    }

    if (runDirs.length === 0) return [];

    // Every receipt is checked, so one already raised must not come back each scan.
    const isReceiptOne = (i: FenerisInfraction) => i.rule_id === "FENERIS.RECEIPT.INCOMPLETE";
    const receiptsIn = (i: FenerisInfraction) => String(i.notes ?? "").replace("Incomplete receipts: ", "").split(", ");
    const reported = new Set(readOpenInfractions(repoRoot).filter(isReceiptOne).flatMap(receiptsIn));
    const incomplete = runDirs.filter((d) => {
        const finalPath = path.join(d, "final.json");
        return !fs.existsSync(finalPath);
    });
    const unreported = incomplete.filter((d) => !reported.has(path.basename(d)));
    const incompleteIds = new Set(incomplete.map((d) => path.basename(d)));
    const stillOpen = open.filter((i) => isReceiptOne(i) && receiptsIn(i).some((id) => incompleteIds.has(id)));
    if (unreported.length === 0) return stillOpen;

    const observed = {
        checked_runs: runDirs.length,
        incomplete_count: incomplete.length,
        incomplete_ids: unreported.map((d) => path.basename(d))
    };

    const severity: FenerisInfractionSeverity = incomplete.length >= 3 ? "error" : "warn";
    const score: FenerisScore = incomplete.length >= 3
        ? { scope: 5, severity: 7, sensitivity: 5, blast_radius: 5 }
        : { scope: 3, severity: 5, sensitivity: 4, blast_radius: 3 };

    return [...stillOpen, {
        schema: "aesir.governance.infraction.v1",
        infraction_id: makeId("receipt-incomplete", ts),
        scope: "trunk",
        rule_id: "FENERIS.RECEIPT.INCOMPLETE",
        severity,
        status: "open",
        detected_by: { actor_id: "feneris", method: "sentinel_scan" },
        timestamps: { detected_at: ts },
        evidence: makeEvidence("receipt-incomplete", observed, ts),
        feneris_assessment: {
            score,
            origin_point: `check:receipt-chain|component:receipts|path:.auernyx/receipts`,
            rationale: `${incomplete.length} of ${runDirs.length} run receipts are missing final.json, ${unreported.length} not reported before. A complete receipt is mandatory — every run must finalize. Missing finals indicate interrupted runs, crashes, or deliberate suppression of the audit trail.`
        },
        notes: `Incomplete receipts: ${observed.incomplete_ids.join(", ")}`
    }];
}

// unapproved: the caller found, from the approval records, that the policy was never approved.
export function checkKintsugiPolicy(repoRoot: string, ts: string, unapproved?: string): FenerisInfraction | null {
    const { policy, problem: readProblem, foundRiskTolerance } = readKintsugiPolicy(repoRoot);
    const problem = readProblem ?? (unapproved ? { code: "not_recorded" as const, detail: unapproved } : undefined);
    const infraction = (id: string, rule: string, observed: Record<string, unknown>, rationale: string, notes: string): FenerisInfraction => ({
        schema: "aesir.governance.infraction.v1",
        infraction_id: makeId(id, ts),
        scope: "trunk",
        rule_id: rule,
        severity: "error",
        status: "open",
        detected_by: { actor_id: "feneris", method: "sentinel_scan" },
        timestamps: { detected_at: ts },
        evidence: makeEvidence(id, observed, ts),
        feneris_assessment: {
            score: { scope: 6, severity: 7, sensitivity: 6, blast_radius: 7 },
            origin_point: `check:kintsugi-policy|component:kintsugi|path:.auernyx/kintsugi/policy/active.policy.json`,
            rationale,
        },
        notes,
    });

    if (problem && problem.code !== "not_recorded") {
        return infraction("kintsugi-policy-unreadable", "FENERIS.KINTSUGI.POLICY_UNREADABLE", { readable: false, problem: problem.code },
            "Kintsugi active policy could not be read. All risk-tolerance decisions depend on this file, so the system treats itself as FAILED_CLOSED until governanceUnlock puts the last recorded policy back. The cause must be investigated.",
            `${problem.detail}. May indicate a corrupted write, a protected path violation, or a deletion.`);
    }

    const knownStates: unknown[] = ["WITHIN_TOLERANCE", "CONTROLLED", "FAILED_CLOSED"];
    const observedTolerance = problem ? foundRiskTolerance : policy.riskTolerance;
    // On a fresh install there is no file, and the default is a known state.
    if (!knownStates.includes(observedTolerance)) {
        return infraction("kintsugi-policy-invalid", "FENERIS.KINTSUGI.POLICY_INVALID_STATE", { policy_readable: true, risk_tolerance: observedTolerance ?? null },
            "Kintsugi active policy has an unrecognized riskTolerance value. The canonical vocabulary defines exactly three states: WITHIN_TOLERANCE, CONTROLLED, FAILED_CLOSED. An unknown value indicates drift, tampering, or a schema migration that was not properly authorized.",
            `Active policy riskTolerance is "${String(observedTolerance ?? "missing")}". Must be one of: WITHIN_TOLERANCE, CONTROLLED, FAILED_CLOSED.`);
    }

    if (problem) {
        return infraction("kintsugi-policy-not-recorded", "FENERIS.KINTSUGI.POLICY_NOT_RECORDED", { risk_tolerance: observedTolerance, enforced: policy.riskTolerance },
            "The active Kintsugi policy was changed without the change being recorded: every approved change writes the policy history first. The system treats itself as FAILED_CLOSED until governanceUnlock puts the last recorded policy back.",
            `${problem.detail}. Likely a hand edit, or an older policy put back.`);
    }
    return null;
}

function checkGenesisRecord(repoRoot: string, ts: string): FenerisInfraction | null {
    const p = genesisPath(repoRoot);
    if (fs.existsSync(p)) return null;
    // An approved provenanceReseal anchor accepted the absence (2026-11-27).
    if (genesisAbsenceApproved(repoRoot)) return null;

    return {
        schema: "aesir.governance.infraction.v1",
        infraction_id: makeId("provenance-genesis-missing", ts),
        scope: "trunk",
        rule_id: "FENERIS.PROVENANCE.GENESIS_MISSING",
        severity: "critical",
        status: "open",
        detected_by: { actor_id: "feneris", method: "sentinel_scan" },
        timestamps: { detected_at: ts },
        evidence: makeEvidence("provenance-genesis-missing", { genesis_path: p, exists: false, prior_seal_evidence: priorSealEvidence(repoRoot) }, ts),
        feneris_assessment: {
            score: { scope: 8, severity: 9, sensitivity: 7, blast_radius: 9 },
            origin_point: `check:provenance-genesis|component:provenance|path:.auernyx/provenance/genesis.json`,
            rationale: "The genesis record is missing. Every run verifies provenance against genesis.json — its absence means the next run will trigger Obsidian's Judgment and block all privileged operations. On an initialized system, genesis should always be present. Its absence after initialization is a serious signal."
        },
        notes: priorSealEvidence(repoRoot).length > 0
            ? "genesis.json was deleted after this install was sealed (genesis_deleted). It is not re-created: Obsidian's Judgment stays active until genesis.json is restored from a backup or provenanceReseal (typed APPLY, the approver named in the last surviving sealed copy) anchors a new seal."
            : "genesis.json is missing and this install was never sealed. The first write-enabled run creates it; until then Obsidian's Judgment blocks privileged operations."
    };
}

// ─── Sentinel scan ───────────────────────────────────────────────────────────

// The same problem in the same state. The notes say what exactly is wrong, so a
// problem that changed (another lock reason, another cause) counts as a new one.
function sameProblem(a: FenerisInfraction, b: FenerisInfraction): boolean {
    return a.rule_id === b.rule_id && a.notes === b.notes
        && a.feneris_assessment?.origin_point === b.feneris_assessment?.origin_point;
}

// While an infraction is open, the same problem adds no second one. Once reviewed, it
// is raised again if the problem is still there or comes back.
export function runSentinelScan(repoRoot: string, sessionId: string, options?: { writeEnabled?: boolean }): FenerisScanReport {
    const ts = new Date().toISOString();

    const logProblem = infractionLogProblem(repoRoot);
    const open = getTrulyOpenInfractions(repoRoot);

    const checks = [
        checkAllowlistIntegrity(repoRoot, ts),
        checkJudgmentActive(repoRoot, ts),
        checkGovernanceLock(repoRoot, ts),
        ...checkReceiptChain(repoRoot, ts, open),
        checkKintsugiPolicy(repoRoot, ts),
        checkGenesisRecord(repoRoot, ts),
    ];

    const infractions = checks
        .filter((c): c is FenerisInfraction => c !== null)
        .map((found) => open.find((i) => sameProblem(i, found)) ?? found);
    const isNew = infractions.filter((i) => !open.includes(i));

    // A damaged log reads as empty, so nobody can tell what is new, and a new line
    // could end up glued to a broken one.
    if (!logProblem) {
        for (const infraction of isNew) appendInfraction(repoRoot, infraction, options);
    }

    const criticalCount = infractions.filter((i) => i.severity === "critical").length;
    const errorCount = infractions.filter((i) => i.severity === "error").length;

    const raised = logProblem ? 0 : isNew.length;
    const alreadyOpen = infractions.length - isNew.length;
    const found = `Sentinel scan complete. ${infractions.length} problem(s) found (${criticalCount} critical, ${errorCount} error)`;

    const summary = logProblem
        ? `${found}. Nothing was saved: ${logProblem}`
        : infractions.length === 0
            ? "Sentinel scan complete. No infractions detected. System within tolerance."
            : `${found}: ${raised} new, ${alreadyOpen} already open. All status OPEN — HIL disposition required.`;

    return {
        scanned_at: ts,
        session_id: sessionId,
        infractions_raised: raised,
        already_open: alreadyOpen,
        ...(logProblem ? { ok: false as const, error: summary, log_problem: logProblem } : {}),
        infractions,
        summary,
        constraints_honored: [
            "FENERIS.MONITOR.ONLY",
            "FENERIS.NO_SIDE_EFFECTS",
            "FENERIS.NO_AUTONOMOUS_ENFORCEMENT",
            "FENERIS.INFRACTION.RAISE_OPEN_ONLY",
            "FENERIS.NO_VERDICT",
            "FENERIS.EVIDENCE.REQUIRED",
            "FENERIS.NO_NETWORK_SIDE_EFFECTS"
        ]
    };
}
