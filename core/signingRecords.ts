import * as fs from "fs";
import * as path from "path";
import { sha256Hex, stableStringify } from "./crypto";
import { appendRecord, makeMfr, makeSnapshotHash, newestRecordHash, recordsWithCode, severityForRisk } from "./kintsugi/memory";
import { verifyLedgerIntegrity } from "./integrity";
import { newestLedgerHash } from "./ledger";
import { sealInForce } from "./provenance";
import { keyFingerprint, localMidnight, SSH_KEYGEN, verifySignature, type TrustedKey } from "./signingKey";

// Which approver keys this install has accepted: .auernyx/provenance/signing/000001.json,
// 000002.json, ... never rewritten, each chained to the one before it. Every record has a
// twin in the Kintsugi ledger and one in the audit ledger, so a deleted record is noticed.

const KINTSUGI_CODE = "SIGNING_KEY_CHANGE";
const LEDGER_EVENT = "signing.key.accepted";
export const SIGNED_EVENT = "approval.signed";
// From this day the approver is reminded to change the key. Before it a "scheduled"
// change is flagged: it is a thief's easiest excuse.
export const SCHEDULED_FROM_DAY = 25;
// From this day every writing command is refused until another key is accepted.
export const LOCKED_FROM_DAY = 30;

export const KEY_CHANGE_REASONS = ["scheduled", "lost-key", "breach", "other"] as const;
export type KeyChangeReason = (typeof KEY_CHANGE_REASONS)[number];

// The extra field in the text signed for a key change. The side that checks makes it.
export interface KeyChange {
    key: string; // fingerprint
    validAfter: string;
    previousRecord: string | null;
    seal: string | null; // record hash of the seal in force; null when the seal is damaged
    lastKintsugiRecord: string | null;
    lastLedgerEntry: string | null;
}

export interface SignedApproval {
    key: TrustedKey;
    text: string;
    signature: string;
    keyChange?: KeyChange;
}

export interface OldKeyApprovals {
    complete: boolean; // false: the audit ledger is damaged or was started again
    approvals: Array<{ at: string; command: unknown; plan: unknown; reason: unknown }>;
}

export interface KeyRecord {
    version: 1;
    seq: number;
    created_at: string;
    key: string;
    key_change: KeyChange;
    why: KeyChangeReason | "start";
    reason: string;
    approved_by: string;
    signed_text: string;
    signature: string;
    flagged: string[];
    old_key_approvals?: OldKeyApprovals;
    // Set when records were lost or damaged: the chain starts again here.
    // earlier_records: the hashes of all that were known, so they aren't missed again.
    restart?: { problem: string; earlier_records: string[] };
    record_hash: string;
}

type Known = { seq: number; hash: string; key: string; validAfter: string };

export interface KeyRecords {
    newest?: Known; // the key accepted last, also when its record itself is gone
    known: Known[]; // everything any source names
    accepted: Known[]; // the part that enough sources agree on
    problem?: string; // records are lost, damaged or don't check out
}

const recordsDir = (repoRoot: string) => path.join(repoRoot, ".auernyx", "provenance", "signing");
const recordFile = (repoRoot: string, seq: number) => path.join(recordsDir(repoRoot), `${String(seq).padStart(6, "0")}.json`);

const hashOf = (record: KeyRecord | Omit<KeyRecord, "record_hash">) => sha256Hex(stableStringify({ ...record, record_hash: undefined }));

function readFiles(repoRoot: string): Array<{ seq: number; record?: KeyRecord }> {
    let names: string[];
    try {
        names = fs.readdirSync(recordsDir(repoRoot));
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw e;
    }
    return names.filter((n) => /^\d{6}\.json$/.test(n)).sort().map((name) => {
        const seq = Number(name.slice(0, 6));
        try {
            const record = JSON.parse(fs.readFileSync(path.join(recordsDir(repoRoot), name), "utf8")) as KeyRecord;
            const intact = record.version === 1 && record.seq === seq && record.record_hash === hashOf(record)
                && keyFingerprint(record.key) === record.key_change.key;
            return intact ? { seq, record } : { seq };
        } catch {
            return { seq };
        }
    });
}

function isKnown(k: { [field in keyof Known]?: unknown } | undefined): k is Known {
    return typeof k?.seq === "number" && typeof k.hash === "string" && typeof k.key === "string" && typeof k.validAfter === "string";
}

// What the two ledgers say was accepted.
function readTwins(repoRoot: string): [kintsugi: Known[], audit: Known[]] {
    const kintsugi = recordsWithCode(repoRoot, KINTSUGI_CODE).map(({ change_set: c }) =>
        ({ seq: c?.recordNumber?.to, hash: c?.record?.to, key: c?.key?.to, validAfter: c?.validAfter?.to }));
    const audit = ledgerEntries(repoRoot, LEDGER_EVENT).map((e) => e.data as Partial<Known> | undefined);
    return [kintsugi.filter(isKnown), audit.filter(isKnown)];
}

function ledgerEntries(repoRoot: string, event: string): Array<{ ts: string; data?: unknown }> {
    let raw: string;
    try {
        raw = fs.readFileSync(path.join(repoRoot, "logs", "ledger.ndjson"), "utf8");
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw e;
    }
    return raw.split("\n").filter((l) => l.includes(event)).flatMap((line) => {
        try {
            const entry = JSON.parse(line);
            return entry?.event === event ? [entry] : [];
        } catch {
            return []; // the ledger's own check reports it
        }
    });
}

export function readKeyRecords(repoRoot: string, forHealth = false): KeyRecords {
    const files = readFiles(repoRoot);
    const twins = readTwins(repoRoot);
    const recorded = files.flatMap(({ seq, record: r }) => (r ? [{ seq, hash: r.record_hash, key: r.key_change.key, validAfter: r.key_change.validAfter }] : []));
    // One planted record or ledger line must not revoke the approver's good key. So two
    // sources have to agree, unless the others are gone altogether.
    const sources = [recorded, ...twins].filter((s) => s.length)
        .map((s) => new Map(s.map((k) => [JSON.stringify([k.seq, k.hash, k.key, k.validAfter]), k])));
    const all = new Map(sources.flatMap((s) => [...s]));
    const inOrder = (entries: Array<[string, Known]>) => entries.map(([, k]) => k).sort((a, b) => a.seq - b.seq);
    const accepted = inOrder([...all].filter(([id]) => sources.filter((s) => s.has(id)).length >= Math.min(2, sources.length)));
    return { known: inOrder([...all]), accepted, newest: accepted[accepted.length - 1], problem: findProblem(files, twins.flat(), forHealth) };
}

// /health comes through here on every request and needs no login, so the last good answer is
// remembered instead of starting ssh-keygen each time. The same key, text and signature always
// give the same answer: no date is part of this check. It is remembered only in memory, and only
// while ssh-keygen is the same file: once it is gone or replaced, it is asked again.
// Any other answer counts for /health only, and for a minute: a command always asks again, so
// it sees at once that a broken ssh-keygen works again.
const BAD_ANSWER_MS = 60_000;
let last: { checked: string; verdict: ReturnType<typeof verifySignature>; at: number } | undefined;
function checkRecordSignature({ key, signed_text, signature }: KeyRecord, forHealth: boolean): ReturnType<typeof verifySignature> {
    const program = fs.statSync(SSH_KEYGEN, { throwIfNoEntry: false });
    const checked = sha256Hex(JSON.stringify([key, signed_text, signature, program && [program.ino, program.size, program.mode, program.mtimeMs, program.ctimeMs]]));
    if (last?.checked === checked && (last.verdict === "good" || (forHealth && performance.now() - last.at < BAD_ANSWER_MS))) return last.verdict;
    const verdict = verifySignature(key, signed_text, signature);
    last = { checked, verdict, at: performance.now() }; // not the PC's clock: that can be set back
    return verdict;
}

function findProblem(files: ReturnType<typeof readFiles>, twins: Known[], forHealth: boolean): string | undefined {
    if (!files.length) return twins.length ? "the key records are missing" : undefined;
    // What came before a restart is history, and accepted as lost.
    const start = Math.max(0, files.map((f) => Boolean(f.record?.restart)).lastIndexOf(true));
    const live = files.slice(start);
    const restart = live[0].record?.restart;

    let previous: KeyRecord | undefined;
    for (const { seq, record } of live) {
        if (!record) return `key record ${seq} is damaged or was edited`;
        const follows = previous
            ? seq === previous.seq + 1 && record.key_change.previousRecord === previous.record_hash
            : restart || (seq === 1 && record.key_change.previousRecord === null);
        if (!follows) return `the key record before number ${seq} is missing or was replaced`;
        previous = record;
    }

    const accounted = new Set([...live.map((f) => f.record!.record_hash), ...(restart?.earlier_records ?? [])]);
    const gone = twins.find((t) => !accounted.has(t.hash));
    if (gone) return `key record ${gone.seq} is missing or was replaced`;
    const twinHashes = new Set(twins.map((t) => t.hash));
    const alone = live.find((f) => !twinHashes.has(f.record!.record_hash));
    if (alone) return `neither ledger knows key record ${alone.seq}`;

    const newest = previous!;
    if (!newest.signed_text.includes(`\n${keyChangeLine(newest.key_change)}\n`)) return `key record ${newest.seq} does not match the text that was signed`;
    const verdict = checkRecordSignature(newest, forHealth);
    if (verdict === "unchecked") return `the signature on key record ${newest.seq} could not be checked`;
    return verdict === "wrong" ? `the signature on key record ${newest.seq} is wrong` : undefined;
}

export const keyChangeLine = (change: KeyChange) => `keyChange: ${JSON.stringify(change)}`;

export function makeKeyChange(repoRoot: string, key: TrustedKey): KeyChange {
    return {
        key: key.fingerprint,
        validAfter: key.validAfter,
        previousRecord: readKeyRecords(repoRoot).newest?.hash ?? null,
        seal: sealInForce(repoRoot),
        lastKintsugiRecord: newestRecordHash(repoRoot) ?? null,
        lastLedgerEntry: newestLedgerHash(repoRoot) ?? null,
    };
}

export interface KeyLimit {
    locked: boolean; // false: a reminder
    message: string;
}

const NEXT_KEY = "Make a new key, put it with its date in the key file, then run: auernyx signing accept-key --why scheduled --apply";

// What the start day of a key means today. undefined: nothing to do yet.
export function keyLimit(startDay: string, now: number): KeyLimit | undefined {
    const lockAt = localMidnight(startDay, LOCKED_FROM_DAY)!; // the date was checked with the key file
    if (now < localMidnight(startDay, SCHEDULED_FROM_DAY)!) return undefined;
    const at = new Date(lockAt);
    const lockedFrom = [at.getFullYear(), at.getMonth() + 1, at.getDate()].map((n) => String(n).padStart(2, "0")).join("-");
    return now < lockAt
        ? { locked: false, message: `The key for signed approvals must be changed before ${lockedFrom}. From that day on, commands that change something are refused. ${NEXT_KEY}` }
        : { locked: true, message: `signing_key_expired: the key for signed approvals is more than ${LOCKED_FROM_DAY - 1} days old, so since ${lockedFrom} commands that change something are refused. ${NEXT_KEY}` };
}

// Is the PC's clock behind what the audit ledger already has? Only entries after the key
// accepted last count, so accepting a new key is the way out after a clock that ran ahead.
const CLOCK_SLACK_MS = 5 * 60_000;
export function clockProblem(repoRoot: string, now: number): string | undefined {
    const file = path.join(repoRoot, "logs", "ledger.ndjson");
    const lines = fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n") : [];
    const entries = lines.flatMap((line) => {
        try {
            return [JSON.parse(line) as { ts?: unknown; event?: unknown }];
        } catch {
            return []; // the ledger's own check reports it
        }
    });
    // By its event: the same words in a typed command or a reason must not count.
    const start = entries.map((e) => e?.event === LEDGER_EVENT).lastIndexOf(true) + 1;
    for (const { ts } of entries.slice(start).filter(Boolean)) {
        if (Date.parse(String(ts)) > now + CLOCK_SLACK_MS) {
            return `this PC's clock says ${new Date(now).toISOString()}, but the audit ledger already has an entry from ${ts}. Set the clock right. If the clock was ahead before and is right now, accept a new key`;
        }
    }
    return undefined;
}

export type KeyAcceptPlan =
    | { state: "nothing" }
    | { state: "refused"; error: "KEY_REVOKED" | "KEY_DATE_CHANGED"; detail: string }
    | { state: "ready"; first: boolean; records: KeyRecords; oldKey?: Known; oldKeyApprovals?: OldKeyApprovals; flagged: string[] };

// May this key be accepted, and what would it be flagged for?
export function planKeyAccept(repoRoot: string, key: TrustedKey, why: KeyChangeReason | undefined, now: number): KeyAcceptPlan {
    const records = readKeyRecords(repoRoot);
    const { newest, accepted, problem } = records;
    const same = newest?.key === key.fingerprint;
    if (same && newest.validAfter !== key.validAfter) {
        return { state: "refused", error: "KEY_DATE_CHANGED", detail: `This key was accepted with the date ${newest.validAfter}, not ${key.validAfter}. A new date needs a new key` };
    }
    if (!same && accepted.some((k) => k.key === key.fingerprint)) {
        return { state: "refused", error: "KEY_REVOKED", detail: "This key was replaced earlier and is never accepted again. Make a new key" };
    }
    if (same && !problem) return { state: "nothing" };

    const oldKey = same ? undefined : newest;
    const flagged = [
        ...(why === "other" ? ["the reason is \"other\""] : []),
        ...(why === "scheduled" && oldKey && now < (localMidnight(oldKey.validAfter, SCHEDULED_FROM_DAY) ?? Infinity)
            ? [`"scheduled", but the old key was not ${SCHEDULED_FROM_DAY} days old yet (it started ${oldKey.validAfter})`] : []),
        ...(problem ? [`lost or damaged records: ${problem}`] : []),
    ];
    return {
        state: "ready", first: !newest && !problem, records, oldKey, flagged,
        ...(why === "breach" && oldKey ? { oldKeyApprovals: approvalsBy(repoRoot, oldKey.key) } : {}),
    };
}

function approvalsBy(repoRoot: string, key: string): OldKeyApprovals {
    const approvals = ledgerEntries(repoRoot, SIGNED_EVENT).flatMap(({ ts, data }) => {
        const d = data as { key?: unknown; command?: unknown; plan?: unknown; reason?: unknown } | undefined;
        return d?.key === key ? [{ at: ts, command: d.command, plan: d.plan, reason: d.reason }] : [];
    });
    const complete = verifyLedgerIntegrity(repoRoot, { maxEntries: Infinity }).ok && ledgerEntries(repoRoot, "ledger.restarted").length === 0;
    return { complete, approvals };
}

// The Kintsugi twin is saved first and goes again if the record can't be written, or if
// beforeSave throws.
export function appendKeyRecord(
    repoRoot: string,
    plan: Extract<KeyAcceptPlan, { state: "ready" }>,
    signed: SignedApproval & { keyChange: KeyChange },
    approval: { why: KeyRecord["why"]; reason: string; approvedBy: string },
    beforeSave?: (record: KeyRecord) => void
): KeyRecord {
    const { known, newest, problem } = plan.records;
    const base: Omit<KeyRecord, "record_hash"> = {
        version: 1,
        // Never over a file that is there, damaged ones included.
        seq: Math.max(0, ...known.map((k) => k.seq), ...readFiles(repoRoot).map((f) => f.seq)) + 1,
        created_at: new Date().toISOString(),
        key: signed.key.key,
        key_change: signed.keyChange,
        why: approval.why,
        reason: approval.reason,
        approved_by: approval.approvedBy,
        signed_text: signed.text,
        signature: signed.signature,
        flagged: plan.flagged,
        ...(plan.oldKeyApprovals ? { old_key_approvals: plan.oldKeyApprovals } : {}),
        ...(problem ? { restart: { problem, earlier_records: [...new Set(known.map((k) => k.hash))] } } : {}),
    };
    const record: KeyRecord = { ...base, record_hash: hashOf(base) };
    const risk = plan.flagged.length ? "ELEVATED" : "CONTROLLED";

    appendRecord(repoRoot, {
        ...makeMfr({
            system: "signing:key",
            failure_type: "governance",
            trigger: plan.first ? "Signed approvals start here" : `The approver's signing key was accepted: ${approval.why}`,
            inputs_snapshot: makeSnapshotHash(signed.keyChange),
            pre_state: newest?.key ?? "none",
            post_state: signed.key.fingerprint,
            recovery_action: "override",
            authorized_by: approval.approvedBy,
            notes: [approval.reason, ...plan.flagged.map((f) => `Flagged: ${f}`)].join("\n"),
        }),
        severity: severityForRisk(risk),
        normalized_error_code: KINTSUGI_CODE,
        change_set: {
            recordNumber: { from: newest?.seq ?? null, to: record.seq },
            record: { from: newest?.hash ?? null, to: record.record_hash },
            key: { from: newest?.key ?? null, to: signed.key.fingerprint },
            validAfter: { from: newest?.validAfter ?? null, to: signed.key.validAfter },
        },
        approved_by: approval.approvedBy,
        approval_timestamp: record.created_at,
        risk_level: risk,
        blast_radius: ["signed-approvals"],
    }, () => {
        beforeSave?.(record);
        fs.mkdirSync(recordsDir(repoRoot), { recursive: true });
        const file = recordFile(repoRoot, record.seq);
        const fd = fs.openSync(file, "wx");
        try {
            fs.writeFileSync(fd, JSON.stringify(record, null, 2) + "\n");
        } catch (e) {
            fs.rmSync(file, { force: true }); // half a record would read as a damaged one
            throw e;
        } finally {
            fs.closeSync(fd);
        }
    });
    return record;
}

// The second twin. False: it was not saved.
export function logKeyRecord(ctx: { sessionId: string; ledger?: { append(sessionId: string, event: string, data?: unknown): unknown } }, record: KeyRecord): boolean {
    const twin: Known = { seq: record.seq, hash: record.record_hash, key: record.key_change.key, validAfter: record.key_change.validAfter };
    const entry = ctx.ledger?.append(ctx.sessionId, LEDGER_EVENT, { ...twin, why: record.why, flagged: record.flagged }) as { persisted?: boolean } | undefined;
    return entry !== undefined && entry.persisted !== false;
}
