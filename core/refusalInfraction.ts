import * as fs from "fs";
import * as path from "path";
import { loadConfig } from "./config";
import { sha256Hex, stableStringify } from "./crypto";
import { appendInfraction, infractionLogProblem, type FenerisInfraction, type FenerisScore } from "./feneris";
import { getTrulyOpenInfractions } from "./monday";
import type { RefusalRule } from "./governanceRefusal";

// The refusals that mean somebody tried something they may not do. An open
// infraction turns /health to 503 until a human reviews it, so slips (no APPLY,
// no identity, no signature, writes off) and states a Feneris scan already reports (lock,
// Judgment, FAILED_CLOSED) are not here. Those have their receipt and ledger entry.
const RULES: Record<RefusalRule, { severity: "warn" | "error"; score: FenerisScore; rationale: string }> = {
    WRONG_IDENTITY: {
        severity: "warn",
        score: { scope: 3, severity: 5, sensitivity: 7, blast_radius: 2 },
        rationale: "A writing command was approved with an identity that is not the approver (for a re-seal: the one named in the seal). A typing mistake, or somebody without the authority to approve.",
    },
    WRONG_SIGNATURE: {
        severity: "warn",
        score: { scope: 3, severity: 7, sensitivity: 7, blast_radius: 2 },
        rationale: "A high-risk command was approved with a signature that is not the approver's, or that was made for something else. A mix-up of keys, or somebody without the authority to approve.",
    },
    NOT_ALLOWLISTED: {
        severity: "warn",
        score: { scope: 3, severity: 4, sensitivity: 4, blast_radius: 2 },
        rationale: "A command was run that config/allowlist.json does not allow. A client that is out of date, or an attempt to use something left off on purpose.",
    },
    PROTECTED_PATH: {
        severity: "error",
        score: { scope: 5, severity: 8, sensitivity: 7, blast_radius: 4 },
        rationale: "A command tried to write to a protected path. No command should ever ask for that.",
    },
    AUDIT_INVARIANT: {
        severity: "error",
        score: { scope: 6, severity: 8, sensitivity: 7, blast_radius: 6 },
        rationale: "A command found a record that breaks an audit rule, such as a snapshot that no longer matches its hash.",
    },
};

type Refused = {
    rule: RefusalRule;
    capability: string;
    refusal: { code: string; reason: string };
    receipt: { runId: string; dirPath: string };
};

// Writes one open infraction per rule and command: while it waits for review, the
// same refusal adds no second one. Returns what went wrong when it was not saved.
export function recordRefusalInfraction(repoRoot: string, { rule, capability, refusal, receipt }: Refused): string | undefined {
    try {
        const { writeEnabled } = loadConfig(repoRoot);
        if (!writeEnabled) return undefined; // read-only: the log is not written either
        // A damaged log reads as empty, and a new line could end up glued to a broken one.
        const damaged = infractionLogProblem(repoRoot);
        if (damaged) return damaged;

        const ruleId = `FENERIS.REFUSAL.${rule}`;
        const origin = `check:refusal|component:${capability}`;
        const open = getTrulyOpenInfractions(repoRoot);
        if (open.some((i) => i.rule_id === ruleId && i.feneris_assessment?.origin_point === origin)) return undefined;

        const { severity, score, rationale } = RULES[rule];
        const infraction: FenerisInfraction = {
            schema: "aesir.governance.infraction.v1",
            infraction_id: `feneris-refusal-${receipt.runId}`,
            scope: "trunk",
            rule_id: ruleId,
            severity,
            status: "open",
            detected_by: { actor_id: "feneris", method: "refusal" },
            timestamps: { detected_at: new Date().toISOString() },
            evidence: [evidenceFor(receipt, refusal)],
            feneris_assessment: { score, origin_point: origin, rationale },
            notes: `${capability} was refused (${refusal.code}: ${refusal.reason}). Receipt: ${receipt.runId}. While this is open, the same refusal of this command adds no new infraction; the audit ledger has each one.`,
        };
        appendInfraction(repoRoot, infraction, { writeEnabled });
        return undefined;
    } catch (err) {
        return err instanceof Error ? err.message : String(err);
    }
}

function evidenceFor(receipt: Refused["receipt"], refusal: Refused["refusal"]) {
    try {
        const bytes = fs.readFileSync(path.join(receipt.dirPath, "governance.json"), "utf8");
        return { ref: `receipt:${receipt.runId}/governance.json`, sha256: sha256Hex(bytes), kind: "receipt" };
    } catch {
        // The receipt broke: the refusal itself is the evidence left.
        return { ref: `refusal:${receipt.runId}`, sha256: sha256Hex(stableStringify(refusal)), kind: "refusal" };
    }
}
