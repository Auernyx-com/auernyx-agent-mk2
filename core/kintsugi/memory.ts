import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { createHash, randomUUID } from "crypto";
import { REASONS_VERSION, type RefusalReasonCode } from "./reasons";
import { loadConfig } from "../config";
import { sleepSync, withFileLock } from "../fileLock";
import { asRefusal } from "../governanceRefusal";
import { hasBeenSealed } from "../sealState";

export type FailureType = "logic" | "data" | "execution" | "governance";
export type RecoveryAction = "none" | "retry" | "override" | "rollback" | "compensate";
export type FailureSeverity = "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";

export type MandatoryFailureRecord = {
    failure_id: string;
    timestamp: string;
    system: string;
    failure_type: FailureType;
    trigger: string;
    inputs_snapshot: string;
    pre_state: string;
    post_state: string;
    recovery_action: RecoveryAction;
    authorized_by: string;
    notes?: string;
};

export type MandatoryRefusalRecord = {
    refusal_id: string;
    timestamp: string;
    system: string;
    requested_action: string;
    refusal_reason: RefusalReasonCode;
    reasons_version: number;
    policy_refs: string[];
    risk_level: FailureSeverity;
    what_would_be_required: string;
    notes?: string;
};

export type KintsugiRecord = MandatoryFailureRecord & {
    severity?: FailureSeverity;
    normalized_error_code?: string;
    signature?: string;

    record_kind?: "MFR";

    prev_hash?: string;
    record_hash?: string;

    policy_before_hash?: string;
    policy_after_hash?: string;
    change_set?: Record<string, { from: unknown; to: unknown }>;
    approved_by?: string;
    approval_timestamp?: string;
    risk_level?: "CONTROLLED" | "ELEVATED" | "CRITICAL";
    blast_radius?: string[];

    baseline_snapshot_path?: string;
    baseline_snapshot_hash?: string;

    // Set on the record a person approved after records were lost or damaged. It
    // starts a new chain and names exactly what was accepted.
    accepted_problems?: string[];
    // The accepted-loss record before this one, if any.
    earlier_restart?: string;
    // Hashes of the records that were still there. Nothing later links to the last
    // of them, so this is what shows if one goes missing.
    surviving_records?: string[];
    chain_tip_was_missing?: true;
};

export type KintsugiRefusalRecord = MandatoryRefusalRecord & {
    record_kind: "MRR";

    prev_hash?: string;
    record_hash?: string;
    // No chain tip said which record was the newest when this one was written.
    chain_tip_was_missing?: true;

    normalized_error_code?: string;
    signature?: string;
};

export type KintsugiLedgerRecord = KintsugiRecord | KintsugiRefusalRecord;

const KINTSUGI_DIR = path.join(".auernyx", "kintsugi");
const LEDGER_RECORDS_DIR = path.join(KINTSUGI_DIR, "ledger", "records");
const POLICY_DIR = path.join(KINTSUGI_DIR, "policy");
const POLICY_HISTORY_DIR = path.join(POLICY_DIR, "history");
const ACTIVE_POLICY_FILE = path.join(POLICY_DIR, "active.policy.json");

export type KintsugiPolicy = {
    confirmArtifactWrites: boolean;
    strictPreflightForArtifactWrites: boolean;
    showKintsugiOutputOnFailure: boolean;
    driftDetectionEnabled: boolean;
    riskTolerance: "WITHIN_TOLERANCE" | "CONTROLLED" | "FAILED_CLOSED";
    approverIdentity?: string;

    allowRollback: boolean;
    rollbackWindowDays: number;
    rollbackMaxDepth: number;
    rollbackRequiresIntegrityPass: boolean;
    rollbackRiskClass: "WITHIN_TOLERANCE" | "CONTROLLED";
};

const DEFAULT_POLICY: KintsugiPolicy = {
    confirmArtifactWrites: true,
    strictPreflightForArtifactWrites: false,
    showKintsugiOutputOnFailure: false,
    driftDetectionEnabled: true,
    riskTolerance: "WITHIN_TOLERANCE",
    approverIdentity: undefined,

    allowRollback: true,
    rollbackWindowDays: 30,
    rollbackMaxDepth: 10,
    rollbackRequiresIntegrityPass: true,
    rollbackRiskClass: "CONTROLLED",
};

// Fail closed: WITHIN_TOLERANCE and CONTROLLED are the only open states.
// FAILED_CLOSED counts as closed, and so does any value outside the three
// canonical states (drift or tampering; Feneris raises
// kintsugi-policy-invalid for those), because an unknown state is treated as
// the strictest one, never a looser one. The one definition the router,
// governanceUnlock and proposeFixes all use.
export function isRiskToleranceFailClosed(riskTolerance: unknown): boolean {
    return riskTolerance !== "WITHIN_TOLERANCE" && riskTolerance !== "CONTROLLED";
}

export type PolicyProblem = { code: "unreadable" | "missing" | "not_recorded"; detail: string };

export type PolicyReading = {
    // What to enforce. With a problem: the last recorded policy, closed.
    policy: KintsugiPolicy;
    problem?: PolicyProblem;
    // riskTolerance exactly as the file has it, for reporting.
    foundRiskTolerance?: unknown;
    // The file itself was read. Unset when it is missing or damaged.
    activeHash?: string;
};

// The active policy counts only if it is what was last activated: every
// activation writes the same policy to the history first. Anything else (damaged,
// deleted, edited by hand, an older one put back) is FAILED_CLOSED until
// governanceUnlock restores the last recorded policy.
export function readKintsugiPolicy(repoRoot: string): PolicyReading {
    let reading = readPolicyOnce(repoRoot);
    // Another process may be between its history write and the active file.
    for (let i = 0; i < 2 && reading.problem?.code === "not_recorded"; i++) {
        sleepSync(20);
        reading = readPolicyOnce(repoRoot);
    }
    return reading;
}

function readPolicyOnce(repoRoot: string): PolicyReading {
    const history = readPolicyHistory(repoRoot);
    const closed = (problem: PolicyProblem, found?: Record<string, unknown>): PolicyReading => ({
        policy: {
            ...(history.lastGood ?? DEFAULT_POLICY),
            // Already closed: keep the value found, so it can be reported as it is.
            riskTolerance: found && isRiskToleranceFailClosed(found.riskTolerance)
                ? (found.riskTolerance as KintsugiPolicy["riskTolerance"])
                : "FAILED_CLOSED",
        },
        problem,
        ...(found ? { foundRiskTolerance: found.riskTolerance, activeHash: policyHash(found as KintsugiPolicy) } : {}),
    });

    let raw: string;
    try {
        raw = fs.readFileSync(path.join(repoRoot, ACTIVE_POLICY_FILE), { encoding: "utf8" });
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
            return closed({ code: "unreadable", detail: `The active Kintsugi policy could not be read (${e instanceof Error ? e.message : String(e)})` });
        }
        if (!policyMustExist(repoRoot)) return { policy: { ...DEFAULT_POLICY } };
        return closed({ code: "missing", detail: "The active Kintsugi policy file is missing, but this install had one" });
    }

    let found: unknown;
    try {
        found = JSON.parse(raw);
    } catch {
        // damaged, handled below
    }
    if (!found || typeof found !== "object" || Array.isArray(found)) {
        return closed({ code: "unreadable", detail: "The active Kintsugi policy file is damaged" });
    }

    const active = found as Record<string, unknown>;
    if (history.damagedFile) {
        return closed({
            code: "not_recorded",
            detail: `The newest Kintsugi policy snapshot is damaged (${POLICY_HISTORY_DIR}/${history.damagedFile}). ` +
                "Restore it from a backup. Without one, move it out of the history folder and keep it as evidence: " +
                "governanceUnlock then works, unless the file came from an approved policy change",
        }, active);
    }
    if (!history.newest || policyHash(history.newest) !== policyHash(active as KintsugiPolicy)) {
        return closed({ code: "not_recorded", detail: "The active Kintsugi policy is not the last one recorded in the policy history" }, active);
    }
    return {
        policy: { ...DEFAULT_POLICY, ...(active as Partial<KintsugiPolicy>) },
        foundRiskTolerance: active.riskTolerance,
        activeHash: policyHash(active as KintsugiPolicy),
    };
}

export function getKintsugiPolicy(repoRoot: string): KintsugiPolicy {
    return readKintsugiPolicy(repoRoot).policy;
}

// A copy saved under another name is not a snapshot, and would sort as the newest.
const SNAPSHOT_NAME = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)_(\d{3})Z_.+\.policy\.json$/;

function policyHistoryFiles(repoRoot: string): string[] {
    try {
        return fs.readdirSync(path.join(repoRoot, POLICY_HISTORY_DIR)).filter((f) => SNAPSHOT_NAME.test(f)).sort();
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw e;
    }
}

function readPolicySnapshot(repoRoot: string, file: string): KintsugiPolicy | undefined {
    try {
        const { policy, policy_hash } = JSON.parse(fs.readFileSync(path.join(repoRoot, POLICY_HISTORY_DIR, file), { encoding: "utf8" }));
        const valid = policy && typeof policy === "object" && !Array.isArray(policy) && policyHash(policy) === policy_hash;
        return valid ? (policy as KintsugiPolicy) : undefined;
    } catch {
        return undefined;
    }
}

// newest: undefined if the newest snapshot is damaged. lastGood: the newest one that isn't.
function readPolicyHistory(repoRoot: string): { newest?: KintsugiPolicy; lastGood?: KintsugiPolicy; damagedFile?: string } {
    let files: string[];
    try {
        files = policyHistoryFiles(repoRoot);
    } catch {
        return {};
    }
    const newest = files.length ? readPolicySnapshot(repoRoot, files[files.length - 1]) : undefined;
    let lastGood = newest;
    for (let i = files.length - 2; !lastGood && i >= 0; i--) lastGood = readPolicySnapshot(repoRoot, files[i]);
    return { newest, lastGood, ...(files.length && !newest ? { damagedFile: files[files.length - 1] } : {}) };
}

// Sealing creates the policy, and nothing is written to Kintsugi before it
// exists, so after either of those a missing file is not a fresh install.
function policyMustExist(repoRoot: string): boolean {
    if (hasBeenSealed(repoRoot)) return true;
    return [POLICY_HISTORY_DIR, LEDGER_RECORDS_DIR].some((dir) => {
        try {
            return fs.readdirSync(path.join(repoRoot, dir)).some((f) => f.endsWith(".json"));
        } catch (e) {
            return (e as NodeJS.ErrnoException).code !== "ENOENT";
        }
    });
}

export function policyHash(policy: KintsugiPolicy): string {
    return sha256Hex(stableStringify(policy));
}

export function makeSnapshotHash(input: unknown): string {
    const payload = typeof input === "string" ? input : stableStringify(input);
    return sha256Hex(payload);
}

export function makeMfr(params: Omit<MandatoryFailureRecord, "failure_id" | "timestamp">): MandatoryFailureRecord {
    return {
        failure_id: randomUUID(),
        timestamp: new Date().toISOString(),
        ...params,
    };
}

export function makeMrr(params: Omit<MandatoryRefusalRecord, "refusal_id" | "timestamp">): MandatoryRefusalRecord {
    return {
        refusal_id: randomUUID(),
        timestamp: new Date().toISOString(),
        ...params,
    };
}

export function getApproverIdentity(repoRoot: string): string {
    const cfg = loadConfig(repoRoot);
    const configured = String(cfg.governance.approverIdentity ?? "").trim();
    if (configured) return configured;

    const policy = getKintsugiPolicy(repoRoot);
    const policyIdentity = String(policy.approverIdentity ?? "").trim();
    if (policyIdentity) return policyIdentity;

    return os.userInfo().username;
}

export async function recordRefusal(
    repoRoot: string,
    params: Omit<MandatoryRefusalRecord, "refusal_id" | "timestamp" | "reasons_version"> & { notes?: string }
): Promise<KintsugiRefusalRecord> {
    await ensurePolicyInitialized(repoRoot);

    const base: MandatoryRefusalRecord = makeMrr({
        reasons_version: REASONS_VERSION,
        ...params,
    });

    const record: KintsugiRefusalRecord = {
        ...base,
        record_kind: "MRR",
        normalized_error_code: `REFUSAL_${base.refusal_reason}`,
        signature: `refusal::${base.system}::${base.requested_action}::${base.refusal_reason}`,
    };

    return (await recordLedger(repoRoot, record)) as KintsugiRefusalRecord;
}

export async function recordFailure(repoRoot: string, record: KintsugiRecord): Promise<KintsugiRecord> {
    await ensurePolicyInitialized(repoRoot);

    const normalized: KintsugiRecord = { record_kind: "MFR", ...record };
    return (await recordLedger(repoRoot, normalized)) as KintsugiRecord;
}

export async function recordHumanApprovedPolicyChange(
    repoRoot: string,
    params: {
        suggestionId: string;
        reason: string;
        before: KintsugiPolicy;
        after: KintsugiPolicy;
        // The policy being replaced, when the record names another one as before.
        inForce?: KintsugiPolicy;
        riskLevel: "CONTROLLED" | "ELEVATED" | "CRITICAL";
        blastRadius: string[];
    }
): Promise<void> {
    const approvedBy = getApproverIdentity(repoRoot);
    const approvalTimestamp = new Date().toISOString();

    const beforeHash = policyHash(params.before);
    const afterHash = policyHash(params.after);
    const changeSet = diffPolicy(params.before, params.after);

    const record: KintsugiRecord = {
        ...makeMfr({
            system: "kintsugi:policy",
            failure_type: "governance",
            trigger: "Human-approved policy change",
            inputs_snapshot: makeSnapshotHash({
                suggestionId: params.suggestionId,
                reason: params.reason,
            }),
            pre_state: beforeHash,
            post_state: afterHash,
            recovery_action: "override",
            authorized_by: approvedBy,
            notes: "Policy changes are recorded to prevent silent correction.",
        }),
        severity: severityForRisk(params.riskLevel),
        normalized_error_code: "POLICY_CHANGE",
        signature: `governance::kintsugi:policy::Human-approved policy change::POLICY_CHANGE`,
        policy_before_hash: beforeHash,
        policy_after_hash: afterHash,
        change_set: changeSet,
        approved_by: approvedBy,
        approval_timestamp: approvalTimestamp,
        risk_level: params.riskLevel,
        blast_radius: params.blastRadius,
    };

    // Recorded before it takes effect: no record, no change.
    writePolicySnapshotAndActivate(repoRoot, params.after, {
        suggestionId: params.suggestionId,
        reason: params.reason,
        approvedBy,
        riskLevel: params.riskLevel,
        blastRadius: params.blastRadius,
    }, params.inForce ?? params.before, (activate) => appendRecord(repoRoot, record, activate));
}

export function severityForRisk(riskLevel: "CONTROLLED" | "ELEVATED" | "CRITICAL"): FailureSeverity {
    return riskLevel === "CRITICAL" ? "CRITICAL" : riskLevel === "ELEVATED" ? "HIGH" : "MEDIUM";
}

export type KintsugiIntegrity = {
    ok: boolean;
    warnings: string[];
    // Only the active policy file is wrong: governanceUnlock can repair that.
    activePolicyProblem?: string;
    okExceptActivePolicy: boolean;
    // Lost or damaged records and snapshots. Restoring them from a backup clears
    // it; without one, governanceUnlock can accept this exact list (hash).
    recordProblems?: { list: string[]; hash: string };
};

export async function verifyKintsugiIntegrity(
    repoRoot: string,
    options?: { initializePolicy?: boolean }
): Promise<KintsugiIntegrity> {
    const envWriteEnabled = process.env.AUERNYX_WRITE_ENABLED === "1";
    const initializePolicy = options?.initializePolicy ?? envWriteEnabled;
    if (initializePolicy) {
        await ensurePolicyInitialized(repoRoot);
    }

    const { problems, notes, records } = findRecordProblems(repoRoot);
    const activePolicyProblem = findActivePolicyProblem(repoRoot, records);
    const okExceptActivePolicy = problems.length === 0;
    return {
        ok: okExceptActivePolicy && !activePolicyProblem,
        okExceptActivePolicy,
        ...(activePolicyProblem ? { activePolicyProblem } : {}),
        ...(problems.length ? { recordProblems: { list: problems, hash: problemsHash(problems) } } : {}),
        warnings: [...problems, ...notes, ...(activePolicyProblem ? [activePolicyProblem] : [])],
    };
}

const problemsHash = (problems: string[]) => sha256Hex(stableStringify([...problems].sort()));

// problems: what is wrong and nobody has accepted. notes: said, but not wrong.
function findRecordProblems(repoRoot: string): ReturnType<typeof readRecordProblems> {
    // Another process may be saving a record or a policy change right now, which can
    // look like a loss. A real one reads the same twice.
    let found = readRecordProblems(repoRoot);
    for (let i = 0; i < 10 && found.problems.length; i++) {
        sleepSync(20);
        const again = readRecordProblems(repoRoot);
        const same = problemsHash(again.problems) === problemsHash(found.problems);
        found = again;
        if (same) break;
    }
    return found;
}

function readRecordProblems(repoRoot: string): { problems: string[]; notes: string[]; records: KintsugiLedgerRecord[] } {
    const { records, problems: unreadable } = readRecords(repoRoot);
    const chain = validateLedgerChain(records);
    const found = [...unreadable, ...tipWasMissing(records), ...missingSurvivors(records), ...chain.warnings, ...validatePolicySnapshots(repoRoot, records)];

    const losses = acceptedLosses(records);
    const accepted = new Set(losses.flatMap((r) => r.accepted_problems ?? []));
    // Accepting writes a new tip, so what is wrong with the tip now is always new.
    const problems = [...chainTipProblems(repoRoot, records), ...found.filter((p) => !accepted.has(p))];
    return {
        problems,
        notes: [
            ...chain.notes,
            ...losses.map((r) => `Lost or damaged records accepted by the approver ${r.approved_by} on ${r.timestamp}: ${r.accepted_problems?.length} problem(s), see record ${r.failure_id}`),
        ],
        records,
    };
}

// Records a person's typed acceptance of exactly the problems they were shown.
// Nothing is deleted or repaired; the chain starts again at this record.
export function acceptRecordLoss(repoRoot: string, expectedHash: string, reason: string): { accepted: string[] } {
    const base = path.join(repoRoot, LEDGER_RECORDS_DIR);
    return withRecordsLock(base, () => {
        const { problems, records } = findRecordProblems(repoRoot);
        if (!problems.length || problemsHash(problems) !== expectedHash) {
            throw new Error("kintsugi_problems_changed: the list of lost or damaged records changed since it was shown; review it again");
        }
        const approvedBy = getApproverIdentity(repoRoot);
        const earlier = newestAcceptedLoss(records);
        writeRecord(base, {
            ...makeMfr({
                system: "kintsugi:ledger",
                failure_type: "data",
                trigger: "Human-accepted loss of Kintsugi records",
                inputs_snapshot: expectedHash,
                pre_state: "records_lost_or_damaged",
                post_state: "chain_restarted",
                recovery_action: "override",
                authorized_by: approvedBy,
                notes: reason,
            }),
            record_kind: "MFR",
            severity: "CRITICAL",
            normalized_error_code: "RECORD_LOSS_ACCEPTED",
            approved_by: approvedBy,
            approval_timestamp: new Date().toISOString(),
            risk_level: "CRITICAL",
            accepted_problems: problems,
            surviving_records: records.map((r) => String(r.record_hash)),
            ...(earlier ? { earlier_restart: String(earlier.record_hash) } : {}),
        }, undefined);
        return { accepted: problems };
    });
}

function acceptedLosses(records: KintsugiLedgerRecord[]): KintsugiRecord[] {
    return records.filter((r): r is KintsugiRecord => Array.isArray((r as KintsugiRecord).accepted_problems) && !r.prev_hash && recordIntact(r));
}

function newestAcceptedLoss(records: KintsugiLedgerRecord[]): KintsugiRecord | undefined {
    const all = acceptedLosses(records);
    const replaced = new Set(all.map((r) => r.earlier_restart));
    return all.find((r) => !replaced.has(r.record_hash));
}

function recordIntact(rec: KintsugiLedgerRecord): boolean {
    return rec.record_hash === sha256Hex(stableStringify({ ...rec, record_hash: undefined }));
}

function missingSurvivors(records: KintsugiLedgerRecord[]): string[] {
    const here = new Set(records.map((r) => String(r.record_hash)));
    const gone = acceptedLosses(records).flatMap((r) => r.surviving_records ?? []).filter((hash) => !here.has(hash));
    return [...new Set(gone)].map((hash) => `Record ${hash.slice(0, 8)} is missing or damaged; it was still there when an earlier loss was accepted`);
}

function tipWasMissing(records: KintsugiLedgerRecord[]): string[] {
    return records
        .filter((r) => r.chain_tip_was_missing)
        .map((r) => `The chain tip was missing when record ${ledgerRecordId(r)} was written, so records before it may be lost`);
}

// Outside the ledger folder: says there were records, should that folder be emptied.
const recordsStartedPath = (repoRoot: string) => path.join(repoRoot, KINTSUGI_DIR, "records-started");

function chainTipProblems(repoRoot: string, records: KintsugiLedgerRecord[]): string[] {
    const tip = readChainTip(path.join(repoRoot, LEDGER_RECORDS_DIR));
    const out: string[] = [];
    const started = fs.existsSync(recordsStartedPath(repoRoot));
    if (tip.state === "missing" && !records.length && started) out.push("All Kintsugi records are missing");
    if (tip.state === "damaged") out.push("The Kintsugi chain tip file is damaged");
    // One record without a tip can be a crash on the very first write, but not once
    // records-started is there: that is written after the first tip.
    if (tip.state === "missing" && (records.length > 1 || (records.length === 1 && started))) out.push("The Kintsugi chain tip file is missing");
    if (tip.state === "ok" && !records.some((r) => r.record_hash === tip.hash)) {
        out.push(`The newest Kintsugi record is missing or damaged: no record with hash ${tip.hash.slice(0, 8)}`);
    }
    return out;
}

export async function readFailures(repoRoot: string): Promise<KintsugiLedgerRecord[]> {
    return readRecords(repoRoot).records;
}

// Append-only: damaged files are reported, never deleted or repaired here.
function readRecords(repoRoot: string): { records: KintsugiLedgerRecord[]; problems: string[] } {
    const recordsDir = path.join(repoRoot, LEDGER_RECORDS_DIR);
    let files: string[];
    try {
        files = fs.readdirSync(recordsDir);
    } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        return { records: [], problems: code === "ENOENT" ? [] : [`The Kintsugi records folder could not be read (${code})`] };
    }

    const records: KintsugiLedgerRecord[] = [];
    const problems: string[] = [];
    for (const file of files.filter((f) => f.endsWith(".json")).sort()) {
        try {
            const record = JSON.parse(fs.readFileSync(path.join(recordsDir, file), { encoding: "utf8" }));
            if (!record || typeof record !== "object" || Array.isArray(record)) throw new Error("not a record");
            records.push(record as KintsugiLedgerRecord);
        } catch {
            problems.push(`Kintsugi record is damaged or can't be read: ${file}`);
        }
    }
    return { records, problems };
}

export function recordsWithCode(repoRoot: string, code: string): KintsugiRecord[] {
    return readRecords(repoRoot).records.filter((r): r is KintsugiRecord => r.record_kind !== "MRR" && r.normalized_error_code === code);
}

export function newestRecordHash(repoRoot: string): string | undefined {
    const base = path.join(repoRoot, LEDGER_RECORDS_DIR);
    const tip = readChainTip(base);
    return tip.state === "ok" ? tip.hash : getLastLedgerRecordSync(base)?.record_hash;
}

export async function getLastLedgerRecord(repoRoot: string): Promise<KintsugiLedgerRecord | undefined> {
    const recordsDir = path.join(repoRoot, LEDGER_RECORDS_DIR);
    let files: string[];
    try {
        files = fs.readdirSync(recordsDir);
    } catch {
        return undefined;
    }
    
    // Optimize: find max instead of full sort when only need last element
    let lastFile: string | undefined;
    for (const f of files) {
        if (f.endsWith(".json")) {
            if (!lastFile || f > lastFile) {
                lastFile = f;
            }
        }
    }
    
    if (!lastFile) return undefined;
    try {
        const raw = fs.readFileSync(path.join(recordsDir, lastFile), { encoding: "utf8" });
        return JSON.parse(raw) as KintsugiLedgerRecord;
    } catch {
        return undefined;
    }
}

export async function ledgerHasRecordHash(repoRoot: string, recordHash: string): Promise<boolean> {
    if (!recordHash) return false;
    const records = await readFailures(repoRoot);
    return records.some((r) => String((r as any).record_hash ?? "") === recordHash);
}

export async function snapshotPolicyAndActivate(
    repoRoot: string,
    policy: KintsugiPolicy,
    meta: {
        suggestionId: string;
        reason: string;
        approvedBy: string;
        riskLevel: "CONTROLLED" | "ELEVATED" | "CRITICAL";
        blastRadius: string[];
    },
    replaces: KintsugiPolicy = getKintsugiPolicy(repoRoot)
): Promise<{ snapshotPath: string; hash: string }> {
    await ensurePolicyInitialized(repoRoot);
    return writePolicySnapshotAndActivate(repoRoot, policy, meta, replaces);
}

// Read-prev-then-write-new must be atomic, or two calls racing (e.g. a
// daemon handling overlapping requests, each producing a refusal/failure
// record) can both read the same tail record before either has written,
// and both then write with the same prev_hash — forking the chain. Unlike
// core/ledger.ts, a timeout is thrown: a Kintsugi record often gates governance
// behavior, so it must never be dropped with only a warning.
function withRecordsLock<T>(base: string, fn: () => T): T {
    try {
        fs.mkdirSync(base, { recursive: true });
        return withFileLock(path.join(base, ".ledger.lock"), fn, {
            timeoutMessage: "kintsugi_ledger_lock_timeout: could not acquire ledger lock",
        });
    } catch (e) {
        throw asRefusal(e); // the audit record was not saved
    }
}

// The lock above serializes writes correctly (verified directly: traced
// execution shows one call fully completing — read, write, release — before
// the next one's read even starts). That alone did NOT fully fix the fork,
// because "find the last record" was itself unreliable: it picked the
// lexicographically-greatest filename, and filenames embed a millisecond
// timestamp plus a random UUID. Two records written in the same millisecond
// (routine under a fast, fully-serialized burst of writes, not just a race)
// tie-break on that random UUID — not write order — so a correct, one-at-a-
// time sequence of writes could still read back the WRONG record as "last."
// A chain tip, updated atomically inside the same lock that does the write,
// replaces that unreliable derivation with an explicit, correctly-ordered
// pointer. Falls back to the old directory-scan only when no tip file exists
// yet, so an existing repo's history is still read on first use after
// upgrading.
function chainTipPath(base: string): string {
    // One directory level above the records dir, not inside it — readFailures
    // and getLastLedgerRecord(Sync) both filter that directory's contents by
    // f.endsWith(".json") to find real records, and this file's own name
    // would otherwise match that filter and get misread as one.
    return path.join(path.dirname(base), "chain-tip.json");
}

type ChainTip = { state: "ok"; hash: string; pending?: string } | { state: "missing" | "damaged" };

function readChainTip(base: string): ChainTip {
    let raw: string;
    try {
        raw = fs.readFileSync(chainTipPath(base), "utf8");
    } catch (e) {
        return { state: (e as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "damaged" };
    }
    try {
        const { lastRecordHash, pending } = JSON.parse(raw) as { lastRecordHash?: unknown; pending?: unknown };
        if (typeof lastRecordHash === "string") return { state: "ok", hash: lastRecordHash, ...(typeof pending === "string" ? { pending } : {}) };
    } catch {
        // damaged
    }
    return { state: "damaged" };
}

// Complete before it counts: a crash mid-write must never leave a half-written
// file behind to be read next time.
function writeWhole(filePath: string, body: string): void {
    const tmpPath = `${filePath}.tmp_${randomUUID()}`;
    try {
        fs.writeFileSync(tmpPath, body, "utf8");
        fs.renameSync(tmpPath, filePath);
    } catch (e) {
        fs.rmSync(tmpPath, { force: true });
        throw e;
    }
}

// commit: what the record is about, done once it is saved. If that fails, the
// record goes again.
export function appendRecord(repoRoot: string, record: KintsugiLedgerRecord, commit?: () => void): KintsugiLedgerRecord {
    const base = path.join(repoRoot, LEDGER_RECORDS_DIR);

    return withRecordsLock(base, () => {
        const tip = readChainTip(base);
        if (tip.state === "ok") {
            // A crash after the record but before the tip moved: the record counts.
            const landed = tip.pending !== undefined && readRecords(repoRoot).records.some((r) => r.record_hash === tip.pending);
            return writeRecord(base, record, landed ? tip.pending : tip.hash, commit);
        }
        const last = getLastLedgerRecordSync(base)?.record_hash;
        const lost = last !== undefined || tip.state === "damaged" || fs.existsSync(recordsStartedPath(repoRoot));
        return writeRecord(base, lost ? { ...record, chain_tip_was_missing: true } : record, last, commit);
    });
}

// Call with the records lock held.
function writeRecord(base: string, record: KintsugiLedgerRecord, prevHash: string | undefined, commit?: () => void): KintsugiLedgerRecord {
    const withChain = { ...normalizeLedgerRecord(record), prev_hash: prevHash, record_hash: undefined } as KintsugiLedgerRecord;
    const recordHash = sha256Hex(stableStringify(withChain));
    withChain.record_hash = recordHash;

    const fileName = `${fileTimestamp(withChain.timestamp)}_${ledgerRecordId(withChain)}.json`;
    const filePath = path.join(base, fileName);
    if (fs.existsSync(filePath)) throw new Error(`Ledger collision: ${fileName}`);

    const tipPath = chainTipPath(base);
    const tip = readChainTip(base);
    let tipBefore: string | undefined;
    let tipUnreadable = false;
    try {
        tipBefore = fs.readFileSync(tipPath, "utf8");
    } catch (e) {
        tipUnreadable = (e as NodeJS.ErrnoException).code !== "ENOENT"; // it can still be replaced
    }
    // Not over a missing or damaged tip: that is the only sign of a loss until this
    // record, which says so, is saved.
    if (prevHash && tip.state === "ok") writeWhole(tipPath, JSON.stringify({ lastRecordHash: prevHash, pending: recordHash }) + "\n");
    writeWhole(filePath, stableStringify(withChain) + "\n");
    try {
        writeWhole(tipPath, JSON.stringify({ lastRecordHash: recordHash }) + "\n");
        commit?.();
    } catch (e) {
        // The caller is told it failed, so it must not count.
        fs.rmSync(filePath, { force: true });
        if (tipBefore !== undefined) writeWhole(tipPath, tipBefore);
        else if (!tipUnreadable) fs.rmSync(tipPath, { force: true });
        throw e;
    }
    const started = path.join(base, "..", "..", "records-started");
    try {
        if (!fs.existsSync(started)) fs.writeFileSync(started, `${withChain.timestamp}\n`);
    } catch {
        // The record is saved; the next one tries again.
    }
    return withChain;
}

async function recordLedger(repoRoot: string, record: KintsugiLedgerRecord): Promise<KintsugiLedgerRecord> {
    return appendRecord(repoRoot, record);
}

// Synchronous twin of getLastLedgerRecord, used only inside the lock above —
// the lock's critical section must not contain an await (this file's other
// "async" fs helpers are synchronous fs calls underneath, but awaiting them
// still yields a microtask turn, which is exactly the window that produced
// the fork this lock exists to close).
function getLastLedgerRecordSync(recordsDir: string): KintsugiLedgerRecord | undefined {
    let files: string[];
    try {
        files = fs.readdirSync(recordsDir);
    } catch {
        return undefined;
    }

    let lastFile: string | undefined;
    for (const f of files) {
        if (f.endsWith(".json")) {
            if (!lastFile || f > lastFile) {
                lastFile = f;
            }
        }
    }

    if (!lastFile) return undefined;
    try {
        const raw = fs.readFileSync(path.join(recordsDir, lastFile), { encoding: "utf8" });
        return JSON.parse(raw) as KintsugiLedgerRecord;
    } catch {
        return undefined;
    }
}

function sha256Hex(input: string): string {
    return createHash("sha256").update(input, "utf8").digest("hex");
}

function stableStringify(input: unknown): string {
    return JSON.stringify(sortKeysDeep(input));
}

function sortKeysDeep(input: unknown): unknown {
    if (Array.isArray(input)) return input.map(sortKeysDeep);
    if (input && typeof input === "object") {
        const obj = input as Record<string, unknown>;
        const out: Record<string, unknown> = {};
        // Optimize: get keys once and cache the sorted result
        const keys = Object.keys(obj);
        if (keys.length === 0) return out;
        keys.sort();
        for (const key of keys) {
            const value = obj[key];
            if (value === undefined) continue;
            out[key] = sortKeysDeep(value);
        }
        return out;
    }
    return input;
}

function fileTimestamp(iso: string): string {
    return iso.replace(/:/g, "").replace(/-/g, "").replace(".", "_");
}

function normalizeLedgerRecord(record: KintsugiLedgerRecord): KintsugiLedgerRecord {
    const normalizedError = (record as any).normalized_error_code?.trim() || undefined;

    if ((record as any).record_kind === "MRR") {
        const rr = record as KintsugiRefusalRecord;
        return {
            ...rr,
            reasons_version: (rr as any).reasons_version ?? 0,
            normalized_error_code: normalizedError ?? `REFUSAL_${rr.refusal_reason}`,
            signature:
                rr.signature?.trim() ||
                `refusal::${rr.system}::${rr.requested_action}::${rr.refusal_reason}`,
        };
    }

    const mfr = record as KintsugiRecord;
    const signature = mfr.signature?.trim() || makeSignature(mfr, normalizedError);
    return {
        ...mfr,
        record_kind: mfr.record_kind ?? "MFR",
        normalized_error_code: normalizedError,
        signature,
    };
}

function makeSignature(record: MandatoryFailureRecord, normalizedErrorCode?: string): string {
    return `${record.failure_type}::${record.system}::${record.trigger}::${normalizedErrorCode ?? "NONE"}`;
}

function ledgerRecordId(record: KintsugiLedgerRecord): string {
    if ((record as any).record_kind === "MRR") return String((record as any).refusal_id);
    return String((record as any).failure_id);
}

function diffPolicy(before: KintsugiPolicy, after: KintsugiPolicy): Record<string, { from: unknown; to: unknown }> {
    const out: Record<string, { from: unknown; to: unknown }> = {};
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    for (const key of Array.from(keys).sort()) {
        const from = (before as any)[key];
        const to = (after as any)[key];
        if (stableStringify(from) !== stableStringify(to)) {
            out[key] = { from, to };
        }
    }
    return out;
}

async function ensurePolicyInitialized(repoRoot: string): Promise<void> {
    try {
        initializePolicyIfNew(repoRoot);
    } catch {
        // The policy then reads as missing; the caller's own record still counts.
    }
}

// Writes the default policy on a fresh install only. One that was deleted is
// never replaced here: that would undo FAILED_CLOSED.
export function initializePolicyIfNew(repoRoot: string): void {
    if (fs.existsSync(path.join(repoRoot, ACTIVE_POLICY_FILE)) || policyMustExist(repoRoot)) return;
    writePolicySnapshotAndActivate(repoRoot, { ...DEFAULT_POLICY }, {
        suggestionId: "policy-init",
        reason: "Initialize default Kintsugi policy",
        approvedBy: "policy:kintsugi",
        riskLevel: "CONTROLLED",
        blastRadius: ["kintsugi-policy"],
    }, DEFAULT_POLICY);
}

// The newest file name marks the active policy, so names must keep rising even
// within one millisecond or after the clock is set back.
function nextSnapshotTime(repoRoot: string): Date {
    const files = policyHistoryFiles(repoRoot);
    const m = SNAPSHOT_NAME.exec(files[files.length - 1] ?? "");
    const last = m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], +m[7]) : 0;
    return new Date(Math.max(Date.now(), last + 1));
}

// One policy change at a time: a second process in between would leave the active
// file and the newest snapshot disagreeing.
function withPolicyLock<T>(repoRoot: string, fn: () => T): T {
    const lockPath = path.join(repoRoot, POLICY_DIR, ".policy.lock");
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    return withFileLock(lockPath, fn, {
        timeoutMessage: `kintsugi_policy_lock_timeout: another process is changing the policy. If none is running, delete ${lockPath}*`,
    });
}

// replaces: the policy the caller started from. If another process changed it in
// the meantime, writing would silently undo that change (FAILED_CLOSED included).
function writePolicySnapshotAndActivate(
    repoRoot: string,
    policy: KintsugiPolicy,
    meta: Parameters<typeof writePolicyFiles>[2],
    replaces: KintsugiPolicy,
    record?: (activate: () => void) => void
): ReturnType<typeof writePolicyFiles> {
    return withPolicyLock(repoRoot, () => {
        if (policyHash(getKintsugiPolicy(repoRoot)) !== policyHash(replaces)) {
            throw new Error("kintsugi_policy_changed: another process changed the policy meanwhile; nothing was changed here, try again");
        }
        return writePolicyFiles(repoRoot, policy, meta, record);
    });
}

function writePolicyFiles(
    repoRoot: string,
    policy: KintsugiPolicy,
    meta: {
        suggestionId: string;
        reason: string;
        approvedBy: string;
        riskLevel: "CONTROLLED" | "ELEVATED" | "CRITICAL";
        blastRadius: string[];
    },
    // Saves the record of this change, then calls activate.
    record: (activate: () => void) => void = (activate) => activate()
): { snapshotPath: string; hash: string } {
    const base = path.join(repoRoot, POLICY_DIR);
    const historyDir = path.join(repoRoot, POLICY_HISTORY_DIR);
    fs.mkdirSync(historyDir, { recursive: true });

    const hash = policyHash(policy);
    const stamp = fileTimestamp(nextSnapshotTime(repoRoot).toISOString());
    const snapName = `${stamp}_${randomUUID()}.policy.json`;
    const snapshotPath = path.join(historyDir, snapName);

    const snapshotPayload = {
        policy,
        policy_hash: hash,
        created_at: new Date().toISOString(),
        created_by: meta.approvedBy,
        reason: meta.reason,
        suggestion_id: meta.suggestionId,
        risk_level: meta.riskLevel,
        blast_radius: meta.blastRadius,
    };

    // Both files are complete before either counts, and the history snapshot goes
    // again if the active file can't be replaced: the two must always agree.
    // A crash in between reads as closed, and governanceUnlock repairs it.
    const activePath = path.join(repoRoot, ACTIVE_POLICY_FILE);
    const snapshotTmp = `${snapshotPath}.tmp`;
    const activeTmp = path.join(base, `active.policy.json.tmp_${randomUUID()}`);
    try {
        fs.writeFileSync(snapshotTmp, stableStringify(snapshotPayload) + "\n", { encoding: "utf8", flag: "wx" });
        fs.writeFileSync(activeTmp, stableStringify(policy) + "\n", { encoding: "utf8" });
        fs.renameSync(snapshotTmp, snapshotPath);
        record(() => fs.renameSync(activeTmp, activePath));
    } catch (e) {
        for (const f of [snapshotTmp, activeTmp, snapshotPath]) fs.rmSync(f, { force: true });
        throw e;
    }

    return { snapshotPath, hash };
}

// Previously walked `records` in whatever order readFailures's directory
// listing produced (sorted by filename), and expected each record's
// prev_hash to sequentially match the previous record IN THAT ORDER. That
// assumes file-listing order equals true write order, which fails the same
// way the write-side bug did: filenames embed a millisecond timestamp plus a
// random UUID tie-breaker, so records written in the same millisecond can
// sort in an order that doesn't match their actual prev_hash chain — a
// perfectly healthy, unbroken chain then got flagged as broken. Verified
// directly: 40 concurrent recordRefusal calls produced a genuinely correct
// single chain (1 genesis, 39 unique prev_hash values, one per record) that
// this function still reported as failed, with prev_hash "mismatches" that
// weren't real. Fixed by validating true chain shape (via the prev_hash/
// record_hash links themselves) rather than trusting listing order.
function validateLedgerChain(records: KintsugiLedgerRecord[]): { warnings: string[]; notes: string[] } {
    // Since an accepted loss, the chain starts at that record. What came before is
    // checked on its own, so its problems read the same as when they were accepted.
    const restart = newestAcceptedLoss(records);
    if (!restart) return validateSegment(records);
    const live = new Set(segmentFrom(records, restart));
    const earlier = validateLedgerChain(records.filter((r) => !live.has(r)));
    const now = validateSegment([...live]);
    return { warnings: [...earlier.warnings, ...now.warnings], notes: [...earlier.notes, ...now.notes] };
}

// Every record that follows from start through prev_hash, start included.
function segmentFrom(records: KintsugiLedgerRecord[], start: KintsugiLedgerRecord): KintsugiLedgerRecord[] {
    const children = new Map<string, KintsugiLedgerRecord[]>();
    for (const r of records) if (r.prev_hash) children.set(r.prev_hash, [...(children.get(r.prev_hash) ?? []), r]);
    const out = new Set([start]);
    for (const r of out) for (const child of children.get(String(r.record_hash)) ?? []) out.add(child);
    return [...out];
}

function validateSegment(records: KintsugiLedgerRecord[]): { warnings: string[]; notes: string[] } {
    const warnings: string[] = [];
    const notes: string[] = [];
    if (!records.length) return { warnings, notes };

    const byHash = new Map<string, KintsugiLedgerRecord>();
    for (const rec of records) {
        if (!recordIntact(rec)) {
            warnings.push(`Ledger hash mismatch for ${ledgerRecordId(rec)}`);
        }
        const t = Date.parse((rec as any).timestamp);
        if (!Number.isFinite(t)) warnings.push(`Invalid timestamp for ${ledgerRecordId(rec)}`);
        byHash.set(String((rec as any).record_hash ?? ""), rec);
    }

    const genesisRecords = records.filter((r) => !(r as any).prev_hash);
    if (genesisRecords.length === 0) {
        warnings.push("No genesis record found — every record declares a prev_hash");
    } else if (genesisRecords.length > 1) {
        warnings.push(
            `Ledger forked at its root: ${genesisRecords.length} records all have no prev_hash (${genesisRecords.map(ledgerRecordId).join(", ")})`
        );
    }

    const childrenByPrevHash = new Map<string, KintsugiLedgerRecord[]>();
    for (const rec of records) {
        const p = (rec as any).prev_hash as string | undefined;
        if (!p) continue;
        const list = childrenByPrevHash.get(p) ?? [];
        list.push(rec);
        childrenByPrevHash.set(p, list);
        if (!byHash.has(p)) {
            warnings.push(`Dangling prev_hash reference from ${ledgerRecordId(rec)}: no record with hash ${p.slice(0, 8)}`);
        }
    }
    for (const [prevHash, children] of childrenByPrevHash) {
        if (children.length > 1) {
            warnings.push(
                `Ledger fork detected: ${children.length} records all declare prev_hash ${prevHash.slice(0, 8)} (${children.map(ledgerRecordId).join(", ")})`
            );
        }
    }

    // Walk the true chain from genesis to check timestamp ordering along
    // actual linkage, not file-listing order. Only meaningful when there's
    // exactly one genesis — a forked root is already reported above.
    if (genesisRecords.length === 1) {
        let current: KintsugiLedgerRecord | undefined = genesisRecords[0];
        let prevTime: number | undefined = undefined;
        let reached = 0;
        while (current) {
            reached++;
            const t = Date.parse((current as any).timestamp);
            if (prevTime !== undefined && Number.isFinite(t) && t < prevTime) {
                // The hash links prove the order; the clock was set back, or two
                // processes wrote at once. Said, but not a broken chain.
                notes.push(`Timestamp out of order at ${ledgerRecordId(current)}`);
            }
            if (Number.isFinite(t)) prevTime = t;
            const children = childrenByPrevHash.get(String((current as any).record_hash ?? ""));
            current = children?.[0]; // any additional branch was already reported as a fork above
        }
        if (reached < records.length) {
            warnings.push(`${records.length - reached} record(s) not reachable from genesis via prev_hash linkage`);
        }
    }

    return { warnings, notes };
}

function validatePolicySnapshots(repoRoot: string, records: KintsugiLedgerRecord[]): string[] {
    const warnings: string[] = [];

    const historyDir = path.join(repoRoot, POLICY_HISTORY_DIR);
    const snapshotHashes = new Map<string, string>();
    const recorded = new Set(records.filter(isPolicyChange).map((r) => r.policy_after_hash));
    // Older policies can lack a setting that was added later: that is no change.
    const full = (policy: KintsugiPolicy) => policyHash({ ...DEFAULT_POLICY, ...policy });
    let previous = full(DEFAULT_POLICY);

    // Optimize: avoid existsSync, just try to read and catch error
    try {
        const files = fs.readdirSync(historyDir);
        const policyFiles = files.filter((f) => f.endsWith(".policy.json")).sort();
        
        for (const file of policyFiles) {
            const snapshotFile = path.join(historyDir, file);
            try {
                const payload = JSON.parse(fs.readFileSync(snapshotFile, { encoding: "utf8" })) as any;
                const computed = policyHash(payload.policy as KintsugiPolicy);
                const declared = String(payload.policy_hash ?? "");
                if (declared && declared !== computed) {
                    warnings.push(`Policy snapshot hash mismatch: ${file}`);
                }
                if (declared) snapshotHashes.set(declared, file);

                // Only an approved change makes the policy differ from the one before.
                const now = full(payload.policy);
                if (now !== previous && !recorded.has(computed) && !recorded.has(now)) {
                    warnings.push(`Policy change without a record: ${file}`);
                }
                previous = now;
            } catch {
                warnings.push(`Failed to parse policy snapshot: ${file}`);
            }
        }
    } catch {
        // Directory doesn't exist, skip
    }

    const policyRecords = records.filter(isPolicyChange);

    for (const rec of policyRecords) {
        // Older rollbacks to the same policy recorded a change of nothing.
        const unchanged = rec.policy_before_hash === rec.policy_after_hash;
        if (!unchanged && (!rec.change_set || Object.keys(rec.change_set).length === 0)) {
            warnings.push(`Policy change record missing change_set: ${rec.failure_id}`);
        }
        if (!rec.approved_by || !rec.approval_timestamp) {
            warnings.push(`Policy change record missing approval identity/timestamp: ${rec.failure_id}`);
        }
        if (rec.policy_after_hash && !snapshotHashes.has(rec.policy_after_hash)) {
            warnings.push(`Missing policy snapshot for policy_after_hash: ${rec.failure_id}`);
        }
    }

    return warnings;
}

function isPolicyChange(r: KintsugiLedgerRecord): r is KintsugiRecord {
    const rec = r as any;
    return rec.record_kind !== "MRR" && rec.system === "kintsugi:policy" && !!rec.policy_before_hash && !!rec.policy_after_hash;
}

// The newest approved policy change, following the record chain and not the file
// names, which can tie within a millisecond.
function lastPolicyChange(records: KintsugiLedgerRecord[]): KintsugiRecord | undefined {
    const restart = newestAcceptedLoss(records);
    const live = restart ? segmentFrom(records, restart) : records;
    const next = new Map(live.map((r) => [r.prev_hash ?? "", r]));
    let last: KintsugiRecord | undefined;
    let current = next.get("");
    for (let i = 0; current && i < live.length; i++) {
        if (isPolicyChange(current)) last = current;
        current = next.get(current.record_hash ?? "-");
    }
    if (last || !restart) return last;
    const inLive = new Set(live);
    return lastPolicyChange(records.filter((r) => !inLive.has(r)));
}

function findActivePolicyProblem(repoRoot: string, records: KintsugiLedgerRecord[]): string | undefined {
    const reading = readKintsugiPolicy(repoRoot);
    if (reading.problem) return reading.problem.detail;
    // Accepting a loss and resetting the policy are two writes. Until the second one
    // is on record too, a looser policy must not stay in force.
    const restart = newestAcceptedLoss(records);
    const resetTo = (hash?: string) => policyHistoryFiles(repoRoot).some((f) => {
        const policy = readPolicySnapshot(repoRoot, f);
        return policy?.riskTolerance === "WITHIN_TOLERANCE" && policyHash(policy) === hash;
    });
    if (restart && !segmentFrom(records, restart).some((r) => isPolicyChange(r) && resetTo(r.policy_after_hash))) {
        return "Lost Kintsugi records were accepted, but the policy was not put back to WITHIN_TOLERANCE yet";
    }
    const approved = lastPolicyChange(records)?.policy_after_hash;
    if (!approved || reading.activeHash === approved || policyHash(reading.policy) === approved) return undefined;
    return "The active Kintsugi policy does not match the last approved policy change";
}

// What governanceUnlock puts back when the active policy can't be trusted: the
// last approved change if there is one, else the newest intact snapshot.
export async function lastRecordedPolicy(repoRoot: string): Promise<KintsugiPolicy> {
    const approved = lastPolicyChange(await readFailures(repoRoot))?.policy_after_hash;
    const files = policyHistoryFiles(repoRoot).reverse();
    for (const file of approved ? files : []) {
        const policy = readPolicySnapshot(repoRoot, file);
        if (policy && policyHash(policy) === approved) return { ...DEFAULT_POLICY, ...policy };
    }
    return { ...DEFAULT_POLICY, ...readPolicyHistory(repoRoot).lastGood };
}
