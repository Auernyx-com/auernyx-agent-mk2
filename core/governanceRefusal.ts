import * as path from "path";
import { isProtectedWorkspacePath } from "./kintsugi/protectedPaths";

export type RefusalReason =
    | "NO_AUTHORITY"
    | "POLICY_CONFLICT"
    | "POLICY_MISSING"
    | "HIL_REQUIRED"
    | "RISK_EXCEEDS_THRESHOLD"
    | "LOOSENING_REQUIRES_CONTROLLED_APPROVAL"
    | "INPUT_UNVERIFIED"
    | "INPUT_AMBIGUOUS"
    | "PRECONDITIONS_NOT_MET"
    | "AUDIT_INVARIANT_VIOLATION"
    | "LEDGER_PROTECTION"
    | "BRANCH_NOT_CONNECTED";

export type GovernanceRefusal = {
    system: string;
    requestedAction: string;
    refusalReason: RefusalReason;
    policyRefs: string[];
    riskLevel: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
    whatWouldBeRequired: string;
    notes?: string;
};

export class GovernanceRefusalError extends Error {
    public readonly refusal: GovernanceRefusal;

    constructor(refusal: GovernanceRefusal) {
        super(`refused:${refusal.refusalReason}`);
        this.refusal = refusal;
    }
}

const untouched = new WeakSet<object>();

// Marks an error a writing capability throws before its first change, so the
// run is reported as a plain refusal. Leave it off when unsure: an unmarked
// error is reported as "may have changed something".
export function beforeAnyChange<E extends Error>(err: E): E {
    untouched.add(err);
    return err;
}

// Same, for a whole block of checks that changes nothing.
export async function preflight<T>(checks: () => Promise<T>): Promise<T> {
    try {
        return await checks();
    } catch (err) {
        throw beforeAnyChange(err instanceof Error ? err : new Error(String(err)));
    }
}

export function isBeforeAnyChange(err: unknown): boolean {
    return typeof err === "object" && err !== null && untouched.has(err);
}

function normalizeRel(p: string): string {
    return String(p).replace(/\\/g, "/").replace(/^\/+/, "").trim();
}

export function isPathProtected(repoRoot: string, candidatePath: string, protectedPaths: string[]): boolean {
    const abs = path.resolve(candidatePath);
    const repo = path.resolve(repoRoot);
    const rel = normalizeRel(path.relative(repo, abs));
    // A target that resolves outside the repo root entirely (rel === "" only
    // happens when candidatePath IS repoRoot itself, which callers use for
    // mkdir-style operations and is fine) is not merely "not on the
    // protected list" — it's out of bounds for every guardedFs operation.
    // The previous behavior returned false (unprotected = allowed) here,
    // which meant this function provided zero containment for any path,
    // traversal or otherwise, that escaped the repo — the opposite of what
    // a "guarded" write function implies. Protected, not exempt.
    if (rel.startsWith("..")) return true;

    // Hard protected paths (always enforced): never write into these.
    const relLower = rel.toLowerCase();
    const segs = relLower.split("/").filter(Boolean);
    const hasSeg = (s: string) => segs.includes(s);
    if (relLower === ".git" || relLower.startsWith(".git/") || hasSeg(".git")) return true;
    if (relLower === "node_modules" || relLower.startsWith("node_modules/") || hasSeg("node_modules")) return true;
    if (relLower === ".venv" || relLower.startsWith(".venv/") || hasSeg(".venv")) return true;
    if (relLower === "dist" || relLower.startsWith("dist/") || hasSeg("dist")) return true;

    if (isProtectedWorkspacePath(repoRoot, abs)) return true;

    const normalizedProtected = (protectedPaths ?? []).map(normalizeRel).filter(Boolean);

    for (const prot of normalizedProtected) {
        if (!prot) continue;
        if (rel.toLowerCase() === prot.toLowerCase()) return true;
        if (rel.toLowerCase().startsWith((prot + "/").toLowerCase())) return true;
    }
    return false;
}

// For a capability whose first write is the policy change: refused because another
// process changed the policy or holds its lock, so nothing was written.
export function policyChangeRefused(err: unknown): never {
    const refused = err instanceof Error && /^kintsugi_policy_(changed|lock_timeout)/.test(err.message);
    throw refused ? beforeAnyChange(err) : err;
}
