import * as fs from "fs";
import * as path from "path";
import { sha256Hex, stableStringify } from "./crypto";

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


// Only a lock held by another writer is worth waiting for. Windows reports a
// lock file that is still being deleted as EPERM or EBUSY.
export function isLockHeld(err: unknown): boolean {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code === "EEXIST" || (process.platform === "win32" && (code === "EPERM" || code === "EBUSY"));
}

export class Ledger {
    private readonly ledgerPath: string;
    private lastHash: string | undefined;
    private readonly writeEnabled: boolean;
    private readonly lockPath: string;

    constructor(repoRoot: string, options?: { writeEnabled?: boolean }) {
        this.writeEnabled = options?.writeEnabled ?? true;

        const logsDir = path.join(repoRoot, "logs");
        if (this.writeEnabled && !fs.existsSync(logsDir)) fs.mkdirSync(logsDir, { recursive: true });
        this.ledgerPath = path.join(logsDir, "ledger.ndjson");
        this.lockPath = path.join(logsDir, "ledger.ndjson.lock");

        if (fs.existsSync(this.ledgerPath)) {
            const lines = fs.readFileSync(this.ledgerPath, "utf8").trim().split(/\r?\n/);
            const tail = lines.length ? lines[lines.length - 1] : undefined;
            if (tail) {
                try {
                    const parsed = JSON.parse(tail) as Partial<LedgerEntry>;
                    if (typeof parsed.hash === "string") this.lastHash = parsed.hash;
                } catch {
                    // ignore
                }
            }
        }
    }

    private getTailHashFromFile(): string | undefined {
        if (!fs.existsSync(this.ledgerPath)) return undefined;
        const lines = fs.readFileSync(this.ledgerPath, "utf8").trim().split(/\r?\n/);
        const tail = lines.length ? lines[lines.length - 1] : undefined;
        if (!tail) return undefined;
        try {
            const parsed = JSON.parse(tail) as Partial<LedgerEntry>;
            return typeof parsed.hash === "string" ? parsed.hash : undefined;
        } catch {
            return undefined;
        }
    }

    // Waits only for a held lock. Any other error (full disk, no permission)
    // is thrown at once: retrying it would block the whole daemon for nothing.
    private withLock<T>(fn: () => T): { acquired: true; value: T } | { acquired: false } {
        const deadline = Date.now() + 2000;
        while (true) {
            let fd: number;
            try {
                fd = fs.openSync(this.lockPath, "wx");
            } catch (err) {
                if (!isLockHeld(err)) throw err;
                if (Date.now() > deadline) {
                    return { acquired: false };
                }
                // Busy wait with a tiny delay.
                const start = Date.now();
                while (Date.now() - start < 15) {
                    // spin
                }
                continue;
            }
            try {
                return { acquired: true, value: fn() };
            } finally {
                try {
                    fs.closeSync(fd);
                } catch {
                    // ignore
                }
                try {
                    fs.unlinkSync(this.lockPath);
                } catch {
                    // ignore
                }
            }
        }
    }

    // Call with the lock held. A full disk can cut the line short; a partial
    // last line would break the hash chain, so take back what this call wrote.
    private appendLine(line: string): void {
        const sizeBefore = fs.existsSync(this.ledgerPath) ? fs.statSync(this.ledgerPath).size : 0;
        try {
            fs.appendFileSync(this.ledgerPath, line);
        } catch (err) {
            try {
                if (fs.existsSync(this.ledgerPath)) fs.truncateSync(this.ledgerPath, sizeBefore);
            } catch {
                // The append failure below is the one that matters.
            }
            throw err;
        }
    }

    append(sessionId: string, event: string, data?: unknown): LedgerEntry {
        const ts = new Date().toISOString();

        const computeEntry = (prevHash: string | undefined): LedgerEntry => {
            const toHash = stableStringify({ ts, sessionId, event, data, prevHash });
            const hash = sha256Hex(toHash);
            return { ts, sessionId, event, data, prevHash, hash };
        };

        if (!this.writeEnabled) {
            return computeEntry(this.lastHash);
        }

        let problem = "could not acquire lock within timeout";
        try {
            const locked = this.withLock(() => {
                let prevHash = this.getTailHashFromFile() ?? this.lastHash;
                let lines = "";
                if (this.lastHash && !fs.existsSync(this.ledgerPath)) {
                    // Deleted while this process ran. The new file starts its own
                    // chain, and its first entry says which one was lost.
                    const start = { ts, sessionId, event: "ledger.restarted", data: { lostLedgerLastHash: this.lastHash }, prevHash: undefined };
                    prevHash = sha256Hex(stableStringify(start));
                    lines = JSON.stringify({ ...start, hash: prevHash }) + "\n";
                }
                const entry = computeEntry(prevHash);
                this.appendLine(lines + JSON.stringify(entry) + "\n");
                this.lastHash = entry.hash;
                return entry;
            });
            if (locked.acquired) return locked.value;
        } catch (err) {
            problem = `write failed (${err instanceof Error ? err.message : String(err)})`;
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
        const bestEffortPrev = this.getTailHashFromFile() ?? this.lastHash;
        return { ...computeEntry(bestEffortPrev), persisted: false };
    }
}
