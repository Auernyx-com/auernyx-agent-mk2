import * as fs from "fs";
import * as path from "path";

// Has this install ever been sealed? Kept apart from provenance.ts, so the
// governance lock and the Kintsugi policy can ask without importing it
// (provenance.ts creates both of their files when it seals).

// What sealing leaves behind besides genesis.json. A folder that can't be read
// counts as sealed.
export function sealTraces(repoRoot: string): { genesisLogged: boolean; sealRecords?: string; sealedCopies?: string } {
    const dir = path.join(repoRoot, ".auernyx", "provenance");
    return {
        genesisLogged: genesisWasLogged(path.join(dir, "audit.ndjson")),
        sealRecords: numberedFiles(path.join(dir, "seals"), "seal_records"),
        sealedCopies: numberedFiles(path.join(dir, "sealed"), "sealed_copies"),
    };
}

export function hasBeenSealed(repoRoot: string): boolean {
    if (fs.existsSync(path.join(repoRoot, ".auernyx", "provenance", "genesis.json"))) return true;
    const traces = sealTraces(repoRoot);
    return traces.genesisLogged || traces.sealRecords !== undefined || traces.sealedCopies !== undefined;
}

function genesisWasLogged(auditPath: string): boolean {
    let audit: string;
    try {
        audit = fs.readFileSync(auditPath, "utf8");
    } catch {
        return false;
    }
    return audit.includes("genesis.created") && audit.split("\n").some((line) => {
        try {
            return JSON.parse(line)?.kind === "genesis.created";
        } catch {
            return false;
        }
    });
}

function numberedFiles(dir: string, label: string): string | undefined {
    try {
        if (!fs.existsSync(dir)) return undefined;
        return fs.readdirSync(dir).some((n) => /^\d{6}\.json$/.test(n)) ? label : undefined;
    } catch {
        return `${label}_unreadable`;
    }
}
