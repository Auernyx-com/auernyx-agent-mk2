import * as fs from "fs";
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

// What a refusal is recorded as in the Feneris infraction log (refusalInfraction.ts).
export type RefusalRule = "WRONG_IDENTITY" | "WRONG_SIGNATURE" | "NOT_ALLOWLISTED" | "PROTECTED_PATH" | "AUDIT_INVARIANT";

// A gate in the router, or the re-seal's own approver check, said no. It carries its own code, so nobody has to guess
// it from the text. rule is set only when the refusal is also an infraction.
export class RouterRefusalError extends Error {
    constructor(
        message: string,
        public readonly code: "REFUSE_SYSTEM_LOCKED" | "REFUSE_JUDGMENT_ACTIVE" | "REFUSE_NO_AUTHORITY" | "REFUSE_NOT_ALLOWLISTED",
        public readonly rule?: RefusalRule
    ) {
        super(message);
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

// The audit ledger doesn't verify, so a way out of a lock or Judgment stays shut.
export function brokenLedgerRefusal(system: string, requestedAction: string, warnings: string[]): GovernanceRefusalError {
    const whatWouldBeRequired = "Ledger integrity must validate (hash chain)";
    return beforeAnyChange(new GovernanceRefusalError({
        system,
        requestedAction,
        refusalReason: "AUDIT_INVARIANT_VIOLATION",
        policyRefs: [],
        riskLevel: "HIGH",
        whatWouldBeRequired,
        notes: [whatWouldBeRequired, ...warnings].join("; "),
    }));
}

const refusals = new WeakSet<object>();

// Marks a plain error as a refusal: the command stopped on purpose, or the
// audit record could not be saved. Unmarked errors are reported as COMMAND_FAILED.
export function asRefusal<E>(err: E): E {
    if (typeof err === "object" && err !== null) refusals.add(err);
    return err;
}

export function isMarkedRefusal(err: unknown): boolean {
    return typeof err === "object" && err !== null && refusals.has(err);
}

// Like beforeAnyChange, for a whole block of checks that changes nothing.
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

// Where a write to this path really lands, with every link followed, also a dead
// one and one in a parent folder. null when that can't be worked out.
function realTarget(p: string, linksLeft = 40): string | null {
    try {
        return fs.realpathSync(p);
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") return null;
    }
    const parent = path.dirname(p);
    if (parent === p) return p;
    const realParent = realTarget(parent, linksLeft);
    if (realParent === null) return null;
    let target: string;
    try {
        target = fs.readlinkSync(path.join(realParent, path.basename(p)));
    } catch {
        return path.join(realParent, path.basename(p)); // not there yet
    }
    return linksLeft > 0 ? realTarget(path.resolve(realParent, target), linksLeft - 1) : null;
}

export function isPathProtected(repoRoot: string, candidatePath: string, protectedPaths: string[]): boolean {
    if (isNamedPathProtected(repoRoot, candidatePath, protectedPaths)) return true;
    const repo = realTarget(path.resolve(repoRoot));
    const target = realTarget(path.resolve(candidatePath));
    return repo === null || target === null || isNamedPathProtected(repo, target, protectedPaths);
}

function isNamedPathProtected(repoRoot: string, candidatePath: string, protectedPaths: string[]): boolean {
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
    // On Windows a path on another drive has no relative form at all.
    if (rel.startsWith("..") || path.isAbsolute(path.relative(repo, abs))) return true;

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
