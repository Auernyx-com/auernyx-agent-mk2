// Monday — HIL communicator and infraction disposition layer
// Translates governance events into human-readable decisions. Closes the Feneris disposition loop.
// Behavioral constraints (from persona): never flatters, never softens a decision that requires clarity.

import * as fs from "fs";
import * as path from "path";
import { sha256Hex } from "./crypto";
import { readOpenInfractions, type FenerisInfraction, type FenerisInfractionStatus } from "./feneris";
import type { GovernanceLock } from "./governanceLock";
import type { ActiveJudgment } from "./provenance";

// ─── LLM adapter interface ────────────────────────────────────────────────────

export interface MondayLLMProvider {
    complete(systemPrompt: string, userMessage: string): Promise<string>;
}

// ─── Template provider (default — no SDK) ────────────────────────────────────
// Ships as the baseline. Real adapters (claude, openai, gemini) plug in via provider key in config.
// First Monday capability (infraction review) doesn't need real LLM calls — Feneris rationale
// fields are already plain English. The adapter is here for future onboarding / policy dialogue.

export class TemplateMondayProvider implements MondayLLMProvider {
    async complete(_systemPrompt: string, userMessage: string): Promise<string> {
        return userMessage;
    }
}

// ─── Persona ──────────────────────────────────────────────────────────────────

export interface MondayPersona {
    id: string;
    member: string;
    role: string;
    council_title: string;
    vow: { short: string; architects_mark: string };
    personality: { surface: string; core: string };
}

// Was a single scalar, not keyed by repoRoot — the second call to this
// function with a *different* repoRoot would silently return the first
// repoRoot's cached persona, ignoring its own personas/monday.json entirely.
// Verified empirically: two distinct repos with distinct persona files, the
// second load returned the first repo's persona. Unlikely to bite a single
// long-running daemon process (one repoRoot for its whole lifetime), but a
// real correctness gap wherever this function is called across more than
// one repoRoot in the same process — including any test that loads
// personas from more than one temp directory.
const _personaCache = new Map<string, MondayPersona>();

export function loadMondayPersona(repoRoot: string): MondayPersona {
    const cached = _personaCache.get(repoRoot);
    if (cached) return cached;

    const personaPath = path.join(repoRoot, "personas", "monday.json");
    try {
        const raw = fs.readFileSync(personaPath, "utf8");
        const persona = JSON.parse(raw) as MondayPersona;
        _personaCache.set(repoRoot, persona);
        return persona;
    } catch {
        return {
            id: "monday",
            member: "Monday",
            role: "Bridge",
            council_title: "Dancer in Chaos",
            vow: { short: "I build, repair, and build again.", architects_mark: "Build. Return. Repair." },
            personality: { surface: "direct", core: "honesty without softening" }
        };
    }
}

// ─── Config ───────────────────────────────────────────────────────────────────

export interface MondayConfig {
    llm: {
        provider: string;  // "" = template (default), "claude", "openai", "gemini"
        model: string;
    };
}

export function loadMondayConfig(repoRoot: string): MondayConfig {
    const configPath = path.join(repoRoot, "config", "auernyx.config.json");
    try {
        const raw = fs.readFileSync(configPath, "utf8");
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        const monday = parsed["monday"] as Record<string, unknown> | undefined;
        const llm = monday?.["llm"] as Record<string, unknown> | undefined;
        return {
            llm: {
                provider: typeof llm?.["provider"] === "string" ? (llm["provider"] as string) : "",
                model: typeof llm?.["model"] === "string" ? (llm["model"] as string) : ""
            }
        };
    } catch {
        return { llm: { provider: "", model: "" } };
    }
}

// ─── Provider factory ─────────────────────────────────────────────────────────
// Add real adapters here by checking config.llm.provider.
// Contract: single provider per instance; no runtime switching.

export function createMondayProvider(config: MondayConfig): MondayLLMProvider {
    void config;
    return new TemplateMondayProvider();
}

// ─── Infraction formatting ────────────────────────────────────────────────────

const SEVERITY_LABEL: Record<string, string> = {
    critical: "CRITICAL",
    error: "ERROR",
    warn: "WARNING",
    info: "INFO"
};

export function formatInfractionForHuman(infraction: FenerisInfraction, repoRoot: string): string {
    const persona = loadMondayPersona(repoRoot);
    const sev = SEVERITY_LABEL[infraction.severity] ?? infraction.severity.toUpperCase();
    const score = infraction.feneris_assessment.score;
    const scoreStr =
        `scope=${score.scope}/10  severity=${score.severity}/10  sensitivity=${score.sensitivity}/10  blast=${score.blast_radius}/10`;

    const lines: string[] = [
        `--- Infraction: ${infraction.infraction_id} ---`,
        `[${sev}]  Rule: ${infraction.rule_id}`,
        `Detected: ${infraction.timestamps.detected_at}`,
        `Scope: ${infraction.scope}`,
        ``,
        `${persona.member}:`,
        infraction.feneris_assessment.rationale,
        ``,
        `Risk:    ${scoreStr}`,
        `Origin:  ${infraction.feneris_assessment.origin_point}`,
    ];

    if (infraction.notes) {
        lines.push(`Notes:   ${infraction.notes}`);
    }

    lines.push(
        ``,
        `Evidence: ${infraction.evidence.map(e => e.ref).join(" | ")}`,
        ``,
        `Disposition required — confirmed | closed | false_positive | waived`
    );

    return lines.join("\n");
}

// ─── Disposition record ───────────────────────────────────────────────────────

export type DispositionDecision = Exclude<FenerisInfractionStatus, "open">;

export const DISPOSITION_DECISIONS: DispositionDecision[] = ["confirmed", "closed", "false_positive", "waived"];

export interface HilDispositionRecord {
    schema: "aesir.governance.disposition.v1";
    disposition_id: string;
    infraction_id: string;
    decision: DispositionDecision;
    rationale: string;
    assessed_by: string;
    assessed_at: string;
    sha256: string;
}

function dispositionDir(repoRoot: string): string {
    return path.join(repoRoot, ".auernyx", "feneris");
}

function dispositionStorePath(repoRoot: string): string {
    return path.join(dispositionDir(repoRoot), "dispositions.ndjson");
}

function dispositionHash(d: Pick<HilDispositionRecord, "infraction_id" | "decision" | "rationale" | "assessed_by" | "assessed_at">): string {
    const { infraction_id, decision, rationale, assessed_by, assessed_at } = d;
    return sha256Hex(JSON.stringify({ infraction_id, decision, rationale, assessed_by, assessed_at }));
}

// Only a complete decision whose checksum still matches may close an infraction.
function isIntactDisposition(entry: any): entry is HilDispositionRecord {
    return entry?.schema === "aesir.governance.disposition.v1"
        && [entry.infraction_id, entry.rationale, entry.assessed_by, entry.assessed_at].every((v) => typeof v === "string" && v)
        && DISPOSITION_DECISIONS.includes(entry.decision)
        && entry.sha256 === dispositionHash(entry);
}

export function recordHilDisposition(
    repoRoot: string,
    params: {
        infraction_id: string;
        decision: DispositionDecision;
        rationale: string;
        assessed_by: string;
    }
): HilDispositionRecord {
    const now = new Date().toISOString();
    const idSeed = `${params.infraction_id}:${now}`;
    const disposition_id = `monday-disposition-${sha256Hex(idSeed).slice(0, 16)}`;

    const record: HilDispositionRecord = {
        schema: "aesir.governance.disposition.v1",
        disposition_id,
        infraction_id: params.infraction_id,
        decision: params.decision,
        rationale: params.rationale,
        assessed_by: params.assessed_by,
        assessed_at: now,
        sha256: dispositionHash({ ...params, assessed_at: now })
    };

    const dir = dispositionDir(repoRoot);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(dispositionStorePath(repoRoot), JSON.stringify(record) + "\n", "utf8");

    return record;
}

// Damaged lines are left out, so their infractions stay open.
export function readDispositions(repoRoot: string): HilDispositionRecord[] {
    return loadDispositions(repoRoot).records;
}

// What is wrong with the decision log, or undefined if it reads fine.
export function dispositionLogProblem(repoRoot: string): string | undefined {
    return loadDispositions(repoRoot).problem;
}

function loadDispositions(repoRoot: string): { records: HilDispositionRecord[]; problem?: string } {
    const p = dispositionStorePath(repoRoot);
    if (!fs.existsSync(p)) return { records: [] };
    let lines: string[];
    try {
        lines = fs.readFileSync(p, "utf8").split("\n");
    } catch (e) {
        return { records: [], problem: `The infraction decision log could not be read (${e instanceof Error ? e.message : String(e)}).` };
    }
    const records: HilDispositionRecord[] = [];
    const damaged: number[] = [];
    lines.forEach((line, i) => {
        if (!line) return;
        try {
            const entry = JSON.parse(line);
            if (isIntactDisposition(entry)) return void records.push(entry);
        } catch {
            // counted below
        }
        damaged.push(i + 1);
    });
    return { records, ...(damaged.length ? { problem: `The infraction decision log is damaged or edited at line ${damaged.join(", ")} (${p}). Decisions on those lines don't count.` } : {}) };
}

// ─── Reconciled open infractions ──────────────────────────────────────────────
// Found while adding test coverage for mondaySystemStatus/mondayInfractionReview,
// not from a symptom: nothing anywhere ever marks a Feneris infraction as
// no-longer-open once a human dispositions it. Feneris's own append-only
// infractions.ndjson is correct to never self-close what it found — that's
// FENERIS.INFRACTION.RAISE_OPEN_ONLY, a deliberate hard_refusal constraint,
// watchdogs shouldn't editorialize on their own findings. But nothing on the
// Monday/HIL side closed the loop either: readOpenInfractions() only ever
// checks the infraction record's own status field, which recordHilDisposition
// never touches. Verified directly: disposition a real infraction as
// "confirmed", then call readOpenInfractions again — it still comes back.
// mondaySystemStatus's whole job is to honestly tell a human what's still
// actionable; reporting something as open forever after it was properly
// reviewed defeats that. This reconciles the two append-only stores at read
// time — the correct layer for the fix, not Feneris's own file format.
export function getTrulyOpenInfractions(repoRoot: string): FenerisInfraction[] {
    const open = readOpenInfractions(repoRoot);
    const dispositionedIds = new Set(readDispositions(repoRoot).map((d) => d.infraction_id));
    return open.filter((inf) => !dispositionedIds.has(inf.infraction_id));
}

// ─── Governance lock formatting ───────────────────────────────────────────────

export function formatGovernanceLockForHuman(lock: GovernanceLock, repoRoot: string): string {
    const persona = loadMondayPersona(repoRoot);

    if (!lock.locked) {
        return `${persona.member}: Governance lock is not set. System is operating normally.`;
    }

    const lines: string[] = [
        `--- Governance Lock ACTIVE ---`,
        ``,
        `${persona.member}:`,
        `The system is locked. All write and privileged operations are blocked.`,
        ``,
        `Reason: ${lock.reason ?? "(no reason recorded)"}`,
    ];

    if (lock.lastSelfTest) {
        lines.push(
            ``,
            `Last self-test: ${lock.lastSelfTest.timestamp}  result: ${lock.lastSelfTest.ok ? "PASS" : "FAIL"}`
        );
        if (lock.lastSelfTest.warnings?.length) {
            lines.push(`Warnings: ${lock.lastSelfTest.warnings.join(" | ")}`);
        }
    }

    lines.push(
        ``,
        `Permitted while locked: memoryCheck  governanceSelfTest  governanceUnlock  provenanceReseal  approvalKeyAccept`,
        `To clear: run governanceUnlock with a valid approval.`
    );

    return lines.join("\n");
}

// ─── Obsidian's Judgment formatting ──────────────────────────────────────────

export function formatJudgmentForHuman(judgment: ActiveJudgment, repoRoot: string): string {
    const persona = loadMondayPersona(repoRoot);

    const lines: string[] = [
        `--- Obsidian's Judgment ACTIVE ---`,
        ``,
        `${persona.member}:`,
        `Provenance has failed. All non-read-only operations are blocked until the integrity issue is resolved.`,
        ``,
        `Activated: ${judgment.activated_at ?? "time unknown (the marker file is missing or unreadable)"}`,
        `Failure:   ${judgment.failure.code} — ${judgment.failure.reason}`,
    ];

    if (judgment.failure.details && Object.keys(judgment.failure.details).length > 0) {
        lines.push(`Detail:    ${JSON.stringify(judgment.failure.details)}`);
    }

    lines.push(
        ``,
        `This is a provenance judgment, not a governance lock. governanceUnlock will not clear it.`,
        `If the change was not intended: put the sealed files back exactly as they were. Judgment clears on the next run.`,
        `If it was intended: run provenanceReseal. Without { apply: true } it shows what changed and writes nothing;`,
        `then apply with the hash it gives, typed APPLY, as the approver named in the seal.`
    );

    return lines.join("\n");
}
