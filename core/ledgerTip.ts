import { randomUUID } from "crypto";
import * as fs from "fs";
import * as path from "path";
import { hasBeenSealed } from "./sealState";

// The hash of the newest audit ledger entry, kept outside the ledger: lines cut off its end
// leave a chain that still fits. The rule: this hash is somewhere in the ledger. It is
// written after the entry is on the disk, so after a crash or a power cut in between the
// older hash is still in there.
// Whoever can write both files can make them fit; this is for accidents and careless edits.

export type LedgerTip = { state: "ok"; hash: string } | { state: "none" | "missing" | "damaged" | "unreadable" };

export const ledgerTipPath = (repoRoot: string) => path.join(repoRoot, ".auernyx", "ledger-tip.json");
// Says that there was a tip once: without it, a missing tip is an install from before tips.
const startedPath = (repoRoot: string) => path.join(repoRoot, ".auernyx", "ledger-tip-started");

export function readLedgerTip(repoRoot: string): LedgerTip {
    let raw: string;
    try {
        raw = fs.readFileSync(ledgerTipPath(repoRoot), "utf8");
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") return { state: "unreadable" }; // maybe only for a moment
        return { state: fs.existsSync(startedPath(repoRoot)) ? "missing" : "none" };
    }
    try {
        const hash = (JSON.parse(raw) as { lastHash?: unknown } | null)?.lastHash;
        if (typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash)) return { state: "ok", hash };
    } catch {
        // damaged
    }
    return { state: "damaged" };
}

export const ledgerPathOf = (repoRoot: string) => path.join(repoRoot, "logs", "ledger.ndjson");

// The ledger as bytes: it can outgrow the longest string Node can make.
export function readLedgerBytes(repoRoot: string): Buffer {
    try {
        return fs.readFileSync(ledgerPathOf(repoRoot));
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return Buffer.alloc(0);
        throw e;
    }
}

export function newestRestart(ledger: Buffer): { hash?: string; lost?: unknown } | undefined {
    for (let at = ledger.lastIndexOf("ledger.restarted"); at !== -1; ) {
        const start = ledger.lastIndexOf(10, at) + 1;
        const end = ledger.indexOf(10, at);
        try {
            const entry = JSON.parse(ledger.toString("utf8", start, end === -1 ? ledger.length : end));
            if (entry?.event === "ledger.restarted") return { hash: entry.hash, lost: entry.data?.lostLedgerLastHash };
        } catch {
            // the ledger's own check reports it
        }
        at = start === 0 ? -1 : ledger.lastIndexOf("ledger.restarted", start - 1);
    }
    return undefined;
}

function hasEntry(ledger: Buffer, hash: string): boolean {
    const mark = `"hash":"${hash}"}`;
    for (let at = ledger.lastIndexOf(mark); at !== -1; at = at === 0 ? -1 : ledger.lastIndexOf(mark, at - 1)) {
        const next = ledger[at + mark.length];
        if (next === undefined || next === 10 || next === 13) return true; // the end of a line: not inside "data"
    }
    return false;
}

// While the ledger may be growing, read the tip before the ledger.
export function ledgerTipProblem(tip: LedgerTip, ledger: Buffer): string | undefined {
    if (tip.state === "none") return undefined;
    if (tip.state !== "ok") return `The file with the ledger's newest hash (.auernyx/ledger-tip.json) is ${tip.state}, so lines may be missing from the end of the ledger.`;
    // The loss is on record already, and only the tip could not be moved after that.
    if (hasEntry(ledger, tip.hash) || newestRestart(ledger)?.lost === tip.hash) return undefined;
    return `The end of the ledger is missing: no entry with hash ${tip.hash.slice(0, 8)}.`;
}

// Text after the last line end that is not a whole entry: a write that a crash or power
// cut stopped, or a file cut in the middle of a line.
// As bytes: it can stop in the middle of a character.
export function unfinishedLine(ledger: Buffer): Buffer | undefined {
    const rest = ledger.subarray(ledger.lastIndexOf(10) + 1);
    if (rest.toString("utf8").trim() === "") return undefined;
    try {
        JSON.parse(rest.toString("utf8"));
        return undefined;
    } catch {
        return rest;
    }
}

export function ledgerEndProblem(repoRoot: string): string | undefined {
    const tip = readLedgerTip(repoRoot);
    let ledger: Buffer;
    try {
        ledger = readLedgerBytes(repoRoot);
    } catch (e) {
        return `The audit ledger can't be read (${(e as NodeJS.ErrnoException).code}).`;
    }
    return ledgerTipProblem(tip, ledger) ?? (unfinishedLine(ledger) === undefined ? undefined : "The ledger ends in an unfinished line.");
}

// Lines cut off the ledger turn the lock on at its next entry, which can come after a command
// has run. Until then this says why the system counts as locked. Only a sealed install has a lock.
// Narrower than ledgerEndProblem: half a line from a crash is no loss, and a file that can't be
// read says nothing about one, also when it stays that way.
export function lockedByMissingEntries(repoRoot: string): string | undefined {
    const tip = readLedgerTip(repoRoot);
    if (tip.state === "unreadable") return undefined;
    let missing: string | undefined;
    try {
        missing = ledgerTipProblem(tip, readLedgerBytes(repoRoot));
    } catch {
        return undefined;
    }
    return missing && hasBeenSealed(repoRoot) ? `${missing} Run governanceUnlock: it records the loss and re-checks everything before clearing the lock.` : undefined;
}

// Not only handed to the system: on the disk when this returns.
export function flushToDisk(file: string): void {
    const fd = fs.openSync(file, "a"); // the only way into a file that is protected as append-only
    try {
        fs.fsyncSync(fd);
    } catch (e) {
        // Some file systems have no such thing; the text itself is written.
        if (!["EINVAL", "ENOSYS", "ENOTSUP", "EOPNOTSUPP"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
    } finally {
        fs.closeSync(fd);
    }
}

// Call with the ledger lock held, after the entry is saved.
export function writeLedgerTip(repoRoot: string, hash: string): void {
    const file = ledgerTipPath(repoRoot);
    const tmp = `${file}.tmp_${randomUUID()}`;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
        fs.writeFileSync(tmp, JSON.stringify({ lastHash: hash }) + "\n");
        flushToDisk(tmp);
        fs.renameSync(tmp, file);
    } catch (e) {
        fs.rmSync(tmp, { force: true });
        throw e;
    }
    if (!fs.existsSync(startedPath(repoRoot))) fs.writeFileSync(startedPath(repoRoot), "");
}
