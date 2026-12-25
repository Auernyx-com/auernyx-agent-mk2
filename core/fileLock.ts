import * as fs from "fs";
import { randomUUID } from "crypto";

// One writer at a time across processes, for the audit files and the Kintsugi
// policy. Each holds the lock for milliseconds, so one older than 10 seconds was
// left by a crash and is taken over.
const STALE_MS = 10_000;
// Longer than STALE_MS, so a lock left by a crash never costs an entry.
const WAIT_MS = 15_000;

export class LockTimeoutError extends Error {}

export function withFileLock<T>(lockPath: string, fn: () => T, options: { waitMs?: number; timeoutMessage: string }): T {
    const token = randomUUID();
    const deadline = Date.now() + (options.waitMs ?? WAIT_MS);
    while (!createLock(lockPath, token)) {
        if (isStale(lockPath)) {
            // Only whoever holds the takeover file may remove a stale lock, and it
            // looks again first: the lock may be someone's fresh one by now.
            const takeover = `${lockPath}.takeover`;
            if (createLock(takeover, token)) {
                if (isStale(lockPath)) removeQuietly(lockPath);
                removeQuietly(takeover);
            } else if (isStale(takeover)) removeQuietly(takeover); // a crash during a takeover
        }
        // Also after a takeover: a lock that can't be deleted must not spin forever.
        if (Date.now() > deadline) throw new LockTimeoutError(options.timeoutMessage);
        sleepSync(15);
    }
    try {
        return fn();
    } finally {
        // Never fails a change that is already in place; a leftover goes stale.
        if (readQuietly(lockPath) === token) removeQuietly(lockPath);
    }
}

// Only a lock held by another writer is worth waiting for. Windows reports a
// lock file that is still being deleted as EPERM or EBUSY.
function isLockHeld(err: unknown): boolean {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code === "EEXIST" || (process.platform === "win32" && (code === "EPERM" || code === "EBUSY"));
}

// False if someone else has it. Any other error (full disk, no permission) is
// thrown at once: waiting would block the daemon for nothing.
function createLock(p: string, token: string): boolean {
    try {
        fs.writeFileSync(p, token, { flag: "wx" });
        return true;
    } catch (e) {
        if (isLockHeld(e)) return false;
        // A full disk can create the file and then fail to fill it.
        if (readQuietly(p) === "") removeQuietly(p);
        throw e;
    }
}

function isStale(p: string): boolean {
    try {
        return Math.abs(Date.now() - fs.statSync(p).mtimeMs) > STALE_MS;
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

export function sleepSync(ms: number): void {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
