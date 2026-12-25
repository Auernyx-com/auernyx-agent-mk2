import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "fs";
import * as path from "path";
import { governanceSelfTest } from "../capabilities/governanceSelfTest";
import { governanceUnlock } from "../capabilities/governanceUnlock";
import { memoryCheck } from "../capabilities/memoryCheck";
import { mondayOnboarding } from "../capabilities/mondayOnboarding";
import { mondayTier2Review } from "../capabilities/mondayTier2Review";
import { proposeFixes } from "../capabilities/proposeFixes";
import { runSentinelScan } from "../core/feneris";
import { governanceLockPath, readGovernanceLock, writeGovernanceLock } from "../core/governanceLock";
import { getKintsugiPolicy, recordRefusal, verifyKintsugiIntegrity } from "../core/kintsugi/memory";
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
  seedPolicy(root, { riskTolerance: "CONTROLLED" });

  const selfTest = (await governanceSelfTest(ctx(root))) as any;
  assert.equal(selfTest.ok, false);
  assert.match(selfTest.lock.reason, /last approved policy change.*governanceUnlock/);
  const result = (await governanceUnlock(ctx(root))) as any;
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(getKintsugiPolicy(root).riskTolerance, "WITHIN_TOLERANCE");
  assert.equal(getKintsugiPolicy(root).strictPreflightForArtifactWrites, true);
  assert.equal(((await governanceSelfTest(ctx(root))) as any).ok, true);
});

test("unlock never repairs over a damaged record chain", async () => {
  const root = sealedRepo();
  await recordRefusal(root, { system: "t", requested_action: "a", refusal_reason: "HIL_REQUIRED", policy_refs: [], risk_level: "LOW", what_would_be_required: "x" });
  const records = path.join(root, ".auernyx", "kintsugi", "ledger", "records");
  const file = path.join(records, fs.readdirSync(records)[0]);
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace('"system":"t"', '"system":"u"'));
  handEditPolicy(root, "garbage");
  assert.equal(((await governanceUnlock(ctx(root))) as any).error, "PRECONDITIONS_NOT_MET");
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
