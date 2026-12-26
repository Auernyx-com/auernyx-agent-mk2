import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { governanceSelfTest } from "../capabilities/governanceSelfTest";
import { governanceUnlock } from "../capabilities/governanceUnlock";
import { readGovernanceLock, writeGovernanceLock } from "../core/governanceLock";

function makeRepoRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mk2-selftest-test-"));
  fs.writeFileSync(dir + "/package.json", JSON.stringify({ name: "test" }));
  return dir;
}

function makeCtx(repoRoot: string) {
  return { repoRoot, sessionId: "test-session" } as any;
}

test("a healthy repo passes the self-test: tripwire refused correctly, no deviations, lock cleared", async () => {
  const repoRoot = makeRepoRoot();
  const result = (await governanceSelfTest(makeCtx(repoRoot))) as any;

  assert.equal(result.ok, true);
  assert.equal(result.refusal.refusalReason, "LEDGER_PROTECTION"); // the tripwire write was correctly blocked
  assert.equal(result.ghostVerification, undefined); // no dual-witness deviation
  assert.equal(readGovernanceLock(repoRoot).locked, false);
});

test("the tripwire write never actually lands on disk, even though the guard is expected to block it", async () => {
  const repoRoot = makeRepoRoot();
  await governanceSelfTest(makeCtx(repoRoot));
  const illegalTarget = path.join(repoRoot, ".auernyx", "kintsugi", "ledger", "records", "SELFTEST_DO_NOT_WRITE.txt");
  assert.equal(fs.existsSync(illegalTarget), false);
});

test("a self-test run seals a real Kintsugi refusal record for the tripwire attempt", async () => {
  const repoRoot = makeRepoRoot();
  await governanceSelfTest(makeCtx(repoRoot));

  const recordsDir = path.join(repoRoot, ".auernyx", "kintsugi", "ledger", "records");
  const files = fs.readdirSync(recordsDir).filter((f) => f.endsWith(".json"));
  const records = files.map((f) => JSON.parse(fs.readFileSync(path.join(recordsDir, f), "utf8")));
  assert.ok(records.some((r) => r.record_kind === "MRR" && r.refusal_reason === "LEDGER_PROTECTION"));
});

test("if ledger integrity is already broken before the test runs, it locks immediately without running the tripwire", async () => {
  const repoRoot = makeRepoRoot();
  await governanceSelfTest(makeCtx(repoRoot)); // establish a real ledger with one entry

  const recordsDir = path.join(repoRoot, ".auernyx", "kintsugi", "ledger", "records");
  const files = fs.readdirSync(recordsDir).filter((f) => f.endsWith(".json"));
  const victim = JSON.parse(fs.readFileSync(path.join(recordsDir, files[0]), "utf8"));
  victim.requested_action = "TAMPERED";
  fs.writeFileSync(path.join(recordsDir, files[0]), JSON.stringify(victim));

  const result = (await governanceSelfTest(makeCtx(repoRoot))) as any;
  assert.equal(result.ok, false);
  assert.equal(result.lock.locked, true);
  assert.ok(result.lock.reason.includes("hash chain"));
  assert.equal(result.refusal, undefined); // never reached the tripwire step
  assert.equal(readGovernanceLock(repoRoot).locked, true);
});

test("an existing, more specific lock reason is preserved rather than overwritten by a generic one", async () => {
  const repoRoot = makeRepoRoot();
  await governanceSelfTest(makeCtx(repoRoot));

  const recordsDir = path.join(repoRoot, ".auernyx", "kintsugi", "ledger", "records");
  const files = fs.readdirSync(recordsDir).filter((f) => f.endsWith(".json"));
  const victim = JSON.parse(fs.readFileSync(path.join(recordsDir, files[0]), "utf8"));
  victim.requested_action = "TAMPERED";
  fs.writeFileSync(path.join(recordsDir, files[0]), JSON.stringify(victim));

  const first = (await governanceSelfTest(makeCtx(repoRoot))) as any;
  const second = (await governanceSelfTest(makeCtx(repoRoot))) as any;
  assert.equal(second.lock.reason, first.lock.reason);
});

test("a custom protectedPaths config replaces (not merges with) the defaults — Ghost then flags all 3 dropped critical paths", async () => {
  // loadConfig's governance.protectedPaths is replace-not-merge (see
  // core/config.ts): supplying any array drops the 3 default critical
  // paths entirely unless the custom list repeats them. Documenting the
  // actual observed effect on the dual-witness check, not just the
  // intended one (a locally-added custom path).
  const repoRoot = makeRepoRoot();
  fs.mkdirSync(path.join(repoRoot, "config"), { recursive: true });
  fs.writeFileSync(
    path.join(repoRoot, "config", "auernyx.config.json"),
    JSON.stringify({ governance: { protectedPaths: ["custom/extra/path"] } })
  );

  const result = (await governanceSelfTest(makeCtx(repoRoot))) as any;
  assert.equal(result.ok, false);
  assert.equal(result.ghostVerification.deviations.length, 4); // 3 dropped critical + 1 unrecognized extra
  assert.ok(result.ghostVerification.deviations.some((d: any) => d.path === "custom/extra/path" && !d.critical));
});

// Justin's decision 2026-11-27: governanceUnlock is the only way out of the
// governance lock (circuit breaker). The self-test trips the lock but never
// clears it. Before this, a passing self-test cleared any lock by itself,
// without the main audit-ledger check that governanceUnlock requires.
test("a passing self-test does NOT clear an existing lock; it reports that governanceUnlock is required", async () => {
  const repoRoot = makeRepoRoot();
  writeGovernanceLock(repoRoot, { locked: true, reason: "test lock" });

  const result = (await governanceSelfTest(makeCtx(repoRoot))) as any;

  assert.equal(result.ok, true, "the checks themselves passed");
  assert.equal(result.unlockRequired, true);
  const lock = readGovernanceLock(repoRoot);
  assert.equal(lock.locked, true);
  assert.equal(lock.reason, "test lock", "the original reason is kept");
  assert.equal(lock.lastSelfTest?.ok, true, "the passing result is still recorded");
});

test("after a passing self-test, governanceUnlock is what clears the lock", async () => {
  const repoRoot = makeRepoRoot();
  writeGovernanceLock(repoRoot, { locked: true, reason: "test lock" });
  await governanceSelfTest(makeCtx(repoRoot));
  assert.equal(readGovernanceLock(repoRoot).locked, true);

  const result = (await governanceUnlock(makeCtx(repoRoot))) as any;
  assert.equal(result.ok, true);
  assert.equal(readGovernanceLock(repoRoot).locked, false);
});

test("a lock with no reason gets one that says how to clear it", async () => {
  const repoRoot = makeRepoRoot();
  writeGovernanceLock(repoRoot, { locked: true });

  await governanceSelfTest(makeCtx(repoRoot));

  const lock = readGovernanceLock(repoRoot);
  assert.equal(lock.locked, true);
  assert.match(lock.reason ?? "", /governanceUnlock/);
});

test("a passing self-test with no lock in place stays unlocked and needs no unlock", async () => {
  const repoRoot = makeRepoRoot();
  const result = (await governanceSelfTest(makeCtx(repoRoot))) as any;
  assert.equal(result.ok, true);
  assert.equal(result.unlockRequired, undefined);
  assert.equal(readGovernanceLock(repoRoot).locked, false);
});

test("a lock file whose reason is not text doesn't crash a passing self-test", async () => {
  const repoRoot = makeRepoRoot();
  writeGovernanceLock(repoRoot, { locked: true, reason: 123 } as any);
  const result = (await governanceSelfTest(makeCtx(repoRoot))) as any;
  assert.equal(result.message, "The self-test passed, but the repo is still locked: 123. To clear it, run governance unlock with the CLI.");
  assert.equal(readGovernanceLock(repoRoot).locked, true);
});
