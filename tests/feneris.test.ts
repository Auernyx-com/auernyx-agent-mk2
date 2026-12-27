import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { infractionStorePath, runSentinelScan, appendInfraction, readOpenInfractions, hasCriticalOpenInfractions } from "../core/feneris";
import { recordHilDisposition } from "../core/monday";
import { activateJudgment, ensureGenesisRecord } from "../core/provenance";
import { reportedFailure } from "../core/reportedFailure";
import { writeGovernanceLock } from "../core/governanceLock";

// First test coverage for feneris.ts — the sentinel scan's individual
// checkXxx functions aren't exported, so they're exercised indirectly
// through runSentinelScan's aggregate result, matching how every real
// caller (governanceSelfTest and others) actually uses this module.
//
// Found and fixed a real detection gap while writing these: a MISSING
// config/allowlist.json raised zero allowlist-related infractions — only
// an existing-but-empty allowlist was caught. Verified directly: a fresh
// repo with no allowlist.json at all produced only the unrelated fresh-
// system infractions (receipt store missing, genesis missing), nothing
// about the allowlist itself, despite "nothing can execute" being exactly
// what this check exists to catch and a missing/corrupted file being at
// least as suspicious as an empty one.

function makeInitializedRepoRoot(): string {
  // "Initialized" here means: has a genesis record and a real allowlist —
  // the baseline state where only the specific condition under test should
  // raise an infraction, not every fresh-system signal at once.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mk2-feneris-test-"));
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "test-project" }));
  fs.mkdirSync(path.join(dir, "config"), { recursive: true });
  fs.writeFileSync(path.join(dir, "config", "allowlist.json"), JSON.stringify({ allowedCapabilities: ["scanRepo"] }));
  // Sealed last: editing the allowlist after the seal is itself a finding.
  ensureGenesisRecord(dir, { writeEnabled: true });
  // An existing (even if empty) receipts dir avoids the always-fires
  // FENERIS.RECEIPT.STORE_MISSING info infraction that a truly fresh repo
  // would raise — "initialized" here means "has run before," not "never
  // touched," so this baseline isolates whichever specific condition a test
  // actually cares about.
  fs.mkdirSync(path.join(dir, ".auernyx", "receipts"), { recursive: true });
  return dir;
}

function ruleIds(repoRoot: string): string[] {
  return runSentinelScan(repoRoot, "test-session").infractions.map((i) => i.rule_id);
}

test("a fully initialized, healthy repo raises no infractions", () => {
  const report = runSentinelScan(makeInitializedRepoRoot(), "s1");
  assert.equal(report.infractions_raised, 0);
  assert.ok(report.summary.includes("No infractions"));
});

test("a missing allowlist.json is now caught (the fix)", () => {
  const repoRoot = makeInitializedRepoRoot();
  fs.unlinkSync(path.join(repoRoot, "config", "allowlist.json"));
  assert.ok(ruleIds(repoRoot).includes("FENERIS.ALLOWLIST.EMPTY"));
});

test("an unparseable allowlist.json is also caught", () => {
  const repoRoot = makeInitializedRepoRoot();
  fs.writeFileSync(path.join(repoRoot, "config", "allowlist.json"), "{not valid json");
  assert.ok(ruleIds(repoRoot).includes("FENERIS.ALLOWLIST.EMPTY"));
});

test("an allowlist.json with a non-array allowedCapabilities is also caught", () => {
  const repoRoot = makeInitializedRepoRoot();
  fs.writeFileSync(path.join(repoRoot, "config", "allowlist.json"), JSON.stringify({ allowedCapabilities: "not-an-array" }));
  assert.ok(ruleIds(repoRoot).includes("FENERIS.ALLOWLIST.EMPTY"));
});

test("an allowlist.json with real entries raises nothing", () => {
  const repoRoot = makeInitializedRepoRoot(); // already has one real entry
  assert.ok(!ruleIds(repoRoot).includes("FENERIS.ALLOWLIST.EMPTY"));
});

test("a missing genesis record is caught as critical", () => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mk2-feneris-test-"));
  fs.writeFileSync(path.join(repoRoot, "package.json"), JSON.stringify({ name: "x" }));
  fs.mkdirSync(path.join(repoRoot, "config"), { recursive: true });
  fs.writeFileSync(path.join(repoRoot, "config", "allowlist.json"), JSON.stringify({ allowedCapabilities: ["scanRepo"] }));
  // Deliberately no ensureGenesisRecord call.

  const report = runSentinelScan(repoRoot, "s1");
  const genesis = report.infractions.find((i) => i.rule_id === "FENERIS.PROVENANCE.GENESIS_MISSING");
  assert.ok(genesis);
  assert.equal(genesis!.severity, "critical");
});

test("a governance lock with a legible reason raises a lower-severity warning than one without", () => {
  const repoRootWithReason = makeInitializedRepoRoot();
  writeGovernanceLock(repoRootWithReason, { locked: true, reason: "scheduled maintenance" });
  const withReason = runSentinelScan(repoRootWithReason, "s1").infractions.find((i) =>
    i.rule_id.startsWith("FENERIS.LOCK")
  );
  assert.equal(withReason?.rule_id, "FENERIS.LOCK.ACTIVE_KNOWN_REASON");
  assert.equal(withReason?.severity, "warn");

  const repoRootNoReason = makeInitializedRepoRoot();
  writeGovernanceLock(repoRootNoReason, { locked: true, reason: "" });
  const noReason = runSentinelScan(repoRootNoReason, "s1").infractions.find((i) => i.rule_id.startsWith("FENERIS.LOCK"));
  assert.equal(noReason?.rule_id, "FENERIS.LOCK.ACTIVE_UNKNOWN_REASON");
  assert.equal(noReason?.severity, "error");
});

test("an unlocked governance lock raises nothing", () => {
  const repoRoot = makeInitializedRepoRoot();
  assert.ok(!ruleIds(repoRoot).some((r) => r.startsWith("FENERIS.LOCK")));
});

test("a fresh repo with no receipts dir at all raises a low-severity info infraction", () => {
  const repoRoot = makeInitializedRepoRoot();
  fs.rmSync(path.join(repoRoot, ".auernyx", "receipts"), { recursive: true, force: true });
  const receiptInfraction = runSentinelScan(repoRoot, "s1").infractions.find(
    (i) => i.rule_id === "FENERIS.RECEIPT.STORE_MISSING"
  );
  assert.ok(receiptInfraction);
  assert.equal(receiptInfraction!.severity, "info");
});

let _receiptRunCounter = 0;
function makeReceiptRun(repoRoot: string, ageMs: number, complete: boolean): void {
  // A counter suffix keeps each call's directory name unique even when
  // several calls land in the same millisecond (routine when called this
  // fast, synchronously, in a test) — a shared "-fake" suffix collided
  // directory names together, silently merging what were meant to be
  // several distinct runs into one.
  const runId = `${Date.now() - ageMs}-fake${_receiptRunCounter++}`;
  const dir = path.join(repoRoot, ".auernyx", "receipts", runId);
  fs.mkdirSync(dir, { recursive: true });
  if (complete) fs.writeFileSync(path.join(dir, "final.json"), "{}");
}

test("incomplete receipt runs (older than the in-progress exclusion window) are flagged", () => {
  const repoRoot = makeInitializedRepoRoot();
  makeReceiptRun(repoRoot, 10_000, true);
  makeReceiptRun(repoRoot, 10_000, false);
  makeReceiptRun(repoRoot, 10_000, false);
  makeReceiptRun(repoRoot, 10_000, false);

  const infraction = runSentinelScan(repoRoot, "s1").infractions.find((i) => i.rule_id === "FENERIS.RECEIPT.INCOMPLETE");
  assert.ok(infraction);
  assert.equal(infraction!.severity, "error"); // 3+ incomplete
});

test("a currently in-progress run (within the exclusion window) is not counted as incomplete", () => {
  const repoRoot = makeInitializedRepoRoot();
  makeReceiptRun(repoRoot, 500, false); // too recent — excluded, mirrors the running-right-now scan itself
  assert.ok(!ruleIds(repoRoot).includes("FENERIS.RECEIPT.INCOMPLETE"));
});

test("appendInfraction persists a record and readOpenInfractions returns only open ones", () => {
  const repoRoot = makeInitializedRepoRoot();
  const report = runSentinelScan(repoRoot, "s1"); // healthy repo, appends nothing
  assert.equal(readOpenInfractions(repoRoot).length, 0);

  appendInfraction(repoRoot, {
    schema: "aesir.governance.infraction.v1",
    infraction_id: "manual-1",
    scope: "trunk",
    rule_id: "TEST.MANUAL",
    severity: "critical",
    status: "open",
    detected_by: { actor_id: "feneris", method: "sentinel_scan" },
    timestamps: { detected_at: new Date().toISOString() },
    evidence: [],
    feneris_assessment: { score: { scope: 1, severity: 1, sensitivity: 1, blast_radius: 1 }, origin_point: "x", rationale: "x" },
  });
  appendInfraction(repoRoot, {
    schema: "aesir.governance.infraction.v1",
    infraction_id: "manual-2",
    scope: "trunk",
    rule_id: "TEST.MANUAL_CLOSED",
    severity: "warn",
    status: "closed",
    detected_by: { actor_id: "feneris", method: "sentinel_scan" },
    timestamps: { detected_at: new Date().toISOString() },
    evidence: [],
    feneris_assessment: { score: { scope: 1, severity: 1, sensitivity: 1, blast_radius: 1 }, origin_point: "x", rationale: "x" },
  });

  const open = readOpenInfractions(repoRoot);
  assert.equal(open.length, 1);
  assert.equal(open[0].infraction_id, "manual-1");
  assert.equal(hasCriticalOpenInfractions(repoRoot), true);
  void report;
});

test("hasCriticalOpenInfractions is false when only non-critical/error infractions are open", () => {
  const repoRoot = makeInitializedRepoRoot();
  appendInfraction(repoRoot, {
    schema: "aesir.governance.infraction.v1",
    infraction_id: "manual-warn",
    scope: "trunk",
    rule_id: "TEST.WARN",
    severity: "warn",
    status: "open",
    detected_by: { actor_id: "feneris", method: "sentinel_scan" },
    timestamps: { detected_at: new Date().toISOString() },
    evidence: [],
    feneris_assessment: { score: { scope: 1, severity: 1, sensitivity: 1, blast_radius: 1 }, origin_point: "x", rationale: "x" },
  });
  assert.equal(hasCriticalOpenInfractions(repoRoot), false);
});

const review = (root: string, infraction_id: string) =>
  recordHilDisposition(root, { infraction_id, decision: "closed", rationale: "r", assessed_by: "t" });

test("a lasting problem is one open infraction, and every scan still names it", () => {
  const root = makeInitializedRepoRoot();
  writeGovernanceLock(root, { locked: true, reason: "maintenance" });
  const first = runSentinelScan(root, "s1");
  assert.deepEqual([first.infractions_raised, first.already_open], [1, 0]);

  const second = runSentinelScan(root, "s2");
  assert.deepEqual([second.infractions_raised, second.already_open], [0, 1]);
  assert.equal(second.infractions[0].infraction_id, first.infractions[0].infraction_id, "the ID that is up for review");
  assert.match(second.summary, /1 problem\(s\) found.*0 new, 1 already open/);
  assert.equal(readOpenInfractions(root).length, 1);
});

test("a problem that changed, or is still there after its review, is raised again", () => {
  const root = makeInitializedRepoRoot();
  const raised = () => runSentinelScan(root, "s").infractions_raised;
  writeGovernanceLock(root, { locked: true, reason: "maintenance" });
  const { infraction_id } = runSentinelScan(root, "s").infractions[0];
  writeGovernanceLock(root, { locked: true, reason: "another reason" });
  assert.equal(raised(), 1, "another reason");
  assert.equal(raised(), 0);

  review(root, infraction_id);
  writeGovernanceLock(root, { locked: true, reason: "maintenance" });
  assert.equal(raised(), 1, "came back after its review");
  assert.equal(raised(), 0);
});

test("Obsidian's Judgment for another cause is a new infraction", () => {
  const root = makeInitializedRepoRoot();
  const judgment = (reason: string) => activateJudgment(root, { ok: false, code: "genesis_parse_error", reason });
  const raised = () => runSentinelScan(root, "s").infractions_raised;
  judgment("one");
  assert.equal(raised(), 1);
  judgment("one"); // a later run writes the marker again, with a new time
  assert.equal(raised(), 0);
  judgment("two");
  assert.equal(raised(), 1);
});

test("with a damaged infraction log the scan names the problems, saves nothing and says so", () => {
  const root = makeInitializedRepoRoot();
  writeGovernanceLock(root, { locked: true, reason: "maintenance" });
  runSentinelScan(root, "s1");
  fs.appendFileSync(infractionStorePath(root), '{"half');
  const before = fs.readFileSync(infractionStorePath(root), "utf8");

  const report = runSentinelScan(root, "s2");
  assert.equal(report.infractions.length, 1);
  assert.equal(report.infractions_raised, 0);
  assert.match(report.log_problem ?? "", /damaged at line 2/);
  assert.match(report.summary, /1 problem\(s\) found.*Nothing was saved/);
  assert.match(reportedFailure([{ output: report }]) ?? "", /Nothing was saved/, "the clients don't show it as a normal run");
  assert.equal(fs.readFileSync(infractionStorePath(root), "utf8"), before);
});

// getGetTrulyOpenInfractions is covered in monday.test.ts. These cover a
// separate real bug found via an independent review pass, then verified
// directly: appendInfraction's own disk write was completely unconditional
// — no writeEnabled gate at all — so fenerisPrep (tiered readOnly:true,
// which is why the router's own write_disabled gate never applies to it)
// wrote to disk even with writeEnabled:false explicitly set, the documented
// "read-only by default" global switch. core/ledger.ts, this system's own
// primary audit-trail mechanism, already gates whether an audit record
// persists on this same flag — Feneris's infraction log is the same kind
// of write and should follow the same rule.

test("(the fix) appendInfraction is a no-op when writeEnabled:false, and writes normally when true or omitted", () => {
  const blocked = makeInitializedRepoRoot();
  appendInfraction(blocked, {
    schema: "aesir.governance.infraction.v1",
    infraction_id: "should-not-persist",
    scope: "trunk",
    rule_id: "TEST.BLOCKED",
    severity: "warn",
    status: "open",
    detected_by: { actor_id: "feneris", method: "sentinel_scan" },
    timestamps: { detected_at: new Date().toISOString() },
    evidence: [],
    feneris_assessment: { score: { scope: 1, severity: 1, sensitivity: 1, blast_radius: 1 }, origin_point: "x", rationale: "x" },
  }, { writeEnabled: false });
  assert.deepEqual(readOpenInfractions(blocked), []);

  const allowedExplicit = makeInitializedRepoRoot();
  appendInfraction(allowedExplicit, {
    schema: "aesir.governance.infraction.v1",
    infraction_id: "should-persist-explicit",
    scope: "trunk",
    rule_id: "TEST.ALLOWED",
    severity: "warn",
    status: "open",
    detected_by: { actor_id: "feneris", method: "sentinel_scan" },
    timestamps: { detected_at: new Date().toISOString() },
    evidence: [],
    feneris_assessment: { score: { scope: 1, severity: 1, sensitivity: 1, blast_radius: 1 }, origin_point: "x", rationale: "x" },
  }, { writeEnabled: true });
  assert.equal(readOpenInfractions(allowedExplicit).length, 1);

  const allowedDefault = makeInitializedRepoRoot();
  appendInfraction(allowedDefault, {
    schema: "aesir.governance.infraction.v1",
    infraction_id: "should-persist-default",
    scope: "trunk",
    rule_id: "TEST.ALLOWED",
    severity: "warn",
    status: "open",
    detected_by: { actor_id: "feneris", method: "sentinel_scan" },
    timestamps: { detected_at: new Date().toISOString() },
    evidence: [],
    feneris_assessment: { score: { scope: 1, severity: 1, sensitivity: 1, blast_radius: 1 }, origin_point: "x", rationale: "x" },
  }); // no options at all — must default to writing, for every existing caller's sake
  assert.equal(readOpenInfractions(allowedDefault).length, 1);
});

test("(the fix) runSentinelScan threads writeEnabled through to every infraction it raises", () => {
  const repoRoot = makeInitializedRepoRoot();
  writeGovernanceLock(repoRoot, { locked: true, reason: "ongoing maintenance" });

  const report = runSentinelScan(repoRoot, "s1", { writeEnabled: false });
  // The scan still *reports* what it found — this is about persistence, not detection.
  assert.ok(report.infractions.length > 0);
  assert.deepEqual(readOpenInfractions(repoRoot), []);

  runSentinelScan(repoRoot, "s2", { writeEnabled: true });
  assert.ok(readOpenInfractions(repoRoot).length > 0);
});
