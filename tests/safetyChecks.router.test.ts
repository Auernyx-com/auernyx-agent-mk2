import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { createRouter } from "../core/router";
import { createPolicy } from "../core/policy";
import { ensureGenesisRecord } from "../core/provenance";
import { governanceLockPath, writeGovernanceLock } from "../core/governanceLock";

// One test per router safety check, asked directly, so removing a check fails
// a test here even when something else would also have stopped the run.

const RECOVERY = ["memoryCheck", "governanceSelfTest", "governanceUnlock", "provenanceReseal", "approvalKeyAccept"];
const BLOCKED = ["scanRepo", "proposeFixes", "searchDocApply", "baselinePre"];
const ALL = [...RECOVERY, ...BLOCKED];

function setup(allowed: string[] = ALL) {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mk2-safety-router-test-"));
  fs.mkdirSync(path.join(repoRoot, "config"));
  fs.writeFileSync(path.join(repoRoot, "config", "allowlist.json"), JSON.stringify({ allowedCapabilities: allowed }));
  fs.writeFileSync(
    path.join(repoRoot, "config", "auernyx.config.json"),
    JSON.stringify({ governance: { approverIdentity: "Test Approver" }, writeEnabled: true })
  );
  assert.equal(ensureGenesisRecord(repoRoot, { writeEnabled: true }).created, true);

  const ran: string[] = [];
  const stubs = Object.fromEntries(ALL.map((name) => [name, async () => { ran.push(name); return { ok: true }; }]));
  const router = createRouter(createPolicy(repoRoot), stubs as any);
  const ctx = { repoRoot, sessionId: "test-session", execution: { planId: "p1", stepId: "step-1" } } as any;
  return { repoRoot, router, ctx, ran };
}

const approval = { approvedBy: "human" as const, at: new Date().toISOString(), reason: "test", identity: "Test Approver" };

function step(name: string) {
  return { id: "step-1", type: "CONTROLLED_WRITE", tool: { kind: "capability", name }, requiredEvidence: [] } as any;
}

// ─── Allowlist ──────────────────────────────────────────────────────────────

test("a capability that is not on the allowlist is refused and never runs", async () => {
  const { router, ctx, ran } = setup(["memoryCheck"]);
  for (const capability of ["scanRepo", "searchDocApply"]) {
    await assert.rejects(
      () => router.run(capability as any, ctx, undefined, approval),
      new RegExp(`Policy blocked capability: ${capability}`)
    );
  }
  assert.deepEqual(ran, []);

  await router.run("memoryCheck", ctx, undefined, approval);
  assert.deepEqual(ran, ["memoryCheck"]);
});

// ─── Governance lock ────────────────────────────────────────────────────────

for (const capability of BLOCKED) {
  test(`governance lock on: ${capability} is refused with the lock's reason`, async () => {
    const { repoRoot, router, ctx, ran } = setup();
    writeGovernanceLock(repoRoot, { locked: true, reason: "test lock" });
    await assert.rejects(() => router.run(capability as any, ctx, undefined, approval), /governance_locked: test lock/);
    assert.deepEqual(ran, []);
  });
}

for (const capability of RECOVERY) {
  test(`governance lock on: ${capability} still runs, so there is a way out`, async () => {
    const { repoRoot, router, ctx, ran } = setup();
    writeGovernanceLock(repoRoot, { locked: true, reason: "test lock" });
    await router.run(capability as any, ctx, undefined, approval);
    assert.deepEqual(ran, [capability]);
  });
}

test("a damaged governance lock file counts as locked", async () => {
  const { repoRoot, router, ctx, ran } = setup();
  fs.mkdirSync(path.dirname(governanceLockPath(repoRoot)), { recursive: true });
  fs.writeFileSync(governanceLockPath(repoRoot), "{ not json");
  await assert.rejects(() => router.run("scanRepo", ctx, undefined, approval), /governance_locked/);
  assert.deepEqual(ran, []);
});

// ─── Apply flag and typed APPLY ─────────────────────────────────────────────

test("a write without the apply flag is refused, even with APPLY typed", async () => {
  const { router, ctx, ran } = setup();
  for (const apply of [undefined, false, "true"]) {
    await assert.rejects(
      () => router.executeStep(step("searchDocApply"), ctx, { ...approval, stepId: "step-1", confirm: "APPLY", apply } as any),
      /apply_flag_required/
    );
  }
  assert.deepEqual(ran, []);
});

test("a write without APPLY typed exactly is refused, even with the apply flag", async () => {
  const { router, ctx, ran } = setup();
  for (const confirm of [undefined, "", "apply", "YES"]) {
    await assert.rejects(
      () => router.executeStep(step("searchDocApply"), ctx, { ...approval, stepId: "step-1", apply: true, confirm } as any),
      /confirm_required/
    );
  }
  assert.deepEqual(ran, []);
});

test("a write with both the apply flag and APPLY runs", async () => {
  const { router, ctx, ran } = setup();
  await router.executeStep(step("searchDocApply"), ctx, { ...approval, stepId: "step-1", apply: true, confirm: "APPLY" });
  assert.deepEqual(ran, ["searchDocApply"]);
});
