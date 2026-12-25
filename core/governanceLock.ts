import * as fs from "fs";
import * as path from "path";
import { randomUUID } from "crypto";
import { auditLedgerLost, hasBeenSealed } from "./sealState";

export type GovernanceLock = {
    locked: boolean;
    reason?: string;
    lastSelfTest?: { timestamp: string; ok: boolean; warnings?: string[] };
};

const WAY_OUT = "Run governanceUnlock: it re-checks everything before clearing the lock.";

export function governanceLockPath(repoRoot: string): string {
    return path.join(repoRoot, "logs", "governance.lock.json");
}

// Unlocked only when the file clearly says so. Sealing creates the file, so on a
// sealed install a missing one was deleted (or the seal is older than this rule).
export function readGovernanceLock(repoRoot: string): GovernanceLock {
    let raw: string;
    try {
        raw = fs.readFileSync(governanceLockPath(repoRoot), "utf8");
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
            return { locked: true, reason: `The lock file could not be read, so the system treats itself as locked. ${WAY_OUT}` };
        }
        if (!hasBeenSealed(repoRoot)) return { locked: false };
        return { locked: true, reason: `The lock file is missing on a sealed install, so the system treats itself as locked. ${WAY_OUT}` };
    }
    try {
        const lock = JSON.parse(raw) as GovernanceLock | null;
        if (lock?.locked === true) return lock;
        if (lock?.locked === false) {
            return auditLedgerLost(repoRoot)
                ? { ...lock, locked: true, reason: `The audit ledger (logs/ledger.ndjson) is missing on a sealed install, so the system treats itself as locked. ${WAY_OUT}` }
                : lock;
        }
    } catch {
        // damaged, handled below
    }
    return { locked: true, reason: `The lock file is damaged: it does not say locked true or false. The system treats itself as locked. ${WAY_OUT}` };
}

export function writeGovernanceLock(repoRoot: string, lock: GovernanceLock): void {
    const p = governanceLockPath(repoRoot);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    // Rename into place: a half-written file would read as locked.
    const tmp = `${p}.tmp_${randomUUID()}`;
    try {
        fs.writeFileSync(tmp, JSON.stringify(lock, null, 2) + "\n", "utf8");
        fs.renameSync(tmp, p);
    } catch (e) {
        fs.rmSync(tmp, { force: true });
        throw e;
    }
}

// Turns the lock on and keeps the reason of one that is already on.
export function tripGovernanceLock(repoRoot: string, reason: string): void {
    const now = readGovernanceLock(repoRoot);
    const earlier = now.locked && now.reason && now.reason !== reason ? `${now.reason} | ` : "";
    writeGovernanceLock(repoRoot, { ...now, locked: true, reason: `${earlier}${reason}` });
}

// For sealing. An existing file, damaged or not, is left as it is.
export function createGovernanceLockIfMissing(repoRoot: string): void {
    const p = governanceLockPath(repoRoot);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    try {
        fs.writeFileSync(p, JSON.stringify({ locked: false }, null, 2) + "\n", { encoding: "utf8", flag: "wx" });
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
}
