import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "fs";
import * as path from "path";
import { spawnSync } from "child_process";
import { governanceUnlock } from "../capabilities/governanceUnlock";
import { mondayInfractionReview } from "../capabilities/mondayInfractionReview";
import { provenanceReseal } from "../capabilities/provenanceReseal";
import { readGovernanceLock } from "../core/governanceLock";
import { Ledger } from "../core/ledger";
import { getTrulyOpenInfractions } from "../core/monday";
import { createPolicy } from "../core/policy";
import { ensureGenesisRecord, verifyProvenance } from "../core/provenance";
import { createRouter } from "../core/router";
import { runLifecycle } from "../core/runLifecycle";
import { makeGitRepoRoot } from "./helpers/testDaemon";

// A wrong approver on a re-seal, or a broken audit ledger found by re-seal or
// unlock, is a refusal with an infraction, and neither blocks the way out.

process.env.AUERNYX_WRITE_ENABLED = "1";
const CAPS = { governanceUnlock, mondayInfractionReview, provenanceReseal };
const APPROVER = "Test Approver";
const ledgerFile = (root: string) => path.join(root, "logs", "ledger.ndjson");

function makeRepo(): string {
  const root = makeGitRepoRoot(Object.keys(CAPS));
  ensureGenesisRecord(root, { writeEnabled: true });
  new Ledger(root).append("test", "first.entry");
  return root;
}

function breakLedger(root: string): () => void {
  const good = fs.readFileSync(ledgerFile(root), "utf8");
  fs.writeFileSync(ledgerFile(root), `not json\n${good}`);
  return () => fs.writeFileSync(ledgerFile(root), good);
}

const lock = (root: string) => fs.writeFileSync(path.join(root, "logs", "governance.lock.json"), JSON.stringify({ locked: true, reason: "test" }));

async function run(root: string, intent: string, input?: unknown, identity = APPROVER, ledger: unknown = new Ledger(root)) {
  return runLifecycle({
    router: createRouter(createPolicy(root), CAPS as any),
    ctx: { repoRoot: root, sessionId: "test", ledger: ledger as Ledger },
    intent,
    input,
    stepApprovals: [{
      approvedBy: "human", at: new Date().toISOString(), reason: "test", stepId: "step-1", allowDirty: true,
      ...(identity ? { identity } : {}), apply: true, confirm: "APPLY", acknowledgedRollbackPointIds: ["rb-1"],
    } as any],
  });
}

const output = (r: { result?: unknown }) => (r.result as any)[0].output;
const open = (root: string) => getTrulyOpenInfractions(root).map((i) => `${i.rule_id} ${i.feneris_assessment?.origin_point}`);

async function editAndPreview(root: string): Promise<unknown> {
  const file = path.join(root, "config", "auernyx.config.json");
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), daemon: { port: 45000 } }));
  return { apply: true, governanceHash: output(await run(root, "reseal provenance", {})).confirm.governanceHash };
}

async function reviewAll(root: string) {
  const dispositions = getTrulyOpenInfractions(root).map((i) => ({ infraction_id: i.infraction_id, decision: "closed", rationale: "t" }));
  assert.equal((await run(root, "infraction review", { dispositions })).ok, true);
  assert.deepEqual(open(root), []);
}

for (const [name, identity, infractions] of [
  ["a wrong approver", "Mallory", ["FENERIS.REFUSAL.WRONG_IDENTITY check:refusal|component:provenanceReseal"]],
  ["no approver", "", []],
] as const) {
  test(`re-seal with ${name} is refused; the right approver can still re-seal`, async () => {
    const root = makeRepo();
    const input = await editAndPreview(root);
    const r = await run(root, "reseal provenance", input, identity);
    assert.equal(r.ok, false);
    assert.equal(r.refusal!.code, "REFUSE_NO_AUTHORITY");
    assert.match(r.refusal!.reason, /^SEALED_APPROVER_MISMATCH: /);
    assert.equal(r.writesStarted, undefined);
    assert.deepEqual(open(root), infractions);
    assert.equal(verifyProvenance(root).ok, false);

    assert.equal(output(await run(root, "reseal provenance", input)).ok, true);
    assert.equal(verifyProvenance(root).ok, true);
    if (infractions.length) await reviewAll(root);
  });
}

test("re-seal with a broken audit ledger is refused; it works once the ledger is back", async () => {
  const root = makeRepo();
  const input = await editAndPreview(root);
  const repair = breakLedger(root);
  const r = await run(root, "reseal provenance", input);
  assert.equal(r.refusal?.code, "REFUSE_AUDIT_WEAKENING");
  assert.match(r.refusal!.reason, /^AUDIT_INVARIANT_VIOLATION: .*non-JSON line/);
  assert.equal(r.writesStarted, undefined);
  assert.deepEqual(open(root), ["FENERIS.REFUSAL.AUDIT_INVARIANT check:refusal|component:provenanceReseal"]);

  repair();
  assert.equal(output(await run(root, "reseal provenance", input)).ok, true);
  // The refusal's own entries are not in the ledger that was put back: lost, so locked.
  assert.match(readGovernanceLock(root).reason!, /end of the audit ledger/);
  assert.equal(output(await run(root, "governance unlock")).ok, true);
  await reviewAll(root);
});

test("unlock with a broken audit ledger is refused; it works once the ledger is back", async () => {
  const root = makeRepo();
  lock(root);
  const repair = breakLedger(root);
  const r = await run(root, "governance unlock");
  assert.equal(r.refusal?.code, "REFUSE_AUDIT_WEAKENING");
  assert.match(r.refusal!.reason, /^AUDIT_INVARIANT_VIOLATION: .*non-JSON line/);
  assert.equal(r.writesStarted, undefined);
  assert.equal(readGovernanceLock(root).locked, true);
  assert.deepEqual(open(root), ["FENERIS.REFUSAL.AUDIT_INVARIANT check:refusal|component:governanceUnlock"]);

  repair();
  assert.equal(output(await run(root, "governance unlock")).ok, true);
  assert.equal(readGovernanceLock(root).locked, false);
  await reviewAll(root);
});

for (const intent of ["reseal provenance", "governance unlock"]) {
  test(`${intent}: a missing ledger that can't be started again is refused, without an infraction`, async () => {
    const root = makeRepo();
    const input = intent === "reseal provenance" ? await editAndPreview(root) : undefined;
    fs.rmSync(ledgerFile(root));
    const r = await run(root, intent, input, APPROVER, { append: () => ({ persisted: false }) });
    assert.equal(r.refusal?.code, "REFUSE_AUDIT_WEAKENING");
    assert.match(r.refusal!.reason, /^audit_ledger_not_saved: /);
    assert.deepEqual(open(root), []);

    assert.equal(output(await run(root, intent, input)).ok, true);
  });
}

test("CLI: unlock with a broken audit ledger exits 3 and says why", () => {
  const root = makeRepo();
  lock(root);
  breakLedger(root);
  const r = spawnSync(process.execPath, [path.join(__dirname, "..", "clients", "cli", "auernyx.js"), "governance", "unlock",
    "--reason", "t", "--identity", APPROVER, "--apply", "--confirm", "APPLY", "--allow-dirty", "--no-daemon"], { cwd: root, encoding: "utf8" });
  assert.equal(r.status, 3, r.stderr);
  assert.match(r.stderr, /REFUSE_AUDIT_WEAKENING\nAUDIT_INVARIANT_VIOLATION: .*non-JSON line/);
});
