import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { createRouter } from "../core/router";
import { ensureGenesisRecord } from "../core/provenance";
import { createPolicy } from "../core/policy";
import { readGovernanceLock, writeGovernanceLock } from "../core/governanceLock";
import { GovernanceRefusalError } from "../core/governanceRefusal";
import { governanceUnlock } from "../capabilities/governanceUnlock";

// Regression coverage for a real deadlock found in a 2026-09-05 top-down
// governance review: governanceUnlock is tier 2, so before the fix it was
// subject to the same "risk tolerance must already be CONTROLLED" gate as
// every other tier-2 capability. But proposeFixes — the only capability that
// can elevate risk tolerance to CONTROLLED — is not on the governance-lock
// allowlist, so it can never run while locked either. A lock tripped at the
// default WITHIN_TOLERANCE risk tolerance (the normal case) had no capability
// -based way out at all. These tests pin the fix: governanceUnlock must be
// reachable under exactly that condition, and the exemption must stay
// narrowly scoped — every other tier-2 capability must remain gated.

function makeTempRepoRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mk2-router-test-"));
  fs.mkdirSync(path.join(dir, "config"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "config", "allowlist.json"),
    JSON.stringify({ allowedCapabilities: ["governanceUnlock", "docker"] })
  );
  fs.writeFileSync(
    path.join(dir, "config", "auernyx.config.json"),
    JSON.stringify({
      governance: { approverIdentity: "Test Approver" },
      writeEnabled: true
      // governance.riskTolerance intentionally omitted — defaults to
      // WITHIN_TOLERANCE, the exact state that produced the deadlock.
    })
  );
  // A run seals the install before the router is asked; do the same here.
  assert.equal(ensureGenesisRecord(dir, { writeEnabled: true }).created, true);
  return dir;
}

const brokenLedger = (err: unknown) => err instanceof GovernanceRefusalError && err.refusal.refusalReason === "AUDIT_INVARIANT_VIOLATION";

const approval = {
  approvedBy: "human" as const,
  at: new Date().toISOString(),
  reason: "test",
  identity: "Test Approver"
};

test("governanceUnlock can clear a lock at the default WITHIN_TOLERANCE risk tolerance", async () => {
  const repoRoot = makeTempRepoRoot();
  writeGovernanceLock(repoRoot, { locked: true, reason: "test lock" });

  const router = createRouter(createPolicy(repoRoot), {
    governanceUnlock
  } as any);

  const ctx = {
    repoRoot,
    sessionId: "test-session",
    execution: { planId: "p1", stepId: "s1" }
  };

  const result = (await router.run("governanceUnlock" as any, ctx as any, undefined, approval)) as {
    ok: boolean;
  };

  assert.equal(result.ok, true);
});

test("other tier-2 capabilities stay gated by risk tolerance — the exemption is not a blanket loosening", async () => {
  const repoRoot = makeTempRepoRoot();
  // Deliberately left unlocked: this isolates the risk-tolerance gate itself
  // (governanceUnlock's own lock-allowlist entry would otherwise mask it).

  const router = createRouter(createPolicy(repoRoot), {
    docker: async () => ({ ok: true })
  } as any);

  const ctx = {
    repoRoot,
    sessionId: "test-session",
    execution: { planId: "p1", stepId: "s1" }
  };

  await assert.rejects(
    () => router.run("docker" as any, ctx as any, undefined, approval),
    /risk_tolerance_insufficient/
  );
});

test("governanceUnlock is still blocked while locked if ledger integrity fails", async () => {
  const repoRoot = makeTempRepoRoot();
  writeGovernanceLock(repoRoot, { locked: true, reason: "test lock" });
  fs.mkdirSync(path.join(repoRoot, "logs"), { recursive: true });
  fs.writeFileSync(path.join(repoRoot, "logs", "ledger.ndjson"), "not json\n");

  const router = createRouter(createPolicy(repoRoot), {
    governanceUnlock
  } as any);

  const ctx = {
    repoRoot,
    sessionId: "test-session",
    execution: { planId: "p1", stepId: "s1" }
  };

  await assert.rejects(() => router.run("governanceUnlock" as any, ctx as any, undefined, approval), brokenLedger);
  assert.equal(readGovernanceLock(repoRoot).locked, true);
});

// A long ledger is checked from its first entry, so a busy install can unlock and
// damage before the last 10,000 entries (the usual window) is still caught.
for (const damaged of ["", "damaged near the start", "first entries cut off"]) {
  test(`governanceUnlock checks a ledger of 10,001 entries in full (${damaged || "intact"})`, async () => {
    const repoRoot = makeTempRepoRoot();
    writeGovernanceLock(repoRoot, { locked: true, reason: "test lock" });

    const { sha256Hex, stableStringify } = await import("../core/crypto");
    const lines: string[] = [];
    let prevHash: string | undefined;
    for (let i = 0; i < 10_001; i++) {
      const entry = { ts: `t${i}`, sessionId: "s1", event: `event.${i}`, data: undefined, prevHash };
      const hash = sha256Hex(stableStringify(entry));
      lines.push(JSON.stringify({ ...entry, hash }));
      prevHash = hash;
    }
    if (damaged === "damaged near the start") lines[0] = lines[0].replace("event.0", "event.X");
    if (damaged === "first entries cut off") lines.splice(0, 5);
    fs.writeFileSync(path.join(repoRoot, "logs", "ledger.ndjson"), lines.join("\n") + "\n");

    const router = createRouter(createPolicy(repoRoot), { governanceUnlock } as any);
    const ctx = { repoRoot, sessionId: "test-session", execution: { planId: "p1", stepId: "s1" } };
    const unlock = () => router.run("governanceUnlock" as any, ctx as any, undefined, approval);
    if (damaged) await assert.rejects(unlock, brokenLedger);
    else assert.equal(((await unlock()) as { ok: boolean }).ok, true);
  });
}
