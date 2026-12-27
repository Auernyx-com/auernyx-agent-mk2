import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "fs";
import fsModule from "fs";
import * as path from "path";
import { execFile, spawnSync } from "child_process";
import { promisify } from "util";
import { baselinePost } from "../capabilities/baselinePost";
import { governanceSelfTest } from "../capabilities/governanceSelfTest";
import { governanceUnlock } from "../capabilities/governanceUnlock";
import { memoryCheck } from "../capabilities/memoryCheck";
import { mondayInfractionReview } from "../capabilities/mondayInfractionReview";
import { proposeFixes } from "../capabilities/proposeFixes";
import { appendInfraction, runSentinelScan, type FenerisInfraction } from "../core/feneris";
import { governanceLockPath, readGovernanceLock } from "../core/governanceLock";
import { verifyLedgerIntegrity } from "../core/integrity";
import { getKintsugiPolicy, recordRefusal, verifyKintsugiIntegrity } from "../core/kintsugi/memory";
import { Ledger } from "../core/ledger";
import { withFileLock } from "../core/fileLock";
import { dispositionLogProblem, getTrulyOpenInfractions, recordHilDisposition } from "../core/monday";
import { appendProvenanceAudit, ensureGenesisRecord } from "../core/provenance";
import { runLifecycle } from "../core/runLifecycle";
import { createCore } from "../core/server";
import { httpPostJson, httpRequest, makeGitRepoRoot, makeServerRepoRoot, startTestDaemon, validApproval } from "./helpers/testDaemon";

// Audit records that are missing, cut, damaged, left locked or written by two
// processes at once must be noticed, and there must be a way out that is recorded.

process.env.AUERNYX_WRITE_ENABLED = "1";

const typed = { approvedBy: "human" as const, at: new Date().toISOString(), reason: "test", identity: "Test Approver", confirm: "APPLY" as const };
const ctx = (repoRoot: string) => ({ repoRoot, sessionId: "test", approval: typed, execution: { planId: "p", stepId: "s" } }) as any;

function sealedRepo(): string {
  const root = makeServerRepoRoot();
  fs.writeFileSync(path.join(root, "config", "auernyx.config.json"), JSON.stringify({ governance: { approverIdentity: "Test Approver" } }));
  assert.equal(ensureGenesisRecord(root, { writeEnabled: true }).created, true);
  return root;
}

const ledgerFile = (root: string) => path.join(root, "logs", "ledger.ndjson");
const recordsDir = (root: string) => path.join(root, ".auernyx", "kintsugi", "ledger", "records");
const provenanceLog = (root: string) => path.join(root, ".auernyx", "provenance", "audit.ndjson");
const readLines = (p: string) => fs.readFileSync(p, "utf8").trim().split("\n").map((l) => JSON.parse(l));
const refusal = (root: string) => recordRefusal(root, { system: "t", requested_action: "a", refusal_reason: "HIL_REQUIRED", policy_refs: [], risk_level: "LOW", what_would_be_required: "x" });
const raiseTolerance = (root: string) => proposeFixes(ctx(root), { apply: true, suggestionId: "enable-riskTolerance-controlled" });
const unlock = (root: string, input?: unknown, extra: object = {}) => governanceUnlock({ ...ctx(root), ...extra }, input) as Promise<any>;

function oldLock(p: string): void {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, "crashed");
  fs.utimesSync(p, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
}

// ─── Audit ledger ───────────────────────────────────────────────────────────

test("a ledger lock left by a crash is taken over, and no entry is lost", () => {
  const root = sealedRepo();
  oldLock(`${ledgerFile(root)}.lock`);
  assert.equal(new Ledger(root).append("s", "after.crash").persisted, undefined);
  assert.equal(readLines(ledgerFile(root)).pop().event, "after.crash");
  assert.equal(fs.existsSync(`${ledgerFile(root)}.lock`), false);
});

test("a deleted ledger on a sealed install: locked, said so, and unlock records the loss", async () => {
  const root = sealedRepo();
  assert.equal(readGovernanceLock(root).locked, false, "sealing starts the ledger");
  fs.rmSync(ledgerFile(root));

  assert.match(readGovernanceLock(root).reason!, /audit ledger .* is missing/);
  assert.equal(((await baselinePost(ctx(root))) as any).ok, false);
  assert.match(verifyLedgerIntegrity(root).warnings[0], /missing on a sealed install/);

  // The next run starts a new ledger. That must not make it look fine again.
  createCore(root);
  assert.equal(readLines(ledgerFile(root))[0].event, "ledger.restarted");
  assert.equal(JSON.parse(fs.readFileSync(governanceLockPath(root), "utf8")).locked, true);

  assert.equal((await unlock(root)).ok, true);
  assert.equal(readGovernanceLock(root).locked, false);
  createCore(root);
  assert.equal(readGovernanceLock(root).locked, false, "stays unlocked");
});

test("unlock works as the very first command after the ledger was deleted or emptied", async () => {
  for (const lose of [(p: string) => fs.rmSync(p), (p: string) => fs.writeFileSync(p, ""), (p: string) => fs.writeFileSync(p, "\n".repeat(5000))]) {
    const root = sealedRepo();
    lose(ledgerFile(root));
    assert.equal(readGovernanceLock(root).locked, true);
    assert.equal((await unlock(root)).ok, true);
    assert.equal(readGovernanceLock(root).locked, false);
    assert.equal(readLines(ledgerFile(root))[0].event, "ledger.restarted");
  }
});

test("a running process notices that another one replaced the ledger", () => {
  const root = sealedRepo();
  const daemon = new Ledger(root);
  const known = daemon.append("daemon", "before");
  fs.writeFileSync(ledgerFile(root), "");
  fs.rmSync(ledgerFile(root));
  // Someone puts a fresh file there that says nothing about a loss.
  const other = makeServerRepoRoot();
  new Ledger(other).append("other", "looks.fine");
  fs.copyFileSync(ledgerFile(other), ledgerFile(root));
  assert.equal(readGovernanceLock(root).locked, false);

  daemon.append("daemon", "after");
  const restarted = readLines(ledgerFile(root)).find((e) => e.event === "ledger.restarted");
  assert.equal(restarted.data.lostLedgerLastHash, known.hash);
  assert.equal(readGovernanceLock(root).locked, true);
  assert.equal(verifyLedgerIntegrity(root).ok, true);
});

test("a ledger that only grew, or got its first lines back, is not a lost one", () => {
  const root = sealedRepo();
  const a = new Ledger(root);
  a.append("a", "one", { long: "x".repeat(200_000) });
  new Ledger(root).append("b", "two");
  a.append("a", "three");
  fs.writeFileSync(ledgerFile(root), "\n" + fs.readFileSync(ledgerFile(root), "utf8")); // everything moved
  a.append("a", "four");
  assert.equal(readLines(ledgerFile(root)).some((e) => e.event === "ledger.restarted"), false);
  assert.equal(readGovernanceLock(root).locked, false);
});

// The tip: what the last entry was, also when nothing was running.
const ledgerTip = (root: string) => path.join(root, ".auernyx", "ledger-tip.json");
const cutLines = (root: string, n: number) => {
  const lines = fs.readFileSync(ledgerFile(root), "utf8").trimEnd().split("\n");
  fs.writeFileSync(ledgerFile(root), lines.slice(0, -n).join("\n") + "\n");
  return JSON.parse(lines[lines.length - 1]).hash as string;
};
const fill = (root: string) => { for (let i = 0; i < 8; i++) new Ledger(root).append("s", "one", { i }); };
const restarts = (root: string) => readLines(ledgerFile(root)).filter((e) => e.event === "ledger.restarted");

for (const n of [1, 5]) {
  test(`${n} line(s) cut off the end while nothing runs: noticed, locked, and unlock is the way out`, async () => {
    const root = sealedRepo();
    fill(root);
    const lost = cutLines(root, n);
    const check = verifyLedgerIntegrity(root, { maxEntries: Infinity });
    assert.equal(check.ok, false);
    assert.match(check.warnings[0], /end of the ledger is missing/);
    assert.equal(((await memoryCheck(ctx(root))) as any).ok, false);

    createCore(root); // the next process
    new Ledger(root).append("next", "next.start");
    assert.deepEqual(restarts(root).map((e) => e.data.lostLedgerLastHash), [lost]);
    assert.match(readGovernanceLock(root).reason!, /end of the audit ledger/);
    assert.equal(verifyLedgerIntegrity(root).ok, true);

    assert.equal((await unlock(root)).ok, true);
    new Ledger(root).append("later", "later.start");
    assert.equal(readGovernanceLock(root).locked, false, "stays unlocked");
    assert.equal(restarts(root).length, 1);
  });
}

test("unlock as the very first command after a cut records the loss", async () => {
  const root = sealedRepo();
  fill(root);
  cutLines(root, 2);
  assert.equal((await unlock(root)).ok, true);
  assert.equal(readGovernanceLock(root).locked, false);
  assert.equal(restarts(root).length, 1);
  cutLines(root, 1);
  new Ledger(root).append("s", "again");
  assert.equal(readGovernanceLock(root).locked, true, "a second cut is noticed again");
});

test("a running daemon doesn't lock again after another process recorded the cut", async () => {
  const root = sealedRepo();
  fill(root);
  const daemon = new Ledger(root);
  daemon.append("daemon", "before");
  cutLines(root, 2);
  assert.equal((await unlock(root)).ok, true);
  daemon.append("daemon", "after");
  daemon.append("daemon", "after");
  assert.equal(readGovernanceLock(root).locked, false);
  cutLines(root, 1);
  daemon.append("daemon", "again");
  assert.equal(readGovernanceLock(root).locked, true);
});

test("a crash between the entry and the tip is no loss", () => {
  const root = sealedRepo();
  fill(root);
  const before = fs.readFileSync(ledgerTip(root), "utf8");
  new Ledger(root).append("s", "saved");
  fs.writeFileSync(ledgerTip(root), before);
  assert.equal(verifyLedgerIntegrity(root).ok, true);
  new Ledger(root).append("s", "next");
  assert.deepEqual(restarts(root), []);
  assert.notEqual(fs.readFileSync(ledgerTip(root), "utf8"), before);
});

test("an install from before the tip gets one without an alarm; one deleted or damaged later is noticed", () => {
  for (const spoil of [(p: string) => fs.rmSync(p), (p: string) => fs.writeFileSync(p, "{}"), (p: string) => fs.writeFileSync(p, "")]) {
    const root = sealedRepo();
    fill(root);
    fs.rmSync(ledgerTip(root));
    fs.rmSync(path.join(root, ".auernyx", "ledger-tip-started"));
    assert.equal(verifyLedgerIntegrity(root).ok, true);
    new Ledger(root).append("s", "first with a tip");
    assert.deepEqual([restarts(root), readGovernanceLock(root).locked], [[], false]);

    spoil(ledgerTip(root));
    assert.equal(verifyLedgerIntegrity(root).ok, false);
    new Ledger(root).append("s", "next");
    assert.equal(restarts(root).length, 1);
    assert.equal(readGovernanceLock(root).locked, true);
    assert.equal(verifyLedgerIntegrity(root).ok, true);
  }
});

test("a tip with a folder in its place: the entry is still saved, and it is said", (t) => {
  const said = t.mock.method(console, "warn", () => undefined);
  const root = sealedRepo();
  fs.rmSync(ledgerTip(root));
  fs.mkdirSync(ledgerTip(root));
  assert.equal(new Ledger(root).append("s", "one").persisted, undefined);
  assert.equal(readLines(ledgerFile(root)).pop().event, "one");
  assert.ok(said.mock.calls.some((c) => /ledger-tip\.json could not be read/.test(String(c.arguments[0]))));
});

test("cut in the middle of a line: locked, the half line is kept in the record, and unlock works", async () => {
  for (const bytes of [1, 2, 40, 700]) {
    const root = sealedRepo();
    fill(root);
    const whole = fs.readFileSync(ledgerFile(root));
    fs.writeFileSync(ledgerFile(root), whole.subarray(0, whole.length - bytes));
    new Ledger(root).append("next", "next.start");
    assert.equal(verifyLedgerIntegrity(root).ok, true, `${bytes} bytes`);
    // Only the last line end is gone: nothing is lost.
    assert.equal(readGovernanceLock(root).locked, bytes > 1);
    assert.equal(restarts(root).length, bytes > 1 ? 1 : 0);
    if (bytes === 1) continue;
    assert.ok(whole.toString().includes(restarts(root)[0].data.unfinishedLine));
    assert.equal((await unlock(root)).ok, true);
    assert.equal(readGovernanceLock(root).locked, false);
  }
});

test("cut inside a character, or down to less than one line, also with a daemon running", async () => {
  for (const running of [false, true]) {
    for (const where of ["character", "first line"]) {
      const root = sealedRepo();
      fill(root);
      const daemon = new Ledger(root);
      daemon.append("s", "last", { text: "caf\u00e9 ".repeat(20) });
      const whole = fs.readFileSync(ledgerFile(root));
      const at = where === "character" ? whole.lastIndexOf(0xc3) + 1 : 30;
      fs.writeFileSync(ledgerFile(root), whole.subarray(0, at));
      (running ? daemon : new Ledger(root)).append("s", "next");
      assert.deepEqual(verifyLedgerIntegrity(root), { ...verifyLedgerIntegrity(root), ok: true, warnings: [] }, where);
      assert.equal(restarts(root).length, 1);
      assert.equal((await unlock(root)).ok, true);
      assert.equal(readGovernanceLock(root).locked, false);
    }
  }
});

test("an entry that a power cut stopped halfway: recorded, not locked, also when unlock comes first", async () => {
  for (const first of [(root: string) => void new Ledger(root).append("s", "next"), unlock]) {
    const root = sealedRepo();
    fill(root);
    fs.appendFileSync(ledgerFile(root), '{"ts":"2026-12-');
    assert.equal(verifyLedgerIntegrity(root).ok, false);
    await first(root);
    assert.equal(verifyLedgerIntegrity(root).ok, true);
    assert.deepEqual(readLines(ledgerFile(root)).filter((e) => e.event === "ledger.unfinished_line").map((e) => e.data.unfinishedLine), ['{"ts":"2026-12-']);
    assert.deepEqual([restarts(root), readGovernanceLock(root).locked], [[], false]);
  }
});

test("a full disk while a half line is replaced puts the half line back", (t) => {
  t.mock.method(console, "warn", () => undefined);
  const root = sealedRepo();
  fill(root);
  fs.appendFileSync(ledgerFile(root), '{"ts":');
  const before = fs.readFileSync(ledgerFile(root), "utf8");
  const mock = t.mock.method(fsModule, "fsyncSync", () => { throw Object.assign(new Error("full"), { code: "ENOSPC" }); });
  assert.equal(new Ledger(root).append("s", "one").persisted, false);
  assert.equal(fs.readFileSync(ledgerFile(root), "utf8"), before);
  mock.mock.mockImplementation(() => { throw Object.assign(new Error("no fsync here"), { code: "EINVAL" }); });
  assert.equal(new Ledger(root).append("s", "one").persisted, undefined);
});

test("a ledger that can't be read: no crash at the start, and the check says it", { skip: process.platform === "win32" || process.getuid?.() === 0 }, (t) => {
  t.mock.method(console, "warn", () => undefined);
  const root = sealedRepo();
  fs.chmodSync(path.join(root, "logs"), 0);
  try {
    assert.equal(new Ledger(root).append("s", "one").persisted, false);
    const check = verifyLedgerIntegrity(root);
    assert.equal(check.ok, false);
    assert.match(check.warnings.join(), /can't be read \(EACCES\)/);
  } finally {
    fs.chmodSync(path.join(root, "logs"), 0o755);
  }
});

test("a cut with a tip that can't be moved: recorded once, and unlock still works", async (t) => {
  t.mock.method(console, "warn", () => undefined);
  const root = sealedRepo();
  fill(root);
  const lost = cutLines(root, 2);
  const real = fsModule.renameSync;
  t.mock.method(fsModule, "renameSync", ((from: string, to: string) => {
    if (to === ledgerTip(root)) throw new Error("in use");
    real(from, to);
  }) as typeof real);
  assert.equal((await unlock(root)).ok, true);
  for (let i = 0; i < 3; i++) new Ledger(root).append("s", "one");
  assert.deepEqual(restarts(root).map((e) => e.data.lostLedgerLastHash), [lost]);
  assert.equal(readGovernanceLock(root).locked, false);

  fs.writeFileSync(ledgerTip(root), "{}");
  await assert.rejects(unlock(root), /ledger_tip_not_saved/);
});

test("a tip that can't be read for a moment doesn't lock, isn't written over, and the check says it", (t) => {
  t.mock.method(console, "warn", () => undefined);
  const root = sealedRepo();
  fill(root);
  const lost = cutLines(root, 1);
  const real = fsModule.readFileSync;
  const busy = t.mock.method(fsModule, "readFileSync", ((file: any, ...rest: any[]) => {
    if (file === ledgerTip(root)) throw Object.assign(new Error("busy"), { code: "EBUSY" });
    return (real as any)(file, ...rest);
  }) as typeof real);
  new Ledger(root).append("s", "one");
  assert.equal(readGovernanceLock(root).locked, false);
  assert.match(verifyLedgerIntegrity(root).warnings[0], /is unreadable/);
  busy.mock.restore();
  new Ledger(root).append("s", "two");
  assert.deepEqual(restarts(root).map((e) => e.data.lostLedgerLastHash), [lost]);
  assert.equal(readGovernanceLock(root).locked, true);
});

test("a loss after one that another process recorded is a new loss for the daemon", async () => {
  const root = sealedRepo();
  const daemon = new Ledger(root);
  daemon.append("daemon", "d1");
  fill(root);
  cutLines(root, 2);
  assert.equal((await unlock(root)).ok, true); // d1 is still there
  const d2 = daemon.append("daemon", "d2").hash;
  new Ledger(root).append("cli", "c");
  fs.writeFileSync(ledgerFile(root), fs.readFileSync(ledgerFile(root), "utf8").split("\n").filter((l) => !l.endsWith(`"hash":"${d2}"}`)).join("\n"));
  daemon.append("daemon", "d3");
  assert.equal(readGovernanceLock(root).locked, true);
});

test("an older restart left by a cut doesn't pass for a recorded loss while the tip can't be read", async (t) => {
  t.mock.method(console, "warn", () => undefined);
  const root = sealedRepo();
  for (let i = 0; i < 2; i++) {
    fill(root);
    cutLines(root, 1);
    assert.equal((await unlock(root)).ok, true);
  }
  const daemon = new Ledger(root);
  const lines = fs.readFileSync(ledgerFile(root), "utf8").split("\n");
  const second = lines.map((l) => l.includes('"event":"ledger.restarted"')).lastIndexOf(true);
  fs.writeFileSync(ledgerFile(root), lines.slice(0, second).join("\n") + "\n");
  const real = fsModule.readFileSync;
  t.mock.method(fsModule, "readFileSync", ((file: any, ...rest: any[]) => {
    if (file === ledgerTip(root)) throw Object.assign(new Error("busy"), { code: "EBUSY" });
    return (real as any)(file, ...rest);
  }) as typeof real);
  daemon.append("daemon", "next");
  assert.equal(readGovernanceLock(root).locked, true);
});

test("a half line that can't be taken out: said why, nothing written", (t) => {
  const said = t.mock.method(console, "warn", () => undefined);
  const root = sealedRepo();
  fs.appendFileSync(ledgerFile(root), '{"ts":');
  const before = fs.readFileSync(ledgerFile(root), "utf8");
  t.mock.method(fsModule, "truncateSync", () => { throw Object.assign(new Error("EPERM"), { code: "EPERM" }); });
  assert.equal(new Ledger(root).append("s", "one").persisted, false);
  assert.match(String(said.mock.calls[0].arguments[0]), /append-only/);
  assert.equal(fs.readFileSync(ledgerFile(root), "utf8"), before);
});

test("the entry is on the disk before the tip names it", (t) => {
  const root = sealedRepo();
  const steps: string[] = [];
  const fsync = fsModule.fsyncSync;
  const rename = fsModule.renameSync;
  t.mock.method(fsModule, "fsyncSync", (fd: number) => { fsync(fd); steps.push("disk"); });
  t.mock.method(fsModule, "renameSync", (from: string, to: string) => { rename(from, to); steps.push("tip"); });
  new Ledger(root).append("s", "one");
  assert.deepEqual(steps, ["disk", "disk", "tip"]); // the entry, the new tip, then its name
});

test("with writes off no tip is written", () => {
  const root = makeServerRepoRoot();
  new Ledger(root, { writeEnabled: false }).append("s", "one");
  assert.equal(fs.existsSync(ledgerTip(root)), false);
});

test("an install that was never sealed is not locked by a deleted ledger", () => {
  const root = makeServerRepoRoot();
  new Ledger(root).append("s", "one");
  fs.rmSync(ledgerFile(root));
  new Ledger(root).append("s", "two");
  assert.equal(fs.existsSync(governanceLockPath(root)), false);
});

test("/step and /run both put runs and refusals in the ledger, once each; /plan doesn't", async () => {
  const root = makeGitRepoRoot(["baselinePre", "memoryCheck"]);
  const daemon = await startTestDaemon(root, { writeEnabled: true });
  try {
    const bare = await httpPostJson(daemon.port, "/run", { intent: "memory", stepApprovals: [] });
    assert.equal(bare.status, 422);
    assert.deepEqual(events(root).splice(0), ["lifecycle.refused"], "an empty approval list on /run is still a refusal");
    const plan = ((await httpPostJson(daemon.port, "/plan", { intent: "baseline pre" })).json as any).result.plan;
    assert.deepEqual(events(root), ["lifecycle.refused"]);
    const approval = { ...validApproval, identity: "Test Approver", confirm: "APPLY", apply: true };
    const stepId = plan.steps[0].id;
    const refused = await httpPostJson(daemon.port, "/step", { intent: "baseline pre", stepId, approval: { ...approval, identity: "Someone" } });
    assert.equal(refused.status, 422);
    assert.deepEqual(events(root), ["lifecycle.refused", "lifecycle.refused"]);
    const ran = await httpPostJson(daemon.port, "/run", { intent: "memory", approval });
    assert.equal(ran.status, 200, JSON.stringify(ran.json));
    assert.deepEqual(events(root), ["lifecycle.refused", "lifecycle.refused", "lifecycle.run"]);
    const step = await httpPostJson(daemon.port, "/step", { intent: "memory", stepId: "step-1", approval, requestId: "r-1" });
    assert.equal(step.status, 200, JSON.stringify(step.json));
    const last = readLines(ledgerFile(root)).pop();
    assert.equal(last.event, "lifecycle.run");
    assert.equal(last.data.requestId, "r-1");
    assert.ok(fs.existsSync(path.join(root, ".auernyx", "receipts", last.data.receipt.runId)));
  } finally {
    daemon.close();
  }

  function events(r: string): string[] {
    return readLines(ledgerFile(r)).map((e) => e.event).filter((e: string) => /lifecycle|daemon\.(run|refusal)/.test(e));
  }
});

test("a run whose ledger entry can't be saved says so", async () => {
  const root = makeGitRepoRoot(["memoryCheck"]);
  const core = createCore(root);
  const result = await runLifecycle({
    router: core.router,
    ctx: { repoRoot: root, sessionId: "s", ledger: { append: () => ({ persisted: false }) } },
    intent: "memory",
    stepApprovals: [{ ...typed, stepId: "step-1" }],
  });
  assert.equal(result.ok, true, JSON.stringify(result.refusal));
  assert.match(result.ledgerProblem!, /not in the audit ledger/);
});

// ─── Kintsugi records ───────────────────────────────────────────────────────

// By the chain, not by name: names can tie within a millisecond.
function newest(root: string): string {
  const files = fs.readdirSync(recordsDir(root)).filter((f) => f.endsWith(".json")).map((f) => path.join(recordsDir(root), f));
  const tip = JSON.parse(fs.readFileSync(tipFile(root), "utf8")).lastRecordHash;
  return files.find((f) => fs.readFileSync(f, "utf8").includes(`"record_hash":"${tip}"`))!;
}
const tipFile = (root: string) => path.join(path.dirname(recordsDir(root)), "chain-tip.json");

const loseRecords: Record<string, (root: string) => void> = {
  "all deleted": (root) => fs.readdirSync(recordsDir(root)).forEach((f) => fs.rmSync(path.join(recordsDir(root), f))),
  "the whole ledger folder deleted": (root) => fs.rmSync(path.dirname(recordsDir(root)), { recursive: true }),
  "the newest deleted": (root) => fs.rmSync(newest(root)),
  "the newest overwritten with garbage": (root) => fs.writeFileSync(newest(root), "garbage"),
  "the newest overwritten with null": (root) => fs.writeFileSync(newest(root), "null"),
  "the first deleted": (root) => fs.rmSync(path.join(recordsDir(root), fs.readdirSync(recordsDir(root)).filter((f) => f.endsWith(".json")).sort()[0])),
  "the chain tip deleted": (root) => fs.rmSync(tipFile(root)),
  "the chain tip damaged": (root) => fs.writeFileSync(tipFile(root), "{}"),
};

for (const [what, lose] of Object.entries(loseRecords)) {
  test(`Kintsugi records, ${what}: noticed, and only typed APPLY for that exact list accepts it`, async () => {
    const root = sealedRepo();
    await refusal(root);
    assert.equal(((await raiseTolerance(root)) as any).ok, true);
    await refusal(root);
    assert.equal((await verifyKintsugiIntegrity(root)).ok, true);
    lose(root);

    assert.equal((await verifyKintsugiIntegrity(root)).ok, false);
    assert.equal(((await governanceSelfTest(ctx(root))) as any).ok, false);
    assert.equal(readGovernanceLock(root).locked, true);

    const shown = await unlock(root);
    assert.equal(shown.error, "KINTSUGI_RECORDS_LOST");
    assert.ok(shown.problems.length > 0);
    assert.equal((await unlock(root, { acceptLoss: "0".repeat(64) })).error, "KINTSUGI_RECORDS_LOST");
    assert.equal((await unlock(root, shown.confirm, { approval: { ...typed, confirm: undefined } })).error, "HIL_REQUIRED");
    assert.equal(readGovernanceLock(root).locked, true);

    const files = fs.existsSync(recordsDir(root)) ? fs.readdirSync(recordsDir(root)) : [];
    const accepted = await unlock(root, shown.confirm);
    assert.equal(accepted.ok, true, JSON.stringify(accepted));
    assert.equal(readGovernanceLock(root).locked, false);
    assert.equal(getKintsugiPolicy(root).riskTolerance, "WITHIN_TOLERANCE");
    for (const f of files) assert.ok(fs.existsSync(path.join(recordsDir(root), f)), "nothing is deleted");
    const after = await verifyKintsugiIntegrity(root);
    assert.equal(after.ok, true, JSON.stringify(after));
    assert.match(after.warnings.join(), /accepted by the approver/);

    // Later records and approved changes work, and a second loss is noticed too.
    assert.equal(((await governanceSelfTest(ctx(root))) as any).ok, true);
    assert.equal(((await raiseTolerance(root)) as any).ok, true);
    assert.equal((await verifyKintsugiIntegrity(root)).ok, true);
    fs.rmSync(newest(root));
    const second = await unlock(root);
    assert.equal(second.error, "KINTSUGI_RECORDS_LOST");
    assert.equal((await unlock(root, second.confirm)).ok, true);
    const end = await verifyKintsugiIntegrity(root);
    assert.equal(end.ok, true, JSON.stringify(end));
  });
}

test("a loss accepted earlier doesn't cover new damage to the old records", async () => {
  // Each of the old records in turn, the last one before the loss included.
  for (let which = 0; which < 3; which++) {
    const root = sealedRepo();
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) ids.push((await refusal(root)).refusal_id);
    const file = (id: string) => path.join(recordsDir(root), fs.readdirSync(recordsDir(root)).find((f) => f.includes(id))!);
    fs.rmSync(file(ids[3]));
    assert.equal((await unlock(root, (await unlock(root)).confirm)).ok, true);
    fs.rmSync(file(ids[which]));
    assert.equal((await verifyKintsugiIntegrity(root)).ok, false, `record ${which}`);
    assert.equal((await unlock(root, (await unlock(root)).confirm)).ok, true);
    assert.equal((await verifyKintsugiIntegrity(root)).ok, true);
  }
});

test("a chain tip that was missing stays noticed after the next record", async () => {
  const root = sealedRepo();
  for (let i = 0; i < 3; i++) await refusal(root);
  fs.rmSync(newest(root));
  fs.rmSync(tipFile(root));
  await refusal(root);
  assert.match((await verifyKintsugiIntegrity(root)).warnings.join(), /chain tip was missing/);
});

test("a crash between a record and the chain tip is not a loss, and the chain goes on", async (t) => {
  const root = sealedRepo();
  await refusal(root);
  const before = fs.readFileSync(tipFile(root), "utf8");
  await refusal(root);
  const last = JSON.parse(fs.readFileSync(tipFile(root), "utf8")).lastRecordHash;
  fs.writeFileSync(tipFile(root), JSON.stringify({ ...JSON.parse(before), pending: last }));
  assert.equal((await verifyKintsugiIntegrity(root)).ok, true);
  await refusal(root);
  assert.deepEqual((await verifyKintsugiIntegrity(root)).warnings, []);
});

test("a records lock left by a crash is taken over; a real error is not waited on", async (t) => {
  const root = sealedRepo();
  oldLock(path.join(recordsDir(root), ".ledger.lock"));
  assert.equal(((await raiseTolerance(root)) as any).ok, true);
  assert.equal(getKintsugiPolicy(root).riskTolerance, "CONTROLLED");
  assert.equal((await verifyKintsugiIntegrity(root)).ok, true);

  const write = fs.writeFileSync;
  t.mock.method(require("fs"), "writeFileSync", (p: any, data: any, o: any) => {
    if (String(p).includes("records")) throw Object.assign(new Error("ENOSPC: disk full"), { code: "ENOSPC" });
    write(p, data, o);
  });
  const started = Date.now();
  await assert.rejects(() => refusal(root), /ENOSPC/);
  assert.ok(Date.now() - started < 1000);
});

test("a policy change whose record can't be saved doesn't take effect", async (t) => {
  for (const failing of ["records", "chain-tip"]) {
    const root = sealedRepo();
    await refusal(root);
    const history = path.join(root, ".auernyx", "kintsugi", "policy", "history");
    const write = fs.writeFileSync;
    t.mock.method(require("fs"), "writeFileSync", (p: any, data: any, o: any) => {
      if (String(p).includes(failing) && !String(p).endsWith(".lock")) throw new Error("ENOSPC");
      write(p, data, o);
    });
    await assert.rejects(() => raiseTolerance(root), /ENOSPC/);
    t.mock.restoreAll();
    assert.equal(getKintsugiPolicy(root).riskTolerance, "WITHIN_TOLERANCE");
    assert.equal(fs.readdirSync(history).length, 1);
    assert.deepEqual((await verifyKintsugiIntegrity(root)).warnings, []);
  }
});

test("a crash between the record and the active policy reads as closed, and unlock repairs it", async () => {
  const root = sealedRepo();
  const active = path.join(root, ".auernyx", "kintsugi", "policy", "active.policy.json");
  const old = fs.readFileSync(active);
  await raiseTolerance(root);
  fs.writeFileSync(active, old);
  assert.equal(getKintsugiPolicy(root).riskTolerance, "FAILED_CLOSED");
  assert.equal((await unlock(root)).ok, true);
  assert.equal(getKintsugiPolicy(root).riskTolerance, "WITHIN_TOLERANCE");
});

test("a policy change is recorded with the severity of its risk", async () => {
  const root = sealedRepo();
  await raiseTolerance(root); // ELEVATED
  await proposeFixes(ctx(root), { apply: true, suggestionId: "enable-strictPreflightForArtifactWrites" }); // CONTROLLED
  const records = fs.readdirSync(recordsDir(root)).filter((f) => f.endsWith(".json")).sort().map((f) => JSON.parse(fs.readFileSync(path.join(recordsDir(root), f), "utf8")));
  assert.deepEqual(records.map((r) => `${r.risk_level} ${r.severity}`).sort(), ["CONTROLLED MEDIUM", "ELEVATED HIGH"]);
});

// ─── Infraction decisions ───────────────────────────────────────────────────

const infraction = (id: string) => ({
  schema: "aesir.governance.infraction.v1", infraction_id: id, scope: "trunk", rule_id: "R", severity: "critical", status: "open",
  detected_by: { actor_id: "feneris", method: "sentinel_scan" }, timestamps: { detected_at: "2026-01-01T00:00:00.000Z" }, evidence: [],
  feneris_assessment: { score: { scope: 1, severity: 1, sensitivity: 1, blast_radius: 1 }, origin_point: "x", rationale: "x" },
}) as unknown as FenerisInfraction;

test("only a complete decision with a matching checksum closes an infraction", async () => {
  const root = sealedRepo();
  appendInfraction(root, infraction("A"));
  appendInfraction(root, infraction("B"));
  recordHilDisposition(root, { infraction_id: "A", decision: "closed", rationale: "r", assessed_by: "me" });
  const log = path.join(root, ".auernyx", "feneris", "dispositions.ndjson");
  const good = fs.readFileSync(log, "utf8");
  assert.equal(dispositionLogProblem(root), undefined);
  assert.deepEqual(getTrulyOpenInfractions(root).map((i) => i.infraction_id), ["B"]);

  const madeUp = JSON.stringify({ infraction_id: "B" }) + "\n";
  for (const text of [good.replace('"infraction_id":"A"', '"infraction_id":"B"'), madeUp, good.replace('"closed"', '"whatever"')]) {
    fs.writeFileSync(log, text);
    assert.equal(getTrulyOpenInfractions(root).length, 2, text);
    assert.match(dispositionLogProblem(root)!, /line 1/);
    assert.match(((await mondayInfractionReview(ctx(root))) as any).decision_log_problem, /line 1/);
  }
});

// ─── Receipts ───────────────────────────────────────────────────────────────

function verifyReceipts(dir: string) {
  const mk2 = path.join(__dirname, "..", "..");
  const r = spawnSync(process.execPath, [path.join(mk2, "tools", "verify-receipts.mjs"), dir], { cwd: mk2, encoding: "utf8" });
  return { code: r.status, out: r.stdout + r.stderr };
}

test("verify-receipts fails on edited, missing and unlisted old receipts, and on nothing at all", async () => {
  const root = makeGitRepoRoot(["memoryCheck"]);
  const receipts = path.join(root, ".auernyx", "receipts");
  assert.equal(verifyReceipts(receipts).code, 1, "no folder");
  fs.mkdirSync(receipts, { recursive: true });
  assert.equal(verifyReceipts(receipts).code, 1, "empty folder");

  const core = createCore(root);
  const run = () => runLifecycle({ router: core.router, ctx: { repoRoot: root, sessionId: "s", ledger: core.ledger }, intent: "memory", stepApprovals: [{ ...typed, stepId: "step-1" }] });
  const first = (await run()).receipt!;
  const second = (await run()).receipt!;
  const ok = verifyReceipts(receipts);
  assert.equal(ok.code, 0, ok.out);

  const gov = path.join(first.dirPath, "governance.json");
  const original = fs.readFileSync(gov, "utf8");
  const { receipt_hash_version, ...old } = JSON.parse(original);
  void receipt_hash_version;
  fs.writeFileSync(gov, JSON.stringify({ ...old, message: "edited" }));
  assert.match(verifyReceipts(receipts).out, /LEGACY_UNVERSIONED/);
  assert.equal(verifyReceipts(receipts).code, 1);
  const sha = require("crypto").createHash("sha256").update(fs.readFileSync(gov)).digest("hex");
  fs.writeFileSync(path.join(root, "config", "legacy-receipts.json"), JSON.stringify({ receipts: { [first.runId]: sha } }));
  assert.equal(verifyReceipts(receipts).code, 0, "on the list with this exact content");

  fs.writeFileSync(gov, original.replace('"canon_gitignore_ok": true', '"canon_gitignore_ok": false'));
  assert.match(verifyReceipts(receipts).out, /MISMATCH/);
  fs.writeFileSync(gov, original);
  assert.equal(verifyReceipts(receipts).code, 0);

  fs.rmSync(second.dirPath, { recursive: true });
  const gone = verifyReceipts(receipts);
  assert.equal(gone.code, 1);
  assert.match(gone.out, new RegExp(`MISSING +${second.runId}`));
});

test("Feneris finds an old broken receipt behind newer good ones, and reports it once", () => {
  const root = sealedRepo();
  const receipts = path.join(root, ".auernyx", "receipts");
  for (let i = 0; i < 8; i++) {
    const dir = path.join(receipts, `${1000 + i}-aaaaaaaaaaaa`);
    fs.mkdirSync(dir, { recursive: true });
    if (i > 0) fs.writeFileSync(path.join(dir, "final.json"), "{}");
  }
  const scan = () => runSentinelScan(root, "s", { writeEnabled: true }).infractions.filter((i) => i.rule_id === "FENERIS.RECEIPT.INCOMPLETE");
  assert.match(scan()[0]?.notes ?? "", /1000-aaaaaaaaaaaa/);
  const again = runSentinelScan(root, "s", { writeEnabled: true });
  assert.deepEqual([again.infractions.length, again.infractions_raised, again.already_open], [1, 0, 1], "still named, not raised again");
  fs.rmSync(path.join(receipts, "1003-aaaaaaaaaaaa", "final.json"));
  assert.deepEqual(scan().map((i) => i.notes), ["Incomplete receipts: 1000-aaaaaaaaaaaa", "Incomplete receipts: 1003-aaaaaaaaaaaa"]);

  // Reviewed: a broken receipt can't be repaired, so it stays quiet.
  for (const { infraction_id } of scan()) recordHilDisposition(root, { infraction_id, decision: "confirmed", rationale: "r", assessed_by: "t" });
  assert.deepEqual(scan(), []);
});

// ─── Provenance audit log ───────────────────────────────────────────────────

const logState = async (root: string) => ((await memoryCheck(ctx(root))) as any).provenanceLog;

test("the provenance audit log is chained: an edited, cut or deleted one is reported, and recovery still works", async () => {
  const root = sealedRepo();
  for (const kind of ["one", "two", "three"]) appendProvenanceAudit(root, { kind });
  const good = fs.readFileSync(provenanceLog(root), "utf8");
  assert.deepEqual(await logState(root), { ok: true, warnings: [] });

  const lines = good.trim().split("\n");
  for (const text of [good.replace('"two"', '"2"'), lines.slice(1).join("\n"), [...lines.slice(0, 1), ...lines.slice(2)].join("\n"), `${good}not json\n`]) {
    fs.writeFileSync(provenanceLog(root), text);
    assert.equal((await logState(root))?.ok, false, text);
    appendProvenanceAudit(root, { kind: "later" });
    assert.equal((await logState(root)).ok, false, "a later entry doesn't cover it up");
    assert.equal((await unlock(root)).ok, true, "never blocks recovery");
  }

  fs.rmSync(provenanceLog(root));
  assert.match((await logState(root)).warnings[0], /missing on a sealed install/);
  appendProvenanceAudit(root, { kind: "next" });
  assert.deepEqual(readLines(provenanceLog(root)).map((e) => e.kind), ["audit.restarted", "next"]);
  const after = await logState(root);
  assert.equal(after.ok, true);
  assert.match(after.warnings[0], /lost and started again/);
});

test("lines from before the chain stay valid, and the first chained entry protects them", async () => {
  const root = sealedRepo();
  const old = '{"ts":"2026-01-01","kind":"genesis.created"}\n{"ts":"2026-01-02","kind":"startup.provenance.ok"}\n';
  fs.writeFileSync(provenanceLog(root), old);
  assert.equal((await logState(root)).ok, true);
  appendProvenanceAudit(root, { kind: "new" });
  appendProvenanceAudit(root, { kind: "newer" });
  assert.ok(fs.readFileSync(provenanceLog(root), "utf8").startsWith(old));
  assert.equal((await logState(root)).ok, true);
  fs.writeFileSync(provenanceLog(root), fs.readFileSync(provenanceLog(root), "utf8").replace("2026-01-02", "2026-01-03"));
  assert.equal((await logState(root)).ok, false);
});

test("a provenance entry that can't be written is reported by the memory check and /health", async (t) => {
  const root = sealedRepo();
  const daemon = await startTestDaemon(root, { writeEnabled: true });
  try {
    const errors = t.mock.method(console, "error", () => {});
    const append = fs.appendFileSync;
    t.mock.method(require("fs"), "appendFileSync", (p: any, d: any, o: any) => {
      if (String(p).endsWith("audit.ndjson")) throw new Error("ENOSPC");
      append(p, d, o);
    });
    appendProvenanceAudit(root, { kind: "lost" });
    assert.match(String(errors.mock.calls[0].arguments[0]), /NOT written \(lost\): ENOSPC/);
    assert.match((await logState(root)).warnings[0], /could not be written/);
    const health = (await httpRequest(daemon.port, "GET", "/health/detail")).json as any;
    assert.match(JSON.stringify(health), /provenance_log_problem.*could not be written/);
    t.mock.restoreAll();
    appendProvenanceAudit(root, { kind: "fine" });
    assert.equal((await logState(root)).ok, true);
  } finally {
    daemon.close();
  }
});

// ─── Found in review ────────────────────────────────────────────────────────

test("a stale lock that can't be deleted ends in a timeout, not an endless loop", () => {
  const lock = path.join(sealedRepo(), "x.lock");
  fs.mkdirSync(path.join(lock, "in-the-way"), { recursive: true }); // rm without recursive fails on it
  fs.utimesSync(lock, new Date(0), new Date(0));
  assert.throws(() => withFileLock(lock, () => "ran", { waitMs: 100, timeoutMessage: "gave up" }), /gave up/);
});

test("a second loss locks again, also when the ledger was restarted before", async () => {
  const root = sealedRepo();
  fs.rmSync(ledgerFile(root));
  assert.equal((await unlock(root)).ok, true);
  const daemon = new Ledger(root);
  daemon.append("d", "one");
  const lines = fs.readFileSync(ledgerFile(root), "utf8").trim().split("\n");
  fs.writeFileSync(ledgerFile(root), lines[0] + "\n"); // still starts with ledger.restarted
  daemon.append("d", "two");
  assert.equal(readGovernanceLock(root).locked, true);
});

test("a chain tip lost again after an accepted loss is noticed again", async () => {
  const root = sealedRepo();
  for (let i = 0; i < 3; i++) await refusal(root);
  fs.rmSync(tipFile(root));
  assert.equal((await unlock(root, (await unlock(root)).confirm)).ok, true);
  await refusal(root);
  fs.rmSync(newest(root));
  fs.rmSync(tipFile(root));
  assert.equal((await verifyKintsugiIntegrity(root)).ok, false);
});

test("all records and the tip deleted are noticed, also without any policy change", async () => {
  const root = sealedRepo();
  await refusal(root);
  fs.rmSync(path.dirname(recordsDir(root)), { recursive: true });
  assert.match((await verifyKintsugiIntegrity(root)).warnings.join(), /All Kintsugi records are missing/);
  assert.equal((await unlock(root, (await unlock(root)).confirm)).ok, true);
  assert.equal((await verifyKintsugiIntegrity(root)).ok, true);
});

test("a failed write doesn't erase the sign that the chain tip was missing", async (t) => {
  const root = sealedRepo();
  for (let i = 0; i < 3; i++) await refusal(root);
  fs.rmSync(newest(root));
  fs.rmSync(tipFile(root));
  const write = fs.writeFileSync;
  t.mock.method(require("fs"), "writeFileSync", (p: any, d: any, o: any) => {
    if (String(p).includes(`records${path.sep}2`)) throw new Error("ENOSPC");
    write(p, d, o);
  });
  await assert.rejects(() => refusal(root), /ENOSPC/);
  t.mock.restoreAll();
  assert.equal((await verifyKintsugiIntegrity(root)).ok, false);
});

test("a loss accepted while the policy could not be reset still needs the reset", async (t) => {
  const root = sealedRepo();
  await raiseTolerance(root);
  await refusal(root);
  fs.rmSync(newest(root));
  const { confirm } = await unlock(root);
  const rename = fs.renameSync;
  t.mock.method(require("fs"), "renameSync", (a: any, b: any) => {
    if (String(b).endsWith("active.policy.json")) throw new Error("EPERM");
    rename(a, b);
  });
  await assert.rejects(() => unlock(root, confirm), /EPERM/);
  t.mock.restoreAll();
  assert.equal(readGovernanceLock(root).locked, true, "nothing else runs until the reset is done");
  await proposeFixes(ctx(root), { apply: true, suggestionId: "enable-strictPreflightForArtifactWrites" });
  assert.equal((await verifyKintsugiIntegrity(root)).ok, false, "another policy change is not the reset");
  assert.equal((await unlock(root, undefined, { approval: { ...typed, confirm: undefined } })).error, "HIL_REQUIRED");
  assert.equal((await unlock(root)).ok, true);
  assert.equal(getKintsugiPolicy(root).riskTolerance, "WITHIN_TOLERANCE");
  assert.equal((await verifyKintsugiIntegrity(root)).ok, true);
});

test("an old provenance log with a broken first line doesn't stop the check", async () => {
  const root = sealedRepo();
  fs.writeFileSync(provenanceLog(root), '{"ts":"2026\n{"ts":"x","kind":"genesis.created"}\n');
  appendProvenanceAudit(root, { kind: "new" });
  assert.equal((await logState(root)).ok, true);
});

test("incomplete receipts found one at a time still add up to an error", () => {
  const root = sealedRepo();
  const severities = [1, 2, 3].map((i) => {
    fs.mkdirSync(path.join(root, ".auernyx", "receipts", `${1000 + i}-aaaaaaaaaaaa`), { recursive: true });
    return runSentinelScan(root, "s", { writeEnabled: true }).infractions.filter((x) => x.rule_id === "FENERIS.RECEIPT.INCOMPLETE").at(-1)?.severity; // the new one is last
  });
  assert.deepEqual(severities, ["warn", "warn", "error"]);
});

test("a decision whose rationale is not text is refused, not saved as a damaged line", async () => {
  const root = sealedRepo();
  appendInfraction(root, infraction("A"));
  const r = (await mondayInfractionReview(ctx(root), { dispositions: [{ infraction_id: "A", decision: "closed", rationale: 42 }] })) as any;
  assert.equal(r.dispositions_written, 0);
  assert.equal(dispositionLogProblem(root), undefined);
});

test("two processes at once: a first start never locks itself, and a check never sees a loss", async () => {
  const dist = path.join(__dirname, "..");
  const node = (code: string, root: string) => promisify(execFile)(process.execPath, ["-e", code, root]);
  for (let i = 0; i < 5; i++) {
    const root = makeServerRepoRoot();
    await Promise.all([1, 2, 3].map(() => node(`require(${JSON.stringify(dist)} + "/core/server.js").createCore(process.argv[1])`, root)));
    assert.equal(readGovernanceLock(root).locked, false, readGovernanceLock(root).reason);
  }
  const root = sealedRepo();
  const writing = node(`const m = require(${JSON.stringify(dist)} + "/core/kintsugi/memory.js"); (async () => { for (let i = 0; i < 150; i++)
    await m.recordRefusal(process.argv[1], { system: "t", requested_action: "a", refusal_reason: "HIL_REQUIRED", policy_refs: [], risk_level: "LOW", what_would_be_required: "x" }); })()`, root);
  let done = false;
  void writing.finally(() => (done = true));
  while (!done) {
    assert.deepEqual((await verifyKintsugiIntegrity(root)).warnings, []);
    await new Promise((r) => setImmediate(r));
  }
  await writing;
});

test("a new record doesn't hide that all earlier ones are gone, and one survivor without a tip is a loss", async () => {
  const root = sealedRepo();
  const first = await refusal(root);
  for (let i = 0; i < 3; i++) await refusal(root);
  for (const f of fs.readdirSync(recordsDir(root))) if (!f.includes(first.refusal_id)) fs.rmSync(path.join(recordsDir(root), f));
  fs.rmSync(tipFile(root));
  assert.equal((await verifyKintsugiIntegrity(root)).ok, false, "one survivor");

  fs.rmSync(path.dirname(recordsDir(root)), { recursive: true });
  await refusal(root);
  assert.equal((await verifyKintsugiIntegrity(root)).ok, false, "a fresh record on top");
  assert.equal((await unlock(root, (await unlock(root)).confirm)).ok, true);
  assert.equal((await verifyKintsugiIntegrity(root)).ok, true);
});

test("a chain tip that can't be read doesn't stop the way out", async (t) => {
  const root = sealedRepo();
  await refusal(root);
  const read = fs.readFileSync;
  let replaced = false;
  const rename = fs.renameSync;
  t.mock.method(require("fs"), "renameSync", (a: any, b: any) => {
    rename(a, b);
    if (String(b) === tipFile(root)) replaced = true; // a new file is ours to read
  });
  t.mock.method(require("fs"), "readFileSync", (p: any, o: any) => {
    if (p === tipFile(root) && !replaced) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    return read(p, o);
  });
  const { confirm } = await unlock(root);
  assert.equal((await unlock(root, confirm)).ok, true);
  assert.equal((await verifyKintsugiIntegrity(root)).ok, true);
});
