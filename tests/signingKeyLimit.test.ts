import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import childProcess from "child_process";
import * as fs from "fs";
import fsModule from "fs";
import * as path from "path";
import { mondaySystemStatus } from "../capabilities/mondaySystemStatus";
import { sha256Hex, stableStringify } from "../core/crypto";
import { readGovernanceLock, writeGovernanceLock } from "../core/governanceLock";
import { getKintsugiPolicy } from "../core/kintsugi/memory";
import { Ledger } from "../core/ledger";
import { planForIntent } from "../core/planner";
import type { CapabilityName } from "../core/policy";
import { runsWithOldKey, SSH_KEYGEN } from "../core/signedApproval";
import { acceptNow, approvalFor, asDaemon, cli, ELEVATE, numberFor, run, setUp, setUpCli, signFor, type Setup } from "./helpers/signedRun";
import { day, sign } from "./helpers/signing";
import { httpRequest, startTestDaemon } from "./helpers/testDaemon";

// The reminder from day 25, the lock from day 30, and the lock when anything about the key is off.

const linux = { skip: process.platform !== "linux" };
const EXPIRED = /^signing_key_expired: .*signing accept-key/;
const OFF = /^signing_key_problem: .*Until this is resolved/;
const limit = (s: Setup) => s.signing.keyLimit(s.root);
const records = (s: Setup) => path.join(s.root, ".auernyx", "provenance", "signing");

function output(r: any) {
  assert.equal(r.ok, true, JSON.stringify(r.refusal));
  return r.result[0].output;
}

async function assertLocked(s: Setup, intent: string, input: unknown, why = EXPIRED) {
  const r = await run(s, intent, input, { ...approvalFor(), allowDirty: true });
  assert.equal(r.refusal?.code, "REFUSE_SYSTEM_LOCKED", `${intent}: ${JSON.stringify(r)}`);
  assert.match(r.refusal!.reason, why);
  assert.ok(r.receipt);
  assert.equal(r.writesStarted, undefined);
}

test("a key from Dec 26: reminder from Jan 20, locked from Jan 25, at local midnight", linux, () => {
  let now = new Date(2026, 11, 26).getTime();
  const s = setUp({ now: () => now, validAfter: "20261226" });
  for (const [at, expected] of [
    [new Date(2026, 11, 26), undefined], [new Date(2027, 0, 19, 23, 59, 59, 999), undefined],
    [new Date(2027, 0, 20), false], [new Date(2027, 0, 24, 23, 59, 59, 999), false],
    [new Date(2027, 0, 25), true], [new Date(2028, 0, 1), true],
  ] as const) {
    now = at.getTime();
    assert.equal(limit(s)?.locked, expected, at.toString());
    if (expected !== undefined) assert.match(limit(s)!.message, /2027-01-25/);
  }
});

test("on day 29 everything still runs", linux, async () => {
  const s = setUp({ validAfter: day(-29) });
  const { plan, number } = numberFor(s, "propose fixes", ELEVATE);
  assert.equal((await run(s, "propose fixes", ELEVATE, signFor(s.root, plan, number, s.keys.key))).ok, true);
});

test("from day 30 every writing command is refused, with a receipt, until a new key is accepted", linux, async () => {
  const s = setUp({ validAfter: day(-30) });
  writeGovernanceLock(s.root, { locked: true, reason: "test" });
  await assertLocked(s, "governance unlock", undefined);
  assert.equal(readGovernanceLock(s.root).locked, true);
  writeGovernanceLock(s.root, { locked: false });
  await assertLocked(s, "propose fixes", ELEVATE);
  await assertLocked(s, "infraction review", undefined);
  const config = path.join(s.root, "config", "allowlist.json");
  const sealed = fs.readFileSync(config, "utf8");
  fs.appendFileSync(config, "\n");
  await assertLocked(s, "provenance reseal", { apply: true, governanceHash: "x" });

  // Nobody is asked to sign what is refused anyway.
  const answer = s.signing.forPlan(planForIntent(s.router, "propose fixes", ELEVATE), s.root);
  assert.equal(answer?.state, "broken");

  // Looking still works, and so does closing the system.
  const dirty = { ...approvalFor(), allowDirty: true };
  assert.ok(output(await run(s, "provenance reseal", {}, dirty)).confirm.governanceHash);
  fs.writeFileSync(config, sealed);
  assert.ok(output(await run(s, "propose fixes", {}, dirty)).suggestions);
  assert.equal(output(await run(s, "propose fixes", { apply: true, suggestionId: "enter-failed-closed" }, dirty)).ok, true);
  assert.equal(getKintsugiPolicy(s.root).riskTolerance, "FAILED_CLOSED");
  await assertLocked(s, "governance unlock", undefined);

  const key = s.keys.makeKey("next");
  s.keys.trust(key);
  await assertLocked(s, "governance unlock", undefined, OFF); // in the key file, but not accepted yet
  const input = { apply: true, why: "scheduled" };
  const { plan, number, keyChange } = numberFor(s, "signing accept-key", input);
  const accepted = output(await run(s, "signing accept-key", input, signFor(s.root, plan, number, key, approvalFor(), undefined, keyChange)));
  assert.deepEqual([accepted.ok, accepted.flagged, accepted.keyLimit], [true, [], undefined]);
  assert.equal(limit(s), undefined);
  const unlock = numberFor(s, "governance unlock", undefined);
  assert.equal((await run(s, "governance unlock", undefined, signFor(s.root, unlock.plan, unlock.number, key))).ok, true);
});

test("which commands run with an old key", () => {
  const cases: Array<[CapabilityName, unknown, boolean]> = [
    ["scanRepo", undefined, true], ["memoryCheck", undefined, true], ["mondaySystemStatus", undefined, true],
    ["approvalKeyAccept", { apply: true }, true],
    ["proposeFixes", {}, true], ["proposeFixes", { apply: true, suggestionId: "enter-failed-closed" }, true],
    ["proposeFixes", ELEVATE, false], ["proposeFixes", { ...ELEVATE, apply: "yes" }, false],
    ["provenanceReseal", {}, true], ["provenanceReseal", { apply: 1 }, false],
    ["governanceSelfTest", undefined, false], ["governanceUnlock", undefined, false], ["baselinePre", undefined, false],
    ["searchDocApply", undefined, false], ["mondayInfractionReview", undefined, false], ["rollbackKnownGood", { action: "list" }, false],
  ];
  for (const [capability, input, runs] of cases) assert.equal(runsWithOldKey(capability, input), runs, `${capability} ${JSON.stringify(input)}`);
});

// Nothing guesses which date or record is right: every write waits until it is resolved.
const append = (s: Setup, ts: Date) =>
  fs.appendFileSync(path.join(s.root, "logs", "ledger.ndjson"), JSON.stringify({ ts: ts.toISOString(), event: "x" }) + "\n");
const minutes = (n: number) => new Date(Date.now() + n * 60_000);
for (const [name, spoil] of [
  ["the key file is missing", (s) => fs.rmSync(s.keys.approversFile)],
  ["the key file is damaged", (s) => fs.writeFileSync(s.keys.approversFile, "junk\n")],
  ["the key file has another date", (s) => s.keys.trust(s.keys.key, day(-1))],
  ["the key file has a date in the future", (s) => s.keys.trust(s.keys.key, day(1))],
  ["the key file has a key that is not accepted", (s) => s.keys.trust(s.keys.makeKey("next"))],
  ["the records are missing", (s) => fs.rmSync(records(s), { recursive: true })],
  ["the records can't be read", (s) => { fs.rmSync(records(s), { recursive: true }); fs.writeFileSync(records(s), "not a folder"); }],
  ["a record was forged with a newer date", (s) => {
    const file = path.join(records(s), "000001.json");
    const old = JSON.parse(fs.readFileSync(file, "utf8"));
    const forged = { ...old, key_change: { ...old.key_change, validAfter: day() }, record_hash: undefined as string | undefined };
    forged.record_hash = sha256Hex(stableStringify(forged));
    fs.writeFileSync(file, JSON.stringify(forged));
    const ledger = path.join(s.root, "logs", "ledger.ndjson");
    fs.writeFileSync(ledger, fs.readFileSync(ledger, "utf8").split(old.record_hash).join(forged.record_hash).split(day(-5)).join(day()));
  }],
  ["the clock is behind the audit ledger", (s) => append(s, minutes(60))],
] as Array<[string, (s: Setup) => void]>) {
  test(`${name}: every write is refused, a Tier 1 one too`, linux, async () => {
    const s = setUp({ validAfter: day(-5) });
    assert.equal(limit(s), undefined);
    spoil(s);
    await assertLocked(s, "infraction review", undefined, OFF);
    await assertLocked(s, "propose fixes", ELEVATE, OFF);
    assert.ok(output(await run(s, "propose fixes", {}, approvalFor())).suggestions);
  });
}

test("the clock: small differences don't count, and a new key is the way out after one that ran ahead", linux, () => {
  const s = setUp();
  append(s, minutes(2));
  assert.equal(limit(s), undefined);
  append(s, minutes(60));
  assert.match(limit(s)!.message, /clock/);
  new Ledger(s.root).append("t", "lifecycle.refused", { intent: "signing.key.accepted" });
  assert.match(limit(s)!.message, /clock/, "typing the name of the event is no way out");
  const key = s.keys.makeKey("next");
  s.keys.trust(key);
  acceptNow(s, key, "lost-key");
  assert.equal(limit(s), undefined);
});

test("CLI: an older daemon that doesn't know the limit gets no write", linux, async () => {
  const s = setUpCli({ validAfter: day(-30) });
  const signing = asDaemon(s.keys);
  signing.keyLimit = () => undefined;
  const daemon = await startTestDaemon(s.root, { writeEnabled: true, signing });
  try {
    const r = await cli(s, { port: daemon.port });
    assert.equal(r.code, 3, r.out);
    assert.match(r.out, /REFUSE_SYSTEM_LOCKED/);
    assert.doesNotMatch(r.out, /You are signing/);
    assert.equal(getKintsugiPolicy(s.root).riskTolerance, "WITHIN_TOLERANCE");
  } finally {
    daemon.close();
  }
});

test("without a key file and without records signing is off, and nothing is locked", linux, () => {
  const s = setUp({ accept: false });
  assert.equal(limit(s)?.locked, true);
  fs.rmSync(s.keys.approversFile);
  append(s, minutes(60));
  assert.equal(limit(s), undefined);
});

test("/health is not ok while the key is too old", linux, async () => {
  for (const [age, code] of [[29, 200], [30, 503]] as const) {
    const s = setUp({ validAfter: day(-age) });
    const daemon = await startTestDaemon(s.root, { writeEnabled: true, signing: asDaemon(s.keys) });
    try {
      assert.equal((await httpRequest(daemon.port, "GET", "/health")).status, code);
    } finally {
      daemon.close();
    }
  }
});

// Counts the ssh-keygen starts that check a signature. status: what it answers instead of really running.
function countChecks(t: TestContext, status?: number | null) {
  const real = childProcess.spawnSync;
  const mock = t.mock.method(childProcess, "spawnSync", ((...args: Parameters<typeof real>) =>
    status === undefined ? real(...args) : { status }) as typeof real);
  return () => mock.mock.calls.filter((c) => (c.arguments[1] as readonly string[] | undefined)?.includes("verify")).length;
}

test("/health starts ssh-keygen once, not on every request, and still sees a change at once", linux, async (t) => {
  const s = setUp();
  const checks = countChecks(t);
  const daemon = await startTestDaemon(s.root, { writeEnabled: true, signing: asDaemon(s.keys) });
  const health = async () => (await httpRequest(daemon.port, "GET", "/health")).status;
  try {
    for (let i = 0; i < 5; i++) {
      assert.equal(await health(), 200);
      assert.equal((await httpRequest(daemon.port, "GET", "/health/detail")).status, 200);
    }
    assert.equal(checks(), 1);

    for (const file of [path.join(records(s), "000001.json"), s.keys.approversFile]) {
      const good = fs.readFileSync(file, "utf8");
      fs.writeFileSync(file, good.replace(/"reason": "test"|valid-after="\d+"/, "edited"));
      assert.equal(await health(), 503, file);
      await assertLocked(s, "infraction review", undefined, OFF);
      fs.writeFileSync(file, good);
      assert.equal(await health(), 200, file);
    }
  } finally {
    daemon.close();
  }
});

test("a remembered good answer doesn't cover another signature, also when every hash was made to fit", linux, (t) => {
  const s = setUp();
  assert.equal(limit(s), undefined);
  const checks = countChecks(t);
  const file = path.join(records(s), "000001.json");
  const old = JSON.parse(fs.readFileSync(file, "utf8"));
  const forged = { ...old, signature: sign("something else", s.keys.key), record_hash: undefined as string | undefined };
  forged.record_hash = sha256Hex(stableStringify(forged));
  fs.writeFileSync(file, JSON.stringify(forged));
  for (const name of fs.readdirSync(s.root, { recursive: true, encoding: "utf8" })) {
    const twin = path.join(s.root, name);
    if (name.startsWith(".git" + path.sep) || !fs.statSync(twin).isFile()) continue;
    const text = fs.readFileSync(twin, "utf8");
    if (text.includes(old.record_hash)) fs.writeFileSync(twin, text.split(old.record_hash).join(forged.record_hash));
  }
  for (const n of [1, 2]) {
    assert.match(limit(s)!.message, /the signature on key record 1 is wrong/);
    assert.equal(checks(), n, "a wrong answer is not remembered");
  }
});

for (const [status, problem] of [[255, /is wrong/], [127, /could not be checked/], [null, /could not be checked/]] as const) {
  test(`ssh-keygen ends with ${status}: that answer is not remembered`, linux, (t) => {
    const s = setUp();
    const checks = countChecks(t, status);
    for (const n of [1, 2, 3]) {
      assert.match(limit(s)!.message, problem);
      assert.equal(checks(), n);
    }
    t.mock.restoreAll();
    assert.equal(limit(s), undefined);
  });
}

test("/health asks a failing ssh-keygen once a minute, a command every time, and nobody without the secret", linux, async (t) => {
  const s = setUp();
  const daemon = await startTestDaemon(s.root, { writeEnabled: true, signing: asDaemon(s.keys) });
  const health = async () => (await httpRequest(daemon.port, "GET", "/health")).status;
  try {
    assert.equal(limit(setUp()), undefined); // another repo's answer pushes out the good one that was remembered
    let checks = countChecks(t, 255);
    assert.equal((await httpRequest(daemon.port, "GET", "/health/detail", { noSecret: true })).status, 401);
    assert.equal(checks(), 0, "no secret, no work");
    for (let i = 0; i < 5; i++) {
      assert.equal(await health(), 503);
      assert.match(((await httpRequest(daemon.port, "GET", "/health/detail")).json as any).tree.trunk.signing_key.message, /is wrong/);
    }
    assert.equal(checks(), 1);
    assert.equal(limit(s)?.locked, true);
    assert.equal(checks(), 2, "a command asks again");

    const real = performance.now.bind(performance);
    const clock = t.mock.method(performance, "now", () => real() + 61_000);
    assert.equal(await health(), 503);
    assert.equal(checks(), 3, "a minute later /health asks again");
    clock.mock.restore();

    // It works again: the command sees it at once, and /health from then on.
    t.mock.restoreAll();
    checks = countChecks(t);
    assert.equal(limit(s), undefined);
    assert.equal(await health(), 200);
    assert.equal(checks(), 1);
  } finally {
    daemon.close();
  }
});

test("a remembered good answer ends when ssh-keygen is replaced or gone", linux, (t) => {
  const s = setUp();
  assert.equal(limit(s), undefined);
  const real = fsModule.statSync;
  let program: unknown = { ...real(SSH_KEYGEN), mtimeMs: 1 };
  t.mock.method(fsModule, "statSync", ((file: fs.PathLike, ...rest: []) => (file === SSH_KEYGEN ? program : real(file, ...rest))) as typeof real);
  const replaced = countChecks(t);
  assert.equal(limit(s), undefined);
  assert.equal(limit(s), undefined);
  assert.equal(replaced(), 1);
  program = undefined;
  countChecks(t, null); // what a start gives when the program is gone
  assert.match(limit(s)!.message, /could not be checked/);
});

test("the signature on a command is checked for real every time", linux, (t) => {
  const s = setUp();
  assert.equal(limit(s), undefined);
  const checks = countChecks(t);
  const { plan, number } = numberFor(s, "propose fixes", ELEVATE);
  const step = plan.steps[0];
  const action = { repoRoot: s.root, capability: step.tool.name, planId: plan.planId, stepId: step.id };
  const approval = signFor(s.root, plan, number, s.keys.key);
  assert.equal(checks(), 0);
  assert.ok(s.signing.check(action, step.input, approval));
  assert.equal(checks(), 1);
  assert.throws(() => s.signing.check(action, step.input, approval), /already used/);
  assert.equal(checks(), 2);
});

test("accepting a key that is already old says so", linux, async () => {
  const s = setUp({ accept: false, validAfter: day(-30) });
  const shown = output(await run(s, "signing accept-key", {}, approvalFor()));
  assert.equal(shown.preview, true);
  assert.match(shown.keyLimit, EXPIRED);
});

test("monday status shows it", linux, async () => {
  for (const [age, alert, locked] of [[24, undefined, undefined], [25, "SIGNING_KEY_DUE", false], [30, "SIGNING_KEY_LOCKED", true]] as const) {
    const s = setUp({ validAfter: day(-age) });
    const shown = (await mondaySystemStatus({ repoRoot: s.root, sessionId: "t", signing: s.signing })) as any;
    assert.deepEqual(shown.alerts.filter((a: string) => a.startsWith("SIGNING")), alert ? [alert] : []);
    assert.equal(shown.signing_key?.locked, locked);
    if (alert) assert.equal(shown.status, "ATTENTION_REQUIRED");
  }
});

test("the daemon says it when it starts", linux, async (t) => {
  const said = t.mock.method(console, "error", () => undefined);
  const s = setUp({ validAfter: day(-25) });
  const daemon = await startTestDaemon(s.root, { writeEnabled: true, signing: asDaemon(s.keys) });
  daemon.close();
  assert.ok(said.mock.calls.some((c) => /^WARNING: The key for signed approvals must be changed before/.test(String(c.arguments[0]))));
});

for (const via of ["local", "daemon"]) {
  test(`CLI (${via}): reminds, also on a command that only looks`, linux, async () => {
    const s = setUpCli({ validAfter: day(-25) });
    const daemon = via === "daemon" ? await startTestDaemon(s.root, { writeEnabled: true, signing: asDaemon(s.keys) }) : null;
    try {
      const look = await cli(s, { port: daemon?.port, terminal: false, words: ["propose"] });
      assert.equal(look.code, 0, look.out);
      assert.match(look.out, /WARNING: The key for signed approvals must be changed before \d{4}-\d\d-\d\d\./);
    } finally {
      daemon?.close();
    }
  });

  test(`CLI (${via}): once locked it never asks for the passphrase`, linux, async () => {
    const s = setUpCli({ validAfter: day(-30) });
    const daemon = via === "daemon" ? await startTestDaemon(s.root, { writeEnabled: true, signing: asDaemon(s.keys) }) : null;
    try {
      const r = await cli(s, { port: daemon?.port });
      assert.equal(r.code, 3, r.out);
      assert.match(r.out, /REFUSE_SYSTEM_LOCKED[\s\S]*signing_key_expired/);
      assert.doesNotMatch(r.out, /passphrase|You are signing/);
      assert.equal((await cli(s, { port: daemon?.port, terminal: false, words: ["propose"] })).code, 0);
    } finally {
      daemon?.close();
    }
  });
}
