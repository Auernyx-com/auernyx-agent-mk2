import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "fs";
import * as path from "path";
import { mondaySystemStatus } from "../capabilities/mondaySystemStatus";
import { sha256Hex, stableStringify } from "../core/crypto";
import { readGovernanceLock, writeGovernanceLock } from "../core/governanceLock";
import { getKintsugiPolicy } from "../core/kintsugi/memory";
import { planForIntent } from "../core/planner";
import type { CapabilityName } from "../core/policy";
import { runsWithOldKey } from "../core/signedApproval";
import { acceptNow, approvalFor, asDaemon, cli, ELEVATE, numberFor, run, setUp, setUpCli, signFor, type Setup } from "./helpers/signedRun";
import { day } from "./helpers/signing";
import { httpRequest, startTestDaemon } from "./helpers/testDaemon";

// The reminder from day 25 and the lock from day 30.

const linux = { skip: process.platform !== "linux" };
const EXPIRED = /^signing_key_expired: .*signing accept-key/;
const limit = (s: Setup) => s.signing.keyLimit(s.root);
const records = (s: Setup) => path.join(s.root, ".auernyx", "provenance", "signing");

function output(r: any) {
  assert.equal(r.ok, true, JSON.stringify(r.refusal));
  return r.result[0].output;
}

async function assertLocked(s: Setup, intent: string, input: unknown) {
  const r = await run(s, intent, input, { ...approvalFor(), allowDirty: true });
  assert.equal(r.refusal?.code, "REFUSE_SYSTEM_LOCKED", `${intent}: ${JSON.stringify(r)}`);
  assert.match(r.refusal!.reason, EXPIRED);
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
    if (expected !== undefined) assert.equal(limit(s)!.lockedFrom, "2027-01-25");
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
  await assertLocked(s, "governance unlock", undefined); // in the key file, but not accepted yet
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

test("a missing or damaged key file, or a new key that is not accepted, doesn't stop the clock", linux, async () => {
  const s = setUp({ validAfter: day(-30) });
  s.keys.trust(s.keys.makeKey("next"));
  assert.equal(limit(s)?.locked, true);
  fs.writeFileSync(s.keys.approversFile, "junk\n");
  assert.equal(limit(s)?.locked, true);
  fs.rmSync(s.keys.approversFile);
  await assertLocked(s, "infraction review", undefined);
  // Nor do lost records: the ledgers still know the date.
  fs.rmSync(records(s), { recursive: true });
  assert.equal(limit(s)?.locked, true);
});

test("without a record the date in the key file counts; without either there is no limit", linux, () => {
  const s = setUp({ accept: false, validAfter: day(-30) });
  assert.equal(limit(s)?.locked, true);
  fs.rmSync(s.keys.approversFile);
  assert.equal(limit(s), undefined);
});

test("a newer date written into the repo wins no time", linux, () => {
  const s = setUp({ validAfter: day(-30) });
  const file = path.join(records(s), "000001.json");
  const old = JSON.parse(fs.readFileSync(file, "utf8"));
  const forged = { ...old, key_change: { ...old.key_change, validAfter: day() }, record_hash: undefined as string | undefined };
  forged.record_hash = sha256Hex(stableStringify(forged));
  fs.writeFileSync(file, JSON.stringify(forged));
  const ledger = path.join(s.root, "logs", "ledger.ndjson");
  fs.writeFileSync(ledger, fs.readFileSync(ledger, "utf8").split(old.record_hash).join(forged.record_hash).split(day(-30)).join(day()));
  assert.equal(limit(s)?.locked, true);
});

for (const next of ["gone", "a new key"]) {
  test(`records that don't agree win no time either (key file: ${next})`, linux, async () => {
    const s = setUp({ validAfter: day(-30) });
    const file = path.join(records(s), "000001.json");
    const forged = { ...JSON.parse(fs.readFileSync(file, "utf8")), reason: "nicer", record_hash: undefined as string | undefined };
    forged.record_hash = sha256Hex(stableStringify(forged));
    fs.writeFileSync(file, JSON.stringify(forged));
    const ledger = path.join(s.root, "logs", "ledger.ndjson");
    fs.writeFileSync(ledger, fs.readFileSync(ledger, "utf8").split("\n").filter((l) => !l.includes("signing.key.accepted")).join("\n"));
    if (next === "gone") fs.rmSync(s.keys.approversFile);
    else s.keys.trust(s.keys.makeKey("next"));
    await assertLocked(s, "infraction review", undefined);
  });
}

test("lost records of a changed key don't bring the old key's date back", linux, () => {
  const s = setUp({ validAfter: day(-40) });
  const key = s.keys.makeKey("next");
  s.keys.trust(key);
  acceptNow(s, key, "scheduled");
  fs.rmSync(records(s), { recursive: true });
  assert.equal(limit(s), undefined);
});

test("the reminder names the day the lock really comes", linux, () => {
  const s = setUp({ validAfter: day(-25) });
  s.keys.trust(s.keys.makeKey("next"), day(-29));
  assert.equal(limit(s)!.lockedFrom!.replace(/-/g, ""), day(1));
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

test("records that can't be read count as too old", linux, () => {
  const s = setUp();
  fs.rmSync(records(s), { recursive: true });
  fs.writeFileSync(records(s), "not a folder");
  assert.equal(limit(s)?.locked, true);
  assert.match(limit(s)!.message, /^signing_records_unreadable: .*A new key does not help$/);
});

test("accepting a key that is already old says so", linux, async () => {
  const s = setUp({ accept: false, validAfter: day(-30) });
  const shown = output(await run(s, "signing accept-key", {}, approvalFor()));
  assert.equal(shown.preview, true);
  assert.match(shown.keyLimit, EXPIRED);
});

test("monday status shows it", linux, async () => {
  for (const [age, alert, locked] of [[24, undefined, undefined], [25, "SIGNING_KEY_DUE", false], [30, "SIGNING_KEY_EXPIRED", true]] as const) {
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
    const s = setUpCli({ accept: false });
    s.keys.trust(s.keys.key, day(-25));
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
    const s = setUpCli({ accept: false });
    s.keys.trust(s.keys.key, day(-30));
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
