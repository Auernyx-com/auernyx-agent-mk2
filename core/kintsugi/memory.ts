import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { createHash, randomUUID } from "crypto";
import { REASONS_VERSION, type RefusalReasonCode } from "./reasons";
import { loadConfig } from "../config";
import { isLockHeld } from "../ledger";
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
};

export type KintsugiRefusalRecord = MandatoryRefusalRecord & {
    record_kind: "MRR";

    prev_hash?: string;
    record_hash?: string;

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

    writePolicySnapshotAndActivate(repoRoot, params.after, {
        suggestionId: params.suggestionId,
        reason: params.reason,
        approvedBy,
        riskLevel: params.riskLevel,
        blastRadius: params.blastRadius,
    }, params.inForce ?? params.before);

    await recordFailure(repoRoot, {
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
        severity: params.riskLevel === "CONTROLLED" ? "HIGH" : "MEDIUM",
        normalized_error_code: "POLICY_CHANGE",
        signature: `governance::kintsugi:policy::Human-approved policy change::POLICY_CHANGE`,
        policy_before_hash: beforeHash,
        policy_after_hash: afterHash,
        change_set: changeSet,
        approved_by: approvedBy,
        approval_timestamp: approvalTimestamp,
        risk_level: params.riskLevel,
        blast_radius: params.blastRadius,
    });
}

export type KintsugiIntegrity = {
    ok: boolean;
    warnings: string[];
    // Only the active policy file is wrong: governanceUnlock can repair that.
    activePolicyProblem?: string;
    okExceptActivePolicy: boolean;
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

    const records = await readFailures(repoRoot);
    const ledgerValidation = await validateLedgerChain(records);
    const policyValidation = await validatePolicySnapshots(repoRoot, records);
    const activePolicyProblem = findActivePolicyProblem(repoRoot, records);
    const okExceptActivePolicy = ledgerValidation.ok && policyValidation.ok;
    return {
        ok: okExceptActivePolicy && !activePolicyProblem,
        okExceptActivePolicy,
        ...(activePolicyProblem ? { activePolicyProblem } : {}),
        warnings: [...ledgerValidation.warnings, ...policyValidation.warnings, ...(activePolicyProblem ? [activePolicyProblem] : [])],
    };
}

export async function readFailures(repoRoot: string): Promise<KintsugiLedgerRecord[]> {
    const recordsDir = path.join(repoRoot, LEDGER_RECORDS_DIR);
    // Combine existsSync with readdirSync error handling to avoid double filesystem check
    let files: string[];
    try {
        files = fs.readdirSync(recordsDir);
    } catch {
        return [];
    }
    
    // Filter and sort in one pass
    const jsonFiles = files.filter((f) => f.endsWith(".json")).sort();

    const out: KintsugiLedgerRecord[] = [];
    for (const file of jsonFiles) {
        try {
            const raw = fs.readFileSync(path.join(recordsDir, file), { encoding: "utf8" });
            out.push(JSON.parse(raw) as KintsugiLedgerRecord);
        } catch {
            // Append-only: do not delete/repair here.
        }
    }
    return out;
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
// and both then write with the same prev_hash — forking the chain. Found
// this concretely, not by inspection: 5 concurrent recordRefusal calls
// produced 4 records all claiming prev_hash: undefined (i.e. all claiming
// to be the chain's genesis), not just a two-way fork. core/ledger.ts
// already solves exactly this with a lock file + bounded busy-wait; this
// mirrors that proven pattern rather than inventing a new one.
function withLedgerLock<T>(base: string, fn: () => T): T {
    const lockPath = path.join(base, ".ledger.lock");
    const deadline = Date.now() + 5000;
    while (true) {
        try {
            const fd = fs.openSync(lockPath, "wx");
            try {
                return fn();
            } finally {
                try {
                    fs.closeSync(fd);
                } catch {
                    // ignore
                }
                try {
                    fs.unlinkSync(lockPath);
                } catch {
                    // ignore
                }
            }
        } catch {
            if (Date.now() > deadline) {
                // Unlike core/ledger.ts's Ledger class (which returns a
                // computed-but-unpersisted entry for optional telemetry),
                // a Kintsugi record often gates governance behavior
                // downstream (validateLedgerChain, HIL review). Failing
                // loudly here is safer than silently writing a record that
                // might fork the chain.
                throw new Error("kintsugi_ledger_lock_timeout: could not acquire ledger lock within 5s");
            }
            const start = Date.now();
            while (Date.now() - start < 15) {
                // spin
            }
        }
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

function readChainTip(base: string): string | undefined {
    try {
        const raw = fs.readFileSync(chainTipPath(base), "utf8");
        const parsed = JSON.parse(raw) as { lastRecordHash?: string };
        return typeof parsed.lastRecordHash === "string" ? parsed.lastRecordHash : undefined;
    } catch {
        return undefined;
    }
}

function writeChainTip(base: string, lastRecordHash: string): void {
    // Atomic write-then-rename, same pattern already used for
    // active.policy.json — a crash mid-write must never leave a corrupt or
    // half-written tip file behind to be read next time. Written alongside
    // the final path (both outside records/), not inside it, for the same
    // reason as chainTipPath itself.
    const tmpPath = path.join(path.dirname(base), `chain-tip.json.tmp_${randomUUID()}`);
    fs.writeFileSync(tmpPath, JSON.stringify({ lastRecordHash }) + "\n", "utf8");
    fs.renameSync(tmpPath, chainTipPath(base));
}

async function recordLedger(repoRoot: string, record: KintsugiLedgerRecord): Promise<KintsugiLedgerRecord> {
    const base = path.join(repoRoot, LEDGER_RECORDS_DIR);
    fs.mkdirSync(base, { recursive: true });

    return withLedgerLock(base, () => {
        const prevHash = readChainTip(base) ?? ((getLastLedgerRecordSync(base) as any)?.record_hash as string | undefined);

        const normalized = normalizeLedgerRecord(record);
        const withChain: KintsugiLedgerRecord = {
            ...(normalized as any),
            prev_hash: prevHash,
        };

        const recordHash = sha256Hex(stableStringify({ ...(withChain as any), record_hash: undefined }));
        (withChain as any).record_hash = recordHash;

        const id = ledgerRecordId(withChain);
        const fileName = `${fileTimestamp(String((withChain as any).timestamp))}_${id}.json`;
        const filePath = path.join(base, fileName);

        if (fs.existsSync(filePath)) {
            throw new Error(`Ledger collision: ${fileName}`);
        }

        fs.writeFileSync(filePath, stableStringify(withChain) + "\n", { encoding: "utf8", flag: "wx" });
        writeChainTip(base, recordHash);
        return withChain;
    });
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
// file and the newest snapshot disagreeing. Held for milliseconds, so a lock
// older than 10 seconds was left by a crash and is taken over.
function withPolicyLock<T>(repoRoot: string, fn: () => T): T {
    const lockPath = path.join(repoRoot, POLICY_DIR, ".policy.lock");
    const token = randomUUID();
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    const deadline = Date.now() + 15_000;
    while (!createLock(lockPath, token)) {
        if (isStale(lockPath)) {
            // Only whoever holds the takeover file may remove a stale lock, and it
            // looks again first: the lock may be someone's fresh one by now.
            const takeover = `${lockPath}.takeover`;
            if (createLock(takeover, token)) {
                if (isStale(lockPath)) removeQuietly(lockPath);
                removeQuietly(takeover);
                continue;
            }
            if (isStale(takeover)) removeQuietly(takeover); // a crash during a takeover
        }
        if (Date.now() > deadline) {
            throw new Error(`kintsugi_policy_lock_timeout: another process is changing the policy. If none is running, delete ${lockPath}*`);
        }
        sleepSync(15);
    }
    try {
        return fn();
    } finally {
        // Never fails a change that is already in place; a leftover goes stale.
        if (readQuietly(lockPath) === token) removeQuietly(lockPath);
    }
}

// False if someone else has it. Any other error is thrown at once.
function createLock(p: string, token: string): boolean {
    try {
        fs.writeFileSync(p, token, { flag: "wx" });
        return true;
    } catch (e) {
        if (isLockHeld(e)) return false;
        throw e;
    }
}

function isStale(p: string): boolean {
    try {
        return Math.abs(Date.now() - fs.statSync(p).mtimeMs) > 10_000;
    } catch {
        return false;
    }
}

function readQuietly(p: string): string | undefined {
    try {
        return fs.readFileSync(p, "utf8");
    } catch {
        return undefined;
    }
}

function removeQuietly(p: string): void {
    try {
        fs.rmSync(p, { force: true });
    } catch {
        // ignore
    }
}

function sleepSync(ms: number): void {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// replaces: the policy the caller started from. If another process changed it in
// the meantime, writing would silently undo that change (FAILED_CLOSED included).
function writePolicySnapshotAndActivate(
    repoRoot: string,
    policy: KintsugiPolicy,
    meta: Parameters<typeof writePolicyFiles>[2],
    replaces: KintsugiPolicy
): ReturnType<typeof writePolicyFiles> {
    return withPolicyLock(repoRoot, () => {
        if (policyHash(getKintsugiPolicy(repoRoot)) !== policyHash(replaces)) {
            throw new Error("kintsugi_policy_changed: another process changed the policy meanwhile; nothing was changed here, try again");
        }
        return writePolicyFiles(repoRoot, policy, meta);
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
    }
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
    const activePath = path.join(repoRoot, ACTIVE_POLICY_FILE);
    const snapshotTmp = `${snapshotPath}.tmp`;
    const activeTmp = path.join(base, `active.policy.json.tmp_${randomUUID()}`);
    try {
        fs.writeFileSync(snapshotTmp, stableStringify(snapshotPayload) + "\n", { encoding: "utf8", flag: "wx" });
        fs.writeFileSync(activeTmp, stableStringify(policy) + "\n", { encoding: "utf8" });
        fs.renameSync(snapshotTmp, snapshotPath);
        fs.renameSync(activeTmp, activePath);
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
async function validateLedgerChain(records: KintsugiLedgerRecord[]): Promise<{ ok: boolean; warnings: string[] }> {
    const warnings: string[] = [];
    let clockNotes = 0;
    if (!records.length) return { ok: true, warnings };

    const byHash = new Map<string, KintsugiLedgerRecord>();
    for (const rec of records) {
        const computedHash = sha256Hex(stableStringify({ ...rec, record_hash: undefined }));
        if ((rec as any).record_hash !== computedHash) {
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
                clockNotes++;
                warnings.push(`Timestamp out of order at ${ledgerRecordId(current)}`);
            }
            if (Number.isFinite(t)) prevTime = t;
            const children = childrenByPrevHash.get(String((current as any).record_hash ?? ""));
            current = children?.[0]; // any additional branch was already reported as a fork above
        }
        if (reached < records.length) {
            warnings.push(`${records.length - reached} record(s) not reachable from genesis via prev_hash linkage`);
        }
    }

    return { ok: warnings.length === clockNotes, warnings };
}

async function validatePolicySnapshots(
    repoRoot: string,
    records: KintsugiLedgerRecord[]
): Promise<{ ok: boolean; warnings: string[] }> {
    const warnings: string[] = [];

    const historyDir = path.join(repoRoot, POLICY_HISTORY_DIR);
    const snapshotHashes = new Map<string, string>();
    
    // Optimize: avoid existsSync, just try to read and catch error
    try {
        const files = fs.readdirSync(historyDir);
        const policyFiles = files.filter((f) => f.endsWith(".policy.json")).sort();
        
        for (const file of policyFiles) {
            const full = path.join(historyDir, file);
            try {
                const payload = JSON.parse(fs.readFileSync(full, { encoding: "utf8" })) as any;
                const computed = policyHash(payload.policy as KintsugiPolicy);
                const declared = String(payload.policy_hash ?? "");
                if (declared && declared !== computed) {
                    warnings.push(`Policy snapshot hash mismatch: ${file}`);
                }
                if (declared) snapshotHashes.set(declared, file);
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

    return { ok: warnings.length === 0, warnings };
}

function isPolicyChange(r: KintsugiLedgerRecord): r is KintsugiRecord {
    const rec = r as any;
    return rec.record_kind !== "MRR" && rec.system === "kintsugi:policy" && !!rec.policy_before_hash && !!rec.policy_after_hash;
}

// The newest approved policy change, following the record chain and not the file
// names, which can tie within a millisecond.
function lastPolicyChange(records: KintsugiLedgerRecord[]): KintsugiRecord | undefined {
    const next = new Map(records.map((r) => [String((r as any).prev_hash ?? ""), r]));
    let last: KintsugiRecord | undefined;
    let current = next.get("");
    for (let i = 0; current && i < records.length; i++) {
        if (isPolicyChange(current)) last = current;
        current = next.get(String((current as any).record_hash ?? "-"));
    }
    return last;
}

function findActivePolicyProblem(repoRoot: string, records: KintsugiLedgerRecord[]): string | undefined {
    const reading = readKintsugiPolicy(repoRoot);
    if (reading.problem) return reading.problem.detail;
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
