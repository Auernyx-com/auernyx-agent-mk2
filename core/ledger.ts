import { asRefusal } from "./governanceRefusal";
import * as fs from "fs";
import * as path from "path";
import { sha256Hex, stableStringify } from "./crypto";
import { LockTimeoutError, withFileLock } from "./fileLock";
import { tripGovernanceLock } from "./governanceLock";
import { auditLedgerHasEntries, auditLedgerLost, hasBeenSealed } from "./sealState";

export interface LedgerEntry {
    ts: string;
    sessionId: string;
    event: string;
    data?: unknown;
    prevHash?: string;
    hash: string;
    // Present and false only when the entry could not actually be written to
    // disk (lock contention timed out, or the write itself failed). Absent — not merely true — for every
    // normal, successfully-persisted append, so existing callers that never
    // check this field see no shape change. Without this, a caller had no
    // way to tell a real append apart from one that computed a valid-looking
    // hash and then silently never touched the ledger file.
    persisted?: false;
}

const LOST = "The audit ledger (logs/ledger.ndjson) was deleted or replaced. A new one was started; its ledger.restarted entry says what was lost";

export class Ledger {
    private readonly ledgerPath: string;
    private lastHash: string | undefined;
    // Where the last entry this process knows starts in the file.
    private lastStart = 0;
    private readonly writeEnabled: () => boolean;
    private readonly lockPath: string;
    // First entry of the file this process last used, to know a file someone else started.
    private firstHash: string | undefined;
    private readonly lockWaitMs: number | undefined;

    // A function for writeEnabled is asked at every entry: writes can be turned
    // on while a daemon runs, and from then on its runs must be recorded.
    constructor(private readonly repoRoot: string, options?: { writeEnabled?: boolean | (() => boolean); lockWaitMs?: number }) {
        const writeEnabled = options?.writeEnabled ?? true;
        this.writeEnabled = typeof writeEnabled === "function" ? writeEnabled : () => writeEnabled;
        this.lockWaitMs = options?.lockWaitMs;

        const logsDir = path.join(repoRoot, "logs");
        if (this.writeEnabled() && !fs.existsSync(logsDir)) fs.mkdirSync(logsDir, { recursive: true });
        this.ledgerPath = path.join(logsDir, "ledger.ndjson");
        this.lockPath = path.join(logsDir, "ledger.ndjson.lock");

        const tail = this.readTail();
        this.lastHash = tail?.hash;
        this.lastStart = tail?.start ?? 0;
        this.firstHash = this.readFirst()?.hash;
    }

    get newestHash(): string | undefined {
        return this.lastHash;
    }

    private readTail(): { hash: string; start: number } | undefined {
        if (!fs.existsSync(this.ledgerPath)) return undefined;
        const raw = fs.readFileSync(this.ledgerPath);
        let end = raw.length;
        while (end > 0 && (raw[end - 1] === 10 || raw[end - 1] === 13)) end--;
        const start = end > 0 ? raw.lastIndexOf(10, end - 1) + 1 : 0;
        try {
            const parsed = JSON.parse(raw.toString("utf8", start, end)) as Partial<LedgerEntry>;
            return typeof parsed.hash === "string" ? { hash: parsed.hash, start } : undefined;
        } catch {
            return undefined;
        }
    }

    // Is the last entry this process saw or wrote still in the file?
    private lastEntryStillThere(): boolean {
        if (!this.lastHash) return true;
        const mark = `"hash":"${this.lastHash}"}`;
        const fd = fs.openSync(this.ledgerPath, "r");
        try {
            const chunk = Buffer.alloc(64 * 1024);
            const n = fs.readSync(fd, chunk, 0, chunk.length, this.lastStart);
            if (chunk.toString("utf8", 0, n).split("\n")[0].includes(mark)) return true;
        } finally {
            fs.closeSync(fd);
        }
        // A long entry, or lines put back in front moved it.
        return fs.readFileSync(this.ledgerPath, "utf8").includes(mark);
    }

    private readFirst(): Partial<LedgerEntry> | undefined {
        try {
            return JSON.parse(fs.readFileSync(this.ledgerPath, "utf8").trimStart().split("\n")[0]) ?? undefined;
        } catch {
            return undefined;
        }
    }

    // Did another process start this file and say so? A restart this process had
    // already seen is an older loss, not this one.
    private lossAlreadyRecorded(): boolean {
        const first = this.readFirst();
        return first?.event === "ledger.restarted" && first.hash !== this.firstHash;
    }

    // Call with the lock held. A full disk can cut the line short; a partial
    // last line would break the hash chain, so take back what this call wrote.
    private appendLines(lines: string): void {
        const sizeBefore = fs.existsSync(this.ledgerPath) ? fs.statSync(this.ledgerPath).size : 0;
        try {
            fs.appendFileSync(this.ledgerPath, lines);
        } catch (err) {
            try {
                if (fs.existsSync(this.ledgerPath)) fs.truncateSync(this.ledgerPath, sizeBefore);
            } catch {
                // The append failure below is the one that matters.
            }
            throw err;
        }
        this.lastStart = sizeBefore + Buffer.byteLength(lines.slice(0, lines.lastIndexOf("\n", lines.length - 2) + 1));
    }

    append(sessionId: string, event: string, data?: unknown): LedgerEntry {
        const ts = new Date().toISOString();

        const computeEntry = (event: string, data: unknown, prevHash: string | undefined): LedgerEntry => {
            const toHash = stableStringify({ ts, sessionId, event, data, prevHash });
            const hash = sha256Hex(toHash);
            return { ts, sessionId, event, data, prevHash, hash };
        };

        let problem: string;
        try {
            if (!this.writeEnabled()) return computeEntry(event, data, this.lastHash);
            fs.mkdirSync(path.dirname(this.ledgerPath), { recursive: true }); // deleted while this ran
            return withFileLock(this.lockPath, () => {
                const entries: LedgerEntry[] = [];
                const add = (event: string, data: unknown) =>
                    entries.push(computeEntry(event, data, entries.length ? entries[entries.length - 1].hash : prevHash));

                const missing = !auditLedgerHasEntries(this.repoRoot);
                const lost = missing ? this.lastHash !== undefined || hasBeenSealed(this.repoRoot) : !this.lastEntryStillThere();
                const prevHash = missing ? undefined : this.readTail()?.hash ?? this.lastHash;
                // "ledger.created" is sealing itself, which starts the file.
                if (lost && event !== "ledger.created") {
                    const unrecorded = missing || !this.lossAlreadyRecorded();
                    // First, so a crash in between can't hide the loss. Only a sealed
                    // install has a lock to turn on.
                    if (unrecorded && hasBeenSealed(this.repoRoot)) tripGovernanceLock(this.repoRoot, LOST);
                    add("ledger.restarted", { lostLedgerLastHash: this.lastHash ?? "unknown" });
                }
                add(event, data);

                this.appendLines(entries.map((e) => JSON.stringify(e) + "\n").join(""));
                const entry = entries[entries.length - 1];
                this.lastHash = entry.hash;
                if (missing) this.firstHash = entries[0].hash;
                else if (lost || !this.firstHash) this.firstHash = this.readFirst()?.hash;
                return entry;
            }, { waitMs: this.lockWaitMs, timeoutMessage: "could not acquire lock within timeout" });
        } catch (err) {
            problem = err instanceof LockTimeoutError ? err.message : `write failed (${err instanceof Error ? err.message : String(err)})`;
        }

        // Lock not acquired (writing anyway would fork the hash chain) or the
        // write failed. Not thrown: callers must still answer their request.
        // This is a real, audit-relevant event — the caller asked for an
        // observation to be recorded and it wasn't — so it's surfaced two
        // ways: a console warning (visible operationally even if the caller
        // ignores the return value) and persisted: false on the returned
        // entry (visible programmatically to any caller that checks).
        console.warn(
            `[ledger] ${problem} — entry NOT written: session=${sessionId} event=${event}`
        );
        return { ...computeEntry(event, data, this.lastHash), persisted: false };
    }
}

export function newestLedgerHash(repoRoot: string): string | undefined {
    return new Ledger(repoRoot, { writeEnabled: false }).newestHash;
}

// Sealing calls this, so that a missing ledger on a sealed install is a lost one.
export function createLedgerIfMissing(repoRoot: string): void {
    if (auditLedgerHasEntries(repoRoot)) return;
    if (new Ledger(repoRoot).append("seal", "ledger.created").persisted === false) throw new Error("the audit ledger could not be created");
}

// For the ways out. A lost ledger is recorded as lost first; from then on the new
// one is checked like any other. Not saved (another process holds the ledger, a full
// disk) is not a broken record, so it stops here, before the check that says so. Not
// marked beforeAnyChange: the governance lock can already be on.
export function recordLostLedger(ctx: { repoRoot: string; sessionId: string; ledger?: { append(sessionId: string, event: string, data?: unknown): unknown } }): void {
    if (!auditLedgerLost(ctx.repoRoot)) return;
    const entry = (ctx.ledger ?? new Ledger(ctx.repoRoot)).append(ctx.sessionId, "ledger.loss_reviewed") as { persisted?: boolean } | undefined;
    if (entry?.persisted === false) {
        throw asRefusal(new Error("audit_ledger_not_saved: the audit ledger is missing and a new one could not be started. Check disk space and permissions on logs/, then try again"));
    }
}
