import * as fs from "fs";
import * as path from "path";

// Has this install ever been sealed? Kept apart from provenance.ts, so the
// governance lock and the Kintsugi policy can ask without importing it
// (provenance.ts creates both of their files when it seals).

// What sealing leaves behind besides genesis.json. A folder that can't be read
// counts as sealed.
export function sealTraces(repoRoot: string): { genesisLogged: boolean; auditLedger?: string; sealRecords?: string; sealedCopies?: string; keyRecords?: string } {
    const dir = path.join(repoRoot, ".auernyx", "provenance");
    return {
        genesisLogged: genesisWasLogged(path.join(dir, "audit.ndjson")),
        auditLedger: auditLedgerTrace(path.join(repoRoot, "logs", "ledger.ndjson")),
        sealRecords: numberedFiles(path.join(dir, "seals"), "seal_records"),
        sealedCopies: numberedFiles(path.join(dir, "sealed"), "sealed_copies"),
        keyRecords: numberedFiles(path.join(dir, "signing"), "key_records"),
    };
}

export function hasBeenSealed(repoRoot: string): boolean {
    if (mayExist(path.join(repoRoot, ".auernyx", "provenance", "genesis.json"))) return true;
    const traces = sealTraces(repoRoot);
    return traces.genesisLogged || [traces.auditLedger, traces.sealRecords, traces.sealedCopies, traces.keyRecords].some((t) => t !== undefined);
}

// Is this folder ours to write in? A sealed install that lost its config still
// is, so the seal check can refuse it properly.
export function isAuernyxRepo(repoRoot: string): boolean {
    // Another project's plain file named "config" or "logs" says nothing about us.
    const isFile = (name: string) => fs.statSync(path.join(repoRoot, name), { throwIfNoEntry: false })?.isFile() === true;
    if (!mayExist(path.join(repoRoot, ".auernyx")) && isFile("logs")) return !isFile("config") && hasConfig(repoRoot);
    return (!isFile("config") && hasConfig(repoRoot)) || hasBeenSealed(repoRoot);
}

function hasConfig(repoRoot: string): boolean {
    const config = ["auernyx.config.json", "allowlist.json"];
    return config.some((name) => mayExist(path.join(repoRoot, "config", name)));
}

export function notAuernyxRepo(repoRoot: string): string {
    return `Not an Auernyx repo: ${path.resolve(repoRoot)} has no config/auernyx.config.json or config/allowlist.json. Nothing ran.`;
}

// Sealing starts the audit ledger, so a sealed install without one (or with an
// empty one) has lost it.
export function auditLedgerLost(repoRoot: string): boolean {
    return !auditLedgerHasEntries(repoRoot) && hasBeenSealed(repoRoot);
}

// Blank lines are not entries. A file that can't be read counts as having some:
// it is there, and its own check reports it.
export function auditLedgerHasEntries(repoRoot: string): boolean {
    let fd: number | undefined;
    try {
        fd = fs.openSync(path.join(repoRoot, "logs", "ledger.ndjson"), "r");
        const chunk = Buffer.alloc(4096);
        // Stops at the first chunk with text in it, normally the first one.
        for (let n; (n = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0; ) {
            if (chunk.toString("latin1", 0, n).trim() !== "") return true;
        }
        return false;
    } catch (e) {
        return !isAbsent(e);
    } finally {
        if (fd !== undefined) fs.closeSync(fd);
    }
}

function genesisWasLogged(auditPath: string): boolean {
    let audit: string;
    try {
        audit = fs.readFileSync(auditPath, "utf8");
    } catch {
        return mayExist(auditPath); // there, but not readable
    }
    return audit.includes("genesis.created") && audit.split("\n").some((line) => {
        try {
            return JSON.parse(line)?.kind === "genesis.created";
        } catch {
            return false;
        }
    });
}

// Only written to after a write-enabled run has sealed.
function auditLedgerTrace(p: string): string | undefined {
    try {
        return fs.statSync(p).size > 0 ? "audit_ledger_entries" : undefined;
    } catch (e) {
        return isAbsent(e) ? undefined : "audit_ledger_unreadable";
    }
}

function numberedFiles(dir: string, label: string): string | undefined {
    try {
        return fs.readdirSync(dir).some((n) => /^\d{6}\.json$/.test(n)) ? label : undefined;
    } catch (e) {
        return isAbsent(e) ? undefined : `${label}_unreadable`;
    }
}

const isAbsent = (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOENT";

// existsSync says false for "no permission" too; that must not read as absent.
function mayExist(p: string): boolean {
    try {
        fs.statSync(p);
        return true;
    } catch (e) {
        return !isAbsent(e);
    }
}
