import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "fs";
import * as path from "path";
import { execFile } from "child_process";
import { promisify } from "util";
import { governanceSelfTest } from "../capabilities/governanceSelfTest";
import { governanceUnlock } from "../capabilities/governanceUnlock";
import { memoryCheck } from "../capabilities/memoryCheck";
import { mondayInfractionReview } from "../capabilities/mondayInfractionReview";
import { mondayOnboarding } from "../capabilities/mondayOnboarding";
import { mondayTier2Review } from "../capabilities/mondayTier2Review";
import { provenanceReseal } from "../capabilities/provenanceReseal";
import { baselinePre } from "../capabilities/baselinePre";
import { rollbackKnownGood } from "../capabilities/rollbackKnownGood";
import { proposeFixes } from "../capabilities/proposeFixes";
import { readOpenInfractions, runSentinelScan } from "../core/feneris";
import { gitStatusPorcelain } from "../core/git";
import { governanceLockPath, readGovernanceLock, writeGovernanceLock } from "../core/governanceLock";
import { getKintsugiPolicy, recordRefusal, snapshotPolicyAndActivate, verifyKintsugiIntegrity } from "../core/kintsugi/memory";
import { isBeforeAnyChange } from "../core/governanceRefusal";
import { listKnownGood } from "../core/knownGood";
import { Ledger } from "../core/ledger";
import { createPolicy } from "../core/policy";
import { ensureGenesisRecord } from "../core/provenance";
import { createRouter } from "../core/router";
import { runLifecycle } from "../core/runLifecycle";
import { activePolicyPath, handEditPolicy, seedPolicy } from "./helpers/kintsugiPolicy";
import { httpRequest, makeGitRepoRoot, makeServerRepoRoot, startTestDaemon } from "./helpers/testDaemon";

// Files that say whether Mk2 may act. Damaged, deleted, edited or unanswered
// must read as closed, never as "all fine".

process.env.AUERNYX_WRITE_ENABLED = "1";

const CAPS = ["memoryCheck", "governanceUnlock", "scanRepo", "searchDocPreview", "searchDocApply", "docker"];
const typed = { approvedBy: "human" as const, at: new Date().toISOString(), reason: "test", identity: "Test Approver", confirm: "APPLY" as const };

function sealedRepo(): string {
  const root = makeServerRepoRoot(CAPS);
  fs.writeFileSync(path.join(root, "config", "auernyx.config.json"), JSON.stringify({ governance: { approverIdentity: "Test Approver" } }));
  assert.equal(ensureGenesisRecord(root, { writeEnabled: true }).created, true);
  return root;
}

const ctx = (repoRoot: string) => ({ repoRoot, sessionId: "test", approval: typed, execution: { planId: "p", stepId: "s" } }) as any;

function runCap(root: string, capability: string) {
  const stubs = Object.fromEntries(CAPS.map((c) => [c, async () => "ran"]));
  return createRouter(createPolicy(root), stubs as any).run(capability as any, ctx(root), undefined, typed);
}

const historyDir = (root: string) => path.join(path.dirname(activePolicyPath(root)), "history");
const approvedChange = (root: string, suggestionId: string) => proposeFixes(ctx(root), { apply: true, suggestionId });

// ─── Governance lock ────────────────────────────────────────────────────────

test("a sealed install starts unlocked, at WITHIN_TOLERANCE, with both files on disk", async () => {
  const root = sealedRepo();
  assert.deepEqual(JSON.parse(fs.readFileSync(governanceLockPath(root), "utf8")), { locked: false });
  assert.equal(fs.existsSync(activePolicyPath(root)), true);
  assert.equal(getKintsugiPolicy(root).riskTolerance, "WITHIN_TOLERANCE");
  assert.equal(await runCap(root, "searchDocApply"), "ran");
});

for (const content of ["{}", "[]", "null", "", '{"locked":"false"}', "{ not json"]) {
  test(`a lock file holding ${JSON.stringify(content)} is locked, and unlock clears it`, async () => {
    const root = sealedRepo();
    fs.writeFileSync(governanceLockPath(root), content);
    await assert.rejects(() => runCap(root, "searchDocApply"), /governance_locked: The lock file is damaged/);
    assert.equal(((await governanceUnlock(ctx(root))) as any).ok, true);
    assert.equal(await runCap(root, "searchDocApply"), "ran");
  });
}

test("a deleted lock file on a sealed install is locked, also with genesis deleted", async () => {
  const root = sealedRepo();
  fs.rmSync(governanceLockPath(root));
  await assert.rejects(() => runCap(root, "scanRepo"), /governance_locked: The lock file is missing/);
  fs.rmSync(path.join(root, ".auernyx", "provenance", "genesis.json"));
  assert.equal(readGovernanceLock(root).locked, true);
});

test("an install that was never sealed has no lock file and is not locked", () => {
  assert.deepEqual(readGovernanceLock(makeServerRepoRoot()), { locked: false });
});

test("sealing leaves a lock that is already on in place", () => {
  const root = makeServerRepoRoot();
  writeGovernanceLock(root, { locked: true, reason: "earlier" });
  ensureGenesisRecord(root, { writeEnabled: true });
  assert.equal(readGovernanceLock(root).reason, "earlier");
});

// ─── Kintsugi policy ────────────────────────────────────────────────────────

const breakPolicy: Record<string, (root: string) => void> = {
  "damaged": (root) => handEditPolicy(root, "{ not json"),
  "not an object": (root) => handEditPolicy(root, "[]"),
  "empty object": (root) => handEditPolicy(root, "{}"),
  "deleted": (root) => fs.rmSync(activePolicyPath(root)),
  "deleted with the whole Kintsugi folder": (root) => fs.rmSync(path.join(root, ".auernyx", "kintsugi"), { recursive: true }),
  "edited by hand": (root) => handEditPolicy(root, { ...getKintsugiPolicy(root), riskTolerance: "CONTROLLED" }),
};

for (const [what, breakIt] of Object.entries(breakPolicy)) {
  test(`policy ${what}: FAILED_CLOSED, reported, not quietly recreated, and unlock repairs it`, async () => {
    const root = sealedRepo();
    breakIt(root);

    await assert.rejects(() => runCap(root, "scanRepo"), /kintsugi_failed_closed/);
    const check = (await memoryCheck(ctx(root))) as any; // writes are on, so this is where it used to be recreated
    assert.equal(check.kintsugi.ok, false);
    await assert.rejects(() => runCap(root, "docker"), /kintsugi_failed_closed/);

    assert.equal(((await governanceUnlock({ ...ctx(root), approval: { ...typed, confirm: undefined } })) as any).error, "HIL_REQUIRED");
    const result = (await governanceUnlock(ctx(root))) as any;
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.ok(result.policyRepaired);
    assert.equal(getKintsugiPolicy(root).riskTolerance, "WITHIN_TOLERANCE");
    assert.deepEqual((await verifyKintsugiIntegrity(root)).warnings, []);
    assert.equal(await runCap(root, "scanRepo"), "ran");
  });
}

test("FAILED_CLOSED survives damage to the policy file", async () => {
  const root = sealedRepo();
  await approvedChange(root, "enter-failed-closed");
  handEditPolicy(root, "garbage");
  await assert.rejects(() => runCap(root, "scanRepo"), /kintsugi_failed_closed/);
});

test("an older, looser approved policy put back is refused, and unlock restores the last approved one", async () => {
  const root = sealedRepo();
  await approvedChange(root, "enable-riskTolerance-controlled");
  const looser = fs.readFileSync(activePolicyPath(root), "utf8");
  await approvedChange(root, "enable-strictPreflightForArtifactWrites");
  handEditPolicy(root, looser);

  await assert.rejects(() => runCap(root, "docker"), /kintsugi_failed_closed/);
  assert.equal(((await governanceUnlock(ctx(root))) as any).ok, true);
  const after = getKintsugiPolicy(root);
  assert.equal(after.strictPreflightForArtifactWrites, true, "the last approved setting is kept");
  assert.equal(after.riskTolerance, "WITHIN_TOLERANCE");
});

test("a policy with a snapshot but no approval record fails the self-test, and unlock repairs it", async () => {
  const root = sealedRepo();
  await approvedChange(root, "enable-strictPreflightForArtifactWrites");
  seedPolicy(root, { riskTolerance: "CONTROLLED" }, { recorded: false });

  const selfTest = (await governanceSelfTest(ctx(root))) as any;
  assert.equal(selfTest.ok, false);
  assert.match(selfTest.lock.reason, /Policy change without a record/);
  const refused = (await governanceUnlock(ctx(root))) as any;
  assert.equal(refused.error, "KINTSUGI_RECORDS_LOST");
  const result = (await governanceUnlock(ctx(root), refused.confirm)) as any;
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(getKintsugiPolicy(root).riskTolerance, "WITHIN_TOLERANCE");
  assert.equal(getKintsugiPolicy(root).strictPreflightForArtifactWrites, true);
  assert.equal(((await governanceSelfTest(ctx(root))) as any).ok, true);
  assert.deepEqual(readOpenInfractions(root).map((i) => i.rule_id), ["FENERIS.KINTSUGI.POLICY_NOT_RECORDED"]);
});

test("unlock never repairs over a damaged record chain nobody accepted", async () => {
  const root = sealedRepo();
  await recordRefusal(root, { system: "t", requested_action: "a", refusal_reason: "HIL_REQUIRED", policy_refs: [], risk_level: "LOW", what_would_be_required: "x" });
  const records = path.join(root, ".auernyx", "kintsugi", "ledger", "records");
  const file = path.join(records, fs.readdirSync(records)[0]);
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace('"system":"t"', '"system":"u"'));
  handEditPolicy(root, "garbage");
  assert.equal(((await governanceUnlock(ctx(root))) as any).error, "KINTSUGI_RECORDS_LOST");
  await assert.rejects(() => runCap(root, "scanRepo"), /kintsugi_failed_closed/);
});

test("approved changes still count when they fall in one millisecond or the clock goes back", async (t) => {
  const root = sealedRepo();
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now: now - 3_600_000 });
  await approvedChange(root, "enable-riskTolerance-controlled");
  assert.equal(getKintsugiPolicy(root).riskTolerance, "CONTROLLED");
  await approvedChange(root, "enable-strictPreflightForArtifactWrites");
  assert.equal(getKintsugiPolicy(root).strictPreflightForArtifactWrites, true);
  assert.equal(getKintsugiPolicy(root).riskTolerance, "CONTROLLED");
});

test("enter-failed-closed is recorded, needs no typed APPLY, and isn't offered when already closed", async () => {
  const root = sealedRepo();
  const plain = { ...ctx(root), approval: { ...typed, confirm: undefined } };
  assert.equal(((await proposeFixes(plain, { apply: true, suggestionId: "enter-failed-closed" })) as any).ok, true);
  assert.equal(getKintsugiPolicy(root).riskTolerance, "FAILED_CLOSED");
  assert.deepEqual((await verifyKintsugiIntegrity(root)).warnings, []);
  const offered = ((await proposeFixes(ctx(root))) as any).suggestions.map((s: any) => s.id);
  assert.equal(offered.includes("enter-failed-closed"), false);
});

for (const [what, rule] of [["damaged", "UNREADABLE"], ["deleted", "UNREADABLE"], ["edited by hand", "NOT_RECORDED"]]) {
  test(`Feneris raises an infraction when the policy is ${what}`, () => {
    const root = sealedRepo();
    breakPolicy[what](root);
    const rules = runSentinelScan(root, "test").infractions.map((i) => i.rule_id);
    assert.ok(rules.includes(`FENERIS.KINTSUGI.POLICY_${rule}`), rules.join(", "));
  });
}

test("memory reports a riskTolerance left in the config", async () => {
  const root = makeServerRepoRoot();
  fs.writeFileSync(path.join(root, "config", "auernyx.config.json"), JSON.stringify({ governance: { riskTolerance: "FAILED_CLOSED" } }));
  assert.match(((await memoryCheck(ctx(root))) as any).config.ignoredSettings[0], /does nothing/);
});

// ─── The ways out stay open ─────────────────────────────────────────────────

test("a config change can be re-sealed while the policy is broken; FAILED_CLOSED stays for unlock", async () => {
  const root = sealedRepo();
  handEditPolicy(root, "garbage");
  fs.writeFileSync(path.join(root, "config", "auernyx.config.json"), JSON.stringify({ governance: { approverIdentity: "Test Approver" }, writeEnabled: true }));
  const preview = (await provenanceReseal(ctx(root), {})) as any;
  const sealed = (await provenanceReseal(ctx(root), { apply: true, governanceHash: preview.confirm.governanceHash })) as any;
  assert.equal(sealed.ok, true, JSON.stringify(sealed));
  await assert.rejects(() => runCap(root, "scanRepo"), /kintsugi_failed_closed.*damaged.*governanceUnlock/);
  assert.equal(((await governanceUnlock(ctx(root))) as any).ok, true);
});

test("a clock set back between two records is reported but doesn't block unlock", async (t) => {
  const root = sealedRepo();
  const refusal = { system: "t", requested_action: "a", refusal_reason: "HIL_REQUIRED" as const, policy_refs: [], risk_level: "LOW" as const, what_would_be_required: "x" };
  await recordRefusal(root, refusal);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() - 3_600_000 });
  await recordRefusal(root, refusal);
  const integrity = await verifyKintsugiIntegrity(root);
  assert.equal(integrity.ok, true);
  assert.match(integrity.warnings[0], /Timestamp out of order/);
  writeGovernanceLock(root, { locked: true, reason: "test" });
  assert.equal(((await governanceUnlock(ctx(root))) as any).ok, true);
});

test("a rollback to the same policy leaves the records intact", async () => {
  const root = sealedRepo();
  const { entry } = (await baselinePre(ctx(root))) as any;
  assert.equal(((await rollbackKnownGood(ctx(root), { action: "restore", kgsId: entry.kgsId })) as any).kgsId, entry.kgsId);
  assert.deepEqual((await verifyKintsugiIntegrity(root)).warnings, []);
});

test("unlock puts a tampered policy in the infraction log when it repairs it", async () => {
  const root = sealedRepo();
  breakPolicy["edited by hand"](root);
  await governanceUnlock(ctx(root));
  const [infraction] = readOpenInfractions(root);
  await withHealth(root, async (health) => {
    assert.equal((await health()).tree.branch.critical_error_infractions, 1);
    await mondayInfractionReview(ctx(root), { dispositions: [{ infraction_id: infraction.infraction_id, decision: "closed", rationale: "test" }] });
    assert.equal((await health()).tree.branch.critical_error_infractions, 0, "a reviewed one no longer counts");
  });
  assert.deepEqual(readOpenInfractions(root).map((i) => i.rule_id), ["FENERIS.KINTSUGI.POLICY_NOT_RECORDED"]);
});

test("a policy change that can't be written leaves the old policy in force", async (t) => {
  const root = sealedRepo();
  const write = fs.writeFileSync;
  t.mock.method(require("fs"), "writeFileSync", (p: any, data: any, o: any) => {
    if (!String(p).includes("history")) return write(p, data, o);
    write(p, String(data).slice(0, 20), o); // disk full halfway
    throw new Error("ENOSPC");
  });
  await assert.rejects(() => approvedChange(root, "enable-riskTolerance-controlled"), /ENOSPC/);
  t.mock.restoreAll();
  assert.equal(await runCap(root, "scanRepo"), "ran");
  assert.deepEqual((await verifyKintsugiIntegrity(root)).warnings, []);
});

test("deleting .auernyx doesn't undo FAILED_CLOSED while the audit ledger is there", async () => {
  const root = sealedRepo();
  fs.writeFileSync(path.join(root, "logs", "ledger.ndjson"), "{}\n");
  fs.rmSync(path.join(root, ".auernyx"), { recursive: true });
  await assert.rejects(() => runCap(root, "scanRepo"), /kintsugi_failed_closed/);
});

test("a policy change whose active file can't be replaced leaves the old policy in force", async (t) => {
  const root = sealedRepo();
  const rename = fs.renameSync;
  t.mock.method(require("fs"), "renameSync", (from: any, to: any) => {
    if (String(to).endsWith("active.policy.json")) throw new Error("EPERM");
    rename(from, to);
  });
  await assert.rejects(() => approvedChange(root, "enable-riskTolerance-controlled"), /EPERM/);
  t.mock.restoreAll();
  assert.equal(await runCap(root, "scanRepo"), "ran");
  assert.equal(fs.readdirSync(historyDir(root)).length, 1);
});

test("policy changes from several processes at once: none is undone, a stale lock included", async () => {
  const root = sealedRepo();
  const lock = path.join(path.dirname(activePolicyPath(root)), ".policy.lock");
  fs.writeFileSync(lock, "crashed");
  fs.utimesSync(lock, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  const memory = path.join(__dirname, "..", "core", "kintsugi", "memory.js");
  // Each adds 1 to the same setting 15 times, trying again when told it changed.
  const code = `const m = require(${JSON.stringify(memory)}); (async () => { for (let done = 0; done < 15;) {
    const p = m.getKintsugiPolicy(process.argv[1]);
    try { await m.snapshotPolicyAndActivate(process.argv[1], { ...p, rollbackMaxDepth: p.rollbackMaxDepth + 1 },
      { suggestionId: "t", reason: "t", approvedBy: "t", riskLevel: "CONTROLLED", blastRadius: [] }, p); done++; }
    catch (e) { if (!/kintsugi_policy_changed/.test(e.message)) throw e; } } })();`;
  const before = getKintsugiPolicy(root).rollbackMaxDepth;
  await Promise.all([1, 2, 3, 4].map(() => promisify(execFile)(process.execPath, ["-e", code, root])));
  assert.equal(getKintsugiPolicy(root).rollbackMaxDepth, before + 60);
  assert.equal(await runCap(root, "scanRepo"), "ran");
  assert.deepEqual(fs.readdirSync(path.dirname(lock)).sort(), ["active.policy.json", "history"]);
});

test("a change based on an old policy can't undo FAILED_CLOSED", async () => {
  const root = sealedRepo();
  const old = getKintsugiPolicy(root);
  await approvedChange(root, "enter-failed-closed");
  const meta = { suggestionId: "t", reason: "t", approvedBy: "t", riskLevel: "CONTROLLED" as const, blastRadius: [] };
  await assert.rejects(() => snapshotPolicyAndActivate(root, old, meta, old), /kintsugi_policy_changed/);
  assert.equal(getKintsugiPolicy(root).riskTolerance, "FAILED_CLOSED");
});

test("a baseline refused because the policy changed meanwhile leaves nothing behind and says so", async (t) => {
  const root = sealedRepo();
  const write = fs.writeFileSync;
  let raced = false;
  t.mock.method(require("fs"), "writeFileSync", (p: any, data: any, o: any) => {
    if (!raced && String(p).endsWith(".policy.lock")) {
      raced = true; // another process gets in just before our lock
      seedPolicy(root, { rollbackMaxDepth: 99 });
    }
    return write(p, data, o);
  });
  const err = await baselinePre(ctx(root)).then(() => undefined, (e) => e);
  t.mock.restoreAll();
  assert.match(err?.message, /kintsugi_policy_changed/);
  assert.equal(isBeforeAnyChange(err), true);
  assert.deepEqual(listKnownGood(root), []);
});

test("logs/ deleted while a daemon runs: the ledger restarts, says so, and unlock keeps working", async () => {
  const root = sealedRepo();
  const ledger = new Ledger(root, { writeEnabled: true });
  ledger.append("s", "before");
  fs.rmSync(path.join(root, "logs"), { recursive: true });
  for (let i = 0; i < 2; i++) {
    assert.equal(((await governanceUnlock({ ...ctx(root), ledger })) as any).ok, true);
    ledger.append("s", "after");
    writeGovernanceLock(root, { locked: true, reason: "again" });
  }
  assert.match(fs.readFileSync(path.join(root, "logs", "ledger.ndjson"), "utf8").split("\n")[0], /ledger\.restarted.*lostLedgerLastHash/);
});

test("a damaged decision log is reported by /health and never stops the daemon", async () => {
  const root = sealedRepo();
  breakPolicy["edited by hand"](root);
  await governanceUnlock(ctx(root));
  const [{ infraction_id }] = readOpenInfractions(root);
  await mondayInfractionReview(ctx(root), { dispositions: [{ infraction_id, decision: "closed", rationale: "test" }] });
  const log = findFile(root, "dispositions.ndjson");
  fs.appendFileSync(log, 'null\n{"half');
  await withHealth(root, async (health) => {
    const { branch } = (await health()).tree;
    assert.equal(branch.tolerance, "OUT_OF_TOLERANCE");
    assert.match(branch.decision_log_problem, /damaged or edited at line 2, 3/);
    assert.equal(branch.critical_error_infractions, 0, "the intact decision still counts");
  });
});

function findFile(dir: string, name: string): string {
  return path.join(dir, (fs.readdirSync(dir, { recursive: true }) as string[]).find((f) => path.basename(f) === name)!);
}

test("a policy lock left by a crash is taken over", async () => {
  const root = sealedRepo();
  const lock = path.join(path.dirname(activePolicyPath(root)), ".policy.lock");
  for (const p of [lock, `${lock}.takeover`]) {
    fs.writeFileSync(p, "");
    fs.utimesSync(p, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  }
  await approvedChange(root, "enable-riskTolerance-controlled");
  assert.equal(getKintsugiPolicy(root).riskTolerance, "CONTROLLED");
});

test("a copy with another name in the policy history is not taken for the newest snapshot", async () => {
  const root = sealedRepo();
  const [first] = fs.readdirSync(historyDir(root));
  await approvedChange(root, "enable-riskTolerance-controlled");
  fs.copyFileSync(path.join(historyDir(root), first), path.join(historyDir(root), "backup.policy.json"));
  assert.equal(getKintsugiPolicy(root).riskTolerance, "CONTROLLED");
});

test("a damaged newest snapshot: the refusal names the file, and moving it out lets unlock work", async () => {
  const root = sealedRepo();
  await baselinePre(ctx(root));
  const newest = fs.readdirSync(historyDir(root)).sort().pop()!;
  fs.writeFileSync(path.join(historyDir(root), newest), "garbage");
  await assert.rejects(() => runCap(root, "scanRepo"), new RegExp(`snapshot is damaged .*${newest}.*move it out`));
  assert.equal(((await governanceUnlock(ctx(root))) as any).ok, false);
  fs.renameSync(path.join(historyDir(root), newest), path.join(root, "evidence.json"));
  assert.equal(((await governanceUnlock(ctx(root))) as any).ok ?? true, true);
  assert.equal(await runCap(root, "scanRepo"), "ran");
});

test("a policy that can't be written while sealing still seals, closed, and unlock repairs it", async () => {
  const root = makeServerRepoRoot(CAPS);
  fs.writeFileSync(path.join(root, "config", "auernyx.config.json"), JSON.stringify({ governance: { approverIdentity: "Test Approver" } }));
  fs.mkdirSync(path.join(root, ".auernyx"), { recursive: true });
  fs.writeFileSync(path.join(root, ".auernyx", "kintsugi"), "in the way");
  assert.equal(ensureGenesisRecord(root, { writeEnabled: true }).created, true);
  await assert.rejects(() => runCap(root, "scanRepo"), /kintsugi_failed_closed/);
  fs.rmSync(path.join(root, ".auernyx", "kintsugi"));
  assert.equal(((await governanceUnlock(ctx(root))) as any).ok, true);
  assert.equal(await runCap(root, "scanRepo"), "ran");
});

test("a provenance folder that can't be read counts as sealed", { skip: process.platform === "win32" || process.getuid?.() === 0 }, () => {
  const root = sealedRepo();
  const dir = path.join(root, ".auernyx", "provenance");
  fs.rmSync(path.join(root, "logs"), { recursive: true });
  fs.chmodSync(dir, 0);
  try {
    assert.equal(readGovernanceLock(root).locked, true);
  } finally {
    fs.chmodSync(dir, 0o755);
  }
});

// ─── Git ────────────────────────────────────────────────────────────────────

async function applyStep(root: string, allowDirty?: boolean) {
  let ran = false;
  const router = createRouter(createPolicy(root), { searchDocPreview: async () => ({}), searchDocApply: async () => { ran = true; return {}; } } as any);
  const result = (await runLifecycle({
    router, ctx: { repoRoot: root, sessionId: "test" } as any,
    intent: "search doc apply", input: { action: "add", docPath: "docs/x.md", title: "X" }, executeStepId: "step-2",
    stepApprovals: [{ ...typed, stepId: "step-2", apply: true, allowDirty, acknowledgedRollbackPointIds: ["rb-1"] }],
  } as any)) as any;
  return { ran, reason: result.refusal?.reason };
}

test("a write is refused when git can't answer, --allow-dirty included", async () => {
  const root = makeGitRepoRoot(["searchDocPreview", "searchDocApply"]);
  assert.deepEqual(await applyStep(root), { ran: true, reason: undefined });
  // The shipped config used to turn the check off with this setting.
  fs.writeFileSync(path.join(root, "config", "vscode-policy.json"), JSON.stringify({ git_rules: { require_repo_root_detection: false } }));
  fs.writeFileSync(path.join(root, ".git", "HEAD"), "broken");
  for (const allowDirty of [undefined, true]) {
    assert.deepEqual(await applyStep(root, allowDirty), { ran: false, reason: "preflight_git_unavailable" });
  }
});

test("git status kept out of the receipt still guards writes", async () => {
  const root = makeGitRepoRoot(["searchDocPreview", "searchDocApply"]);
  fs.writeFileSync(path.join(root, "config", "vscode-policy.json"), JSON.stringify({ git_rules: { capture_status_porcelain_pre: false } }));
  assert.deepEqual(await applyStep(root), { ran: false, reason: "preflight_git_dirty" });
  assert.deepEqual(await applyStep(root, true), { ran: true, reason: undefined });
});

test("a git status longer than 1 MiB is dirty, not unavailable", () => {
  const root = makeGitRepoRoot();
  const dir = path.join(root, "d");
  fs.mkdirSync(dir);
  for (let i = 0; i < 5000; i++) fs.writeFileSync(path.join(dir, `${"n".repeat(220)}${i}`), "");
  require("child_process").execFileSync("git", ["add", "-A"], { cwd: root });
  const status = gitStatusPorcelain(root);
  assert.equal(status.ok, true);
  assert.ok(status.porcelain!.length > 1024 * 1024);
});

// ─── What people are shown ──────────────────────────────────────────────────

async function withHealth(root: string, fn: (health: () => Promise<any>) => Promise<void>) {
  const daemon = await startTestDaemon(root, { writeEnabled: true });
  try {
    await fn(async () => (await httpRequest(daemon.port, "GET", "/health/detail")).json);
  } finally {
    daemon.close();
  }
}

test("/health shows the trunk out of tolerance in FAILED_CLOSED, with the reason", async () => {
  const root = sealedRepo();
  await withHealth(root, async (health) => {
    assert.equal((await health()).tree.trunk.tolerance, "WITHIN_TOLERANCE");

    await approvedChange(root, "enter-failed-closed");
    const closed = await health();
    assert.equal(closed.ok, false);
    assert.equal(closed.tree.trunk.tolerance, "OUT_OF_TOLERANCE");
    assert.equal(closed.tree.trunk.risk_tolerance, "FAILED_CLOSED");

    handEditPolicy(root, "garbage");
    assert.match((await health()).tree.trunk.policy_problem, /damaged/);
  });
});

for (const content of ["{ not json", "{}", '{"modules":[null]}']) {
  test(`a module registry holding ${content} is reported by health, onboarding and Tier 2 review`, async () => {
    const root = sealedRepo();
    fs.writeFileSync(path.join(root, "config", "module-registry.json"), content);

    await withHealth(root, async (health) => {
      const { branch } = (await health()).tree;
      assert.equal(branch.tolerance, "OUT_OF_TOLERANCE");
      assert.match(branch.module_registry_problem, /registry is damaged/);
    });
    assert.match(((await mondayTier2Review(ctx(root), { capability: "docker" })) as any).human_readable, /WARNING — The module registry is damaged/);
    const scope = { deployment_name: "d", vertical: "general", approver_identity: "a", environment: "dev" };
    const phase2 = (await mondayOnboarding(ctx(root), { phase: 2, scope })) as any;
    assert.equal(phase2.status, "awaiting_answers", JSON.stringify(phase2));
    assert.match(phase2.module_registry_problem, /registry is damaged/);
  });
}
