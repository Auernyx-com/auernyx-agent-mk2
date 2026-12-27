import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "fs";
import * as path from "path";
import { appendRecord, getKintsugiPolicy, readFailures, verifyKintsugiIntegrity } from "../core/kintsugi/memory";
import { readGovernanceLock, writeGovernanceLock } from "../core/governanceLock";
import { infractionStorePath } from "../core/feneris";
import { Ledger } from "../core/ledger";
import { runLifecycle } from "../core/runLifecycle";
import { verifyLedgerIntegrity } from "../core/integrity";
import { getTrulyOpenInfractions } from "../core/monday";
import { planForIntent } from "../core/planner";
import { hasBeenSealed } from "../core/sealState";
import { verifyProvenance } from "../core/provenance";
import { readKeyRecords, type KeyRecord } from "../core/signingRecords";
import { verifySignature } from "../core/signingKey";
import { acceptNow, approvalFor, asDaemon, cli, ELEVATE, numberFor, run, setUp, setUpCli, signFor, type Setup } from "./helpers/signedRun";
import { day, makeSigning } from "./helpers/signing";
import { httpRequest, startTestDaemon } from "./helpers/testDaemon";

const linux = { skip: process.platform !== "linux" };
const FLAG = "FENERIS.SIGNING.KEY_CHANGE";

const dir = (s: Setup) => path.join(s.root, ".auernyx", "provenance", "signing");
const file = (s: Setup, seq: number) => path.join(dir(s), `${String(seq).padStart(6, "0")}.json`);
const record = (s: Setup, seq: number): KeyRecord => JSON.parse(fs.readFileSync(file(s, seq), "utf8"));
const open = (s: Setup) => getTrulyOpenInfractions(s.root).map((i) => i.rule_id);
const status = (s: Setup) => s.signing.status(s.root) as { state: string; problem?: string };
const out = (r: any) => {
  assert.equal(r.ok, true, JSON.stringify(r.refusal));
  return r.result[0].output;
};

async function accept(s: Setup, key: string, why?: string, more: object = {}) {
  const input = { apply: true, ...(why ? { why } : {}) };
  const { plan, number, keyChange } = numberFor(s, "signing accept-key", input);
  return run(s, "signing accept-key", input, signFor(s.root, plan, number, key, { ...approvalFor(), allowDirty: true, ...more }, undefined, keyChange));
}

// A covered command with a good signature.
async function elevate(s: Setup, key = s.keys.key, reason = "test") {
  const { plan, number } = numberFor(s, "propose fixes", ELEVATE);
  return run(s, "propose fixes", ELEVATE, signFor(s.root, plan, number, key, { ...approvalFor(reason), allowDirty: true }));
}

async function assertClosed(s: Setup, why: RegExp) {
  assert.equal(status(s).state, "broken");
  assert.match(status(s).problem!, why);
  assert.equal(s.signing.forPlan(planForIntent(s.router, "propose fixes", ELEVATE), s.root)?.state, "broken");
  const r = await run(s, "propose fixes", ELEVATE, approvalFor());
  assert.equal(r.refusal?.code, "REFUSE_SYSTEM_LOCKED");
  assert.match(r.refusal!.reason, why);
  assert.ok(r.receipt);
}

// Puts another key in the key file.
function newKey(s: Setup, name = "next", validAfter?: string): string {
  const key = s.keys.makeKey(name);
  s.keys.trust(key, validAfter);
  return key;
}

test("a key counts only once it is accepted; the first record starts signing", linux, async () => {
  const s = setUp({ accept: false });
  await assertClosed(s, /has not been accepted here yet.*signing accept-key/);

  const r = await accept(s, s.keys.key);
  const answer = out(r);
  assert.deepEqual([answer.ok, answer.why, answer.firstKey, answer.flagged, answer.warnings], [true, "start", true, [], undefined]);
  const first = record(s, 1);
  assert.equal(first.record_hash, answer.accepted.record_hash);
  assert.equal(first.key_change.previousRecord, null);
  assert.ok(first.key_change.seal && first.key_change.lastLedgerEntry);
  assert.equal(verifySignature(first.key, first.signed_text, first.signature), "good");
  assert.equal(fs.readFileSync(path.join(r.receipt!.dirPath, "signed-approval.step-1.txt"), "utf8"), first.signed_text);

  const twin = (await readFailures(s.root)).filter((k) => k.normalized_error_code === "SIGNING_KEY_CHANGE");
  assert.deepEqual(twin.map((k: any) => [k.risk_level, k.change_set.record.to]), [["CONTROLLED", first.record_hash]]);
  assert.equal((await verifyKintsugiIntegrity(s.root)).ok, true);
  assert.match(fs.readFileSync(path.join(s.root, "logs", "ledger.ndjson"), "utf8"), new RegExp(`signing\\.key\\.accepted.*${first.record_hash}`));
  assert.equal(verifyLedgerIntegrity(s.root).ok, true);

  assert.equal(status(s).state, "on");
  assert.equal((await elevate(s)).ok, true);
  assert.deepEqual(open(s), []);
  assert.equal(out(await accept(s, s.keys.key)).nothingToAccept, true);
  assert.equal(fs.readdirSync(dir(s)).length, 1);
});

test("accepting needs a signature made with the new key", linux, async () => {
  const s = setUp();
  const old = s.keys.key;
  newKey(s);
  const unsigned = await run(s, "signing accept-key", { apply: true, why: "scheduled" }, approvalFor());
  assert.equal(unsigned.refusal?.code, "REFUSE_NO_AUTHORITY");
  assert.deepEqual(open(s), []);
  assert.equal((await accept(s, old, "scheduled")).refusal?.code, "REFUSE_NO_AUTHORITY");
  assert.deepEqual(open(s), ["FENERIS.REFUSAL.WRONG_SIGNATURE"]);
  assert.equal(fs.readdirSync(dir(s)).length, 1);
});

test("without a key file there is nothing to accept, signed or not", linux, async () => {
  const s = setUp({ accept: false });
  fs.rmSync(s.keys.approversFile);
  const r = await run(s, "signing accept-key", { apply: true }, approvalFor());
  assert.match(r.refusal!.reason, /no key to accept/);
  assert.equal(out(await run(s, "signing accept-key", {}, approvalFor())).error, "NO_USABLE_KEY");
});

test("the extra field is the one the checking side gave with the number, and still true", linux, async () => {
  const s = setUp({ accept: false });
  const input = { apply: true };
  const made = numberFor(s, "signing accept-key", input);
  const other = signFor(s.root, made.plan, made.number, s.keys.key, undefined, undefined, { ...made.keyChange!, previousRecord: "0".repeat(64) });
  assert.match((await run(s, "signing accept-key", input, other)).refusal!.reason, /another key change/);

  const early = numberFor(s, "signing accept-key", input);
  const signed = signFor(s.root, early.plan, early.number, s.keys.key, undefined, undefined, early.keyChange);
  acceptNow(s);
  assert.match((await run(s, "signing accept-key", input, signed)).refusal!.reason, /changed since it was signed/);

  // An ordinary command never carries the field.
  const plain = numberFor(s, "propose fixes", ELEVATE);
  const extra = signFor(s.root, plain.plan, plain.number, s.keys.key, undefined, undefined, early.keyChange);
  assert.match((await run(s, "propose fixes", ELEVATE, extra)).refusal!.reason, /another key change/);
});

test("the preview shows what would happen and accepts nothing", linux, async () => {
  const s = setUp({ validAfter: day(-3) });
  newKey(s);
  const shown = out(await run(s, "signing accept-key", { why: "scheduled" }, { ...approvalFor(), identity: undefined }));
  assert.equal(shown.preview, true);
  assert.equal(shown.replaces.validAfter, day(-3));
  assert.match(shown.flagged[0], /not 25 days old yet/);
  assert.equal(fs.readdirSync(dir(s)).length, 1);
  assert.equal(readKeyRecords(s.root).known.length, 1);
  await assertClosed(s, /another key or date/);
});

// Section 4: reasons and flags.

for (const [why, age, flagged] of [
  ["scheduled", 25, false], ["scheduled", 24, true], ["lost-key", 0, false], ["breach", 0, false], ["other", 29, true],
] as const) {
  test(`a change for "${why}" on day ${age} is ${flagged ? "" : "not "}flagged`, linux, async () => {
    const s = setUp({ validAfter: day(-age) });
    const key = newKey(s);
    const answer = out(await accept(s, key, why));
    assert.equal(answer.ok, true, JSON.stringify(answer));
    assert.equal(answer.flagged.length, flagged ? 1 : 0);
    assert.deepEqual(open(s), flagged ? [FLAG] : []);
    assert.deepEqual([record(s, 2).why, record(s, 2).flagged.length], [why, flagged ? 1 : 0]);
    const twin = (await readFailures(s.root)).filter((k) => k.normalized_error_code === "SIGNING_KEY_CHANGE").pop() as any;
    assert.equal(twin.risk_level, flagged ? "ELEVATED" : "CONTROLLED");
    assert.equal((await elevate(s, key)).ok, true);
    assert.match((await elevate(s, s.keys.key)).refusal!.reason, /signature is wrong/);
  });
}

test("a change needs a reason, and one of the known ones", linux, async () => {
  const s = setUp();
  const key = newKey(s);
  assert.equal(out(await accept(s, key)).error, "WHY_REQUIRED");
  assert.equal(out(await accept(s, key, "because")).error, "WHY_UNKNOWN");
  assert.equal(fs.readdirSync(dir(s)).length, 1);
});

test("breach: the answer and the record list what the old key approved here", linux, async () => {
  const s = setUp();
  assert.equal((await elevate(s, s.keys.key, "was that me?")).ok, true);
  const key = newKey(s);
  const answer = out(await accept(s, key, "breach"));
  const list = answer.oldKeyApprovals;
  assert.equal(list.complete, true);
  assert.deepEqual(list.approvals.map((a: any) => [a.command, a.reason]), [["proposeFixes", "was that me?"]]);
  assert.match(list.approvals[0].plan, /^[0-9a-f]{64}$/);
  assert.deepEqual(record(s, 2).old_key_approvals, list);
});

test("breach with a damaged audit ledger says the list may not be complete", linux, async () => {
  const s = setUp();
  await elevate(s, s.keys.key, "original");
  const ledger = path.join(s.root, "logs", "ledger.ndjson");
  fs.writeFileSync(ledger, fs.readFileSync(ledger, "utf8").replace("original", "changed!"));
  const answer = out(await accept(s, newKey(s), "breach"));
  assert.equal(answer.oldKeyApprovals.complete, false);
  assert.match(answer.warnings.join(), /may not be complete/);
});

test("breach with the end of the audit ledger cut off says the list may not be complete", linux, async () => {
  const s = setUp();
  await elevate(s, s.keys.key, "cut off");
  const ledger = path.join(s.root, "logs", "ledger.ndjson");
  const lines = fs.readFileSync(ledger, "utf8").split("\n");
  fs.writeFileSync(ledger, lines.slice(0, lines.findIndex((l) => l.includes("approval.signed"))).join("\n") + "\n");
  const list = out(await accept(s, newKey(s), "breach")).oldKeyApprovals;
  assert.deepEqual([list.complete, list.approvals], [false, []]);
});

// Section 3: records that were edited or deleted.

for (const [name, spoil, why] of [
  ["the newest record is edited", (s: Setup) => fs.writeFileSync(file(s, 2), JSON.stringify({ ...record(s, 2), reason: "nicer" })), /key record 2 is damaged or was edited/],
  ["the newest record is deleted", (s: Setup) => fs.rmSync(file(s, 2)), /key record 2 is missing/],
  ["an older record is deleted", (s: Setup) => fs.rmSync(file(s, 1)), /before number 2 is missing/],
  ["all records are deleted", (s: Setup) => fs.rmSync(dir(s), { recursive: true }), /the key records are missing/],
] as const) {
  test(`${name}: covered commands are refused until it is put back or accepted again`, linux, async () => {
    const s = setUp();
    const key = newKey(s);
    acceptNow(s, key, "lost-key");
    const backup = `${dir(s)}.backup`;
    fs.cpSync(dir(s), backup, { recursive: true });

    spoil(s);
    await assertClosed(s, why);
    fs.rmSync(dir(s), { recursive: true, force: true });
    fs.cpSync(backup, dir(s), { recursive: true });
    assert.equal(status(s).state, "on");

    spoil(s);
    const before = fs.existsSync(dir(s)) ? fs.readdirSync(dir(s)).map((n) => [n, fs.readFileSync(path.join(dir(s), n), "utf8")]) : [];
    const answer = out(await accept(s, key, "lost-key"));
    assert.equal(answer.ok, true, JSON.stringify(answer));
    assert.match(answer.recordsProblem, why);
    assert.equal(answer.accepted.seq, 3);
    assert.match(record(s, 3).restart!.problem, why);
    assert.deepEqual(open(s), [FLAG]);
    for (const [n, text] of before) assert.equal(fs.readFileSync(path.join(dir(s), n), "utf8"), text, "old records stay as they are");
    assert.equal(status(s).state, "on", status(s).problem);

    // The new chain is checked like the first one.
    acceptNow(s, newKey(s, "third"), "lost-key");
    assert.equal(record(s, 4).restart, undefined);
    fs.rmSync(file(s, 4));
    await assertClosed(s, /key record 4 is missing/);
  });
}

test("a record with a new hash but no twin, or a signature that is not its key's, is not believed", linux, async () => {
  const { sha256Hex, stableStringify } = await import("../core/crypto");
  const s = setUp();
  const forged = { ...record(s, 1), reason: "nicer", record_hash: undefined as string | undefined };
  forged.record_hash = sha256Hex(stableStringify(forged));
  fs.writeFileSync(file(s, 1), JSON.stringify(forged));
  await assertClosed(s, /key record 1 is missing or was replaced/);

  // Both ledgers know this one, but the approver never signed it.
  const t = setUp();
  const bad = { ...record(t, 1), signature: "junk", record_hash: undefined as string | undefined };
  bad.record_hash = sha256Hex(stableStringify(bad));
  const swap = (p: string) => fs.writeFileSync(p, fs.readFileSync(p, "utf8").split(record(t, 1).record_hash).join(bad.record_hash));
  const kintsugi = path.join(t.root, ".auernyx", "kintsugi", "ledger", "records");
  fs.readdirSync(kintsugi).filter((n) => n.endsWith(".json")).forEach((n) => swap(path.join(kintsugi, n)));
  swap(path.join(t.root, "logs", "ledger.ndjson"));
  fs.writeFileSync(file(t, 1), JSON.stringify(bad));
  await assertClosed(t, /signature on key record 1 is wrong/);
});

test("one ledger is enough to notice that all records are gone", linux, async () => {
  for (const other of [["logs", "ledger.ndjson"], [".auernyx", "kintsugi", "ledger", "records"]]) {
    const s = setUp();
    fs.rmSync(dir(s), { recursive: true });
    fs.rmSync(path.join(s.root, ...other), { recursive: true });
    assert.match(status(s).problem!, /the key records are missing/);
  }
});

test("a missing key file never turns signing off again once it has started", linux, async () => {
  const s = setUp();
  fs.rmSync(s.keys.approversFile);
  await assertClosed(s, /is missing, but signed approvals have started here/);
  fs.rmSync(dir(s), { recursive: true });
  await assertClosed(s, /is missing, but signed approvals have started here/);
});

test("an earlier key is never accepted again, also when the records are lost", linux, async () => {
  const s = setUp();
  acceptNow(s, newKey(s), "lost-key");
  s.keys.trust(s.keys.key);
  assert.equal(out(await accept(s, s.keys.key, "other")).error, "KEY_REVOKED");
  fs.rmSync(dir(s), { recursive: true });
  assert.equal(out(await accept(s, s.keys.key, "other")).error, "KEY_REVOKED");
  assert.equal(status(s).state, "broken");
});

for (const where of ["a record file", "an audit ledger line", "a Kintsugi record"]) {
  test(`${where} planted for another key is a problem, but does not revoke the good key`, linux, async () => {
    const s = setUp();
    const other = setUp();
    acceptNow(other, newKey(other), "lost-key"); // another install's record 2, valid there
    if (where === "a record file") fs.copyFileSync(file(other, 2), file(s, 2));
    else if (where === "an audit ledger line") {
      const { record_hash: hash, key_change: { key, validAfter } } = record(other, 2);
      new Ledger(s.root).append("x", "signing.key.accepted", { seq: 2, hash, key, validAfter });
    } else {
      const twin = (await readFailures(other.root)).filter((k) => k.normalized_error_code === "SIGNING_KEY_CHANGE").pop()!;
      appendRecord(s.root, twin);
    }
    await assertClosed(s, /key record 2|number 2/);
    const answer = out(await accept(s, s.keys.key, "other"));
    assert.equal(answer.ok, true, JSON.stringify(answer));
    assert.ok(answer.recordsProblem);
    assert.equal(status(s).state, "on", status(s).problem);
  });
}

test("a signed command does not run when the audit ledger can't save the approval", linux, async () => {
  const s = setUp();
  const { plan, number } = numberFor(s, "propose fixes", ELEVATE);
  const real = new Ledger(s.root);
  const ledger = { append: (id: string, event: string, data?: unknown) => (event === "approval.signed" ? { persisted: false } : real.append(id, event, data)) };
  const r = await runLifecycle({
    router: s.router, ctx: { repoRoot: s.root, sessionId: "test", ledger }, intent: "propose fixes", input: ELEVATE,
    stepApprovals: [signFor(s.root, plan, number, s.keys.key)],
  });
  assert.match(r.refusal!.reason, /audit_ledger_not_saved.*Nothing ran/);
  assert.ok(r.receipt);
  assert.equal(r.writesStarted, undefined);
  assert.equal(getKintsugiPolicy(s.root).riskTolerance, "WITHIN_TOLERANCE");
});

test("a flagged change is not accepted when its infraction can't be saved", linux, async () => {
  const s = setUp();
  const key = newKey(s);
  const log = infractionStorePath(s.root);
  fs.mkdirSync(path.dirname(log), { recursive: true });
  fs.writeFileSync(log, "{broken\n");
  assert.equal(out(await accept(s, key, "other")).error, "INFRACTION_LOG_DAMAGED");
  fs.rmSync(log);
  if (process.getuid?.() !== 0) {
    fs.chmodSync(path.dirname(log), 0o500);
    try {
      assert.equal((await accept(s, key, "other")).ok, false);
    } finally {
      fs.chmodSync(path.dirname(log), 0o700);
    }
  }
  assert.equal(fs.readdirSync(dir(s)).length, 1);
  assert.equal(readKeyRecords(s.root).problem, undefined, "the Kintsugi twin is gone again");
  assert.equal(out(await accept(s, key, "other")).ok, true);
  assert.deepEqual(open(s), [FLAG]);
});

test("the same key with another date is refused", linux, async () => {
  const s = setUp({ validAfter: day(-29) });
  s.keys.trust(s.keys.key, day());
  await assertClosed(s, /another key or date/);
  assert.equal(out(await accept(s, s.keys.key, "scheduled")).error, "KEY_DATE_CHANGED");
});

// Section 2: what it runs under, and what it still needs.

test("it runs under the lock, Judgment and FAILED_CLOSED, and clears none of them", linux, async () => {
  const s = setUp();
  assert.equal((await run(s, "propose fixes", { apply: true, suggestionId: "enter-failed-closed" }, approvalFor())).ok, true);
  writeGovernanceLock(s.root, { locked: true, reason: "test" });
  // An edited config can't name the approver either.
  const config = path.join(s.root, "config", "auernyx.config.json");
  fs.writeFileSync(config, JSON.stringify({ ...JSON.parse(fs.readFileSync(config, "utf8")), governance: { approverIdentity: "Mallory" } }));

  const key = newKey(s);
  const mallory = await accept(s, key, "breach", { identity: "Mallory" });
  assert.match(mallory.refusal!.reason, /^SEALED_APPROVER_MISMATCH/);
  assert.equal(mallory.writesStarted, undefined);
  assert.deepEqual(open(s), ["FENERIS.REFUSAL.WRONG_IDENTITY"]);

  assert.equal(out(await accept(s, key, "breach")).accepted.seq, 2);
  assert.equal(readGovernanceLock(s.root).locked, true);
  assert.equal(getKintsugiPolicy(s.root).riskTolerance, "FAILED_CLOSED");
  assert.equal(verifyProvenance(s.root).ok, false);
});

test("it needs its name in the allowlist, writes on and a sealed install", linux, async () => {
  const s = setUp({ accept: false });
  const { plan, number, keyChange } = numberFor(s, "signing accept-key", { apply: true });
  const signed = signFor(s.root, plan, number, s.keys.key, undefined, undefined, keyChange);
  process.env.AUERNYX_WRITE_ENABLED = "0";
  try {
    assert.equal((await run(s, "signing accept-key", { apply: true }, signed)).refusal?.reason, "write_disabled");
  } finally {
    process.env.AUERNYX_WRITE_ENABLED = "1";
  }
  const list = path.join(s.root, "config", "allowlist.json");
  fs.writeFileSync(list, fs.readFileSync(list, "utf8").replace(/,\s*"approvalKeyAccept"/, ""));
  assert.equal((await run(s, "signing accept-key", { apply: true }, { ...signed, allowDirty: true })).refusal?.code, "REFUSE_NOT_ALLOWLISTED");

  const { approvalKeyAccept } = await import("../capabilities/approvalKeyAccept");
  const never = makeSigning().dir;
  assert.equal((await approvalKeyAccept({ repoRoot: never, sessionId: "t", signing: s.signing }) as any).error, "NOT_SEALED");
});

test("key records are a sign that the install was sealed", linux, () => {
  const s = setUp();
  for (const gone of ["logs", ".auernyx/provenance/genesis.json", ".auernyx/provenance/audit.ndjson", ".auernyx/provenance/sealed"]) {
    fs.rmSync(path.join(s.root, gone), { recursive: true });
  }
  assert.equal(hasBeenSealed(s.root), true);
});

// Through the CLI and the daemon.

for (const via of ["local", "daemon"]) {
  test(`CLI (${via}): shows the key first, then signs with it`, linux, async () => {
    const s = setUpCli({ accept: false });
    const daemon = via === "daemon" ? await startTestDaemon(s.root, { writeEnabled: true, signing: asDaemon(s.keys) }) : null;
    const words = ["signing", "accept-key"];
    try {
      const early = await cli(s, { port: daemon?.port, terminal: false });
      assert.equal(early.code, 3, early.out);
      assert.match(early.out, /has not been accepted here yet/);

      const preview = await cli(s, { port: daemon?.port, terminal: false, words, apply: false, identity: "" });
      assert.equal(preview.code, 0, preview.out);
      assert.match(preview.out, /"preview": true/);
      assert.equal(fs.existsSync(dir(s)), false);

      const r = await cli(s, { port: daemon?.port, words });
      assert.equal(r.code, 0, r.out);
      assert.match(r.out, new RegExp(`New key:  SHA256:\\S+, valid from ${day()}`));
      assert.equal(record(s, 1).why, "start");
      assert.equal((await cli(s, { port: daemon?.port })).code, 0);
      assert.equal(getKintsugiPolicy(s.root).riskTolerance, "CONTROLLED");
    } finally {
      daemon?.close();
    }
  });
}

test("CLI: an unknown --why is a typing mistake", linux, async () => {
  const r = await cli(setUpCli(), { terminal: false, words: ["signing", "accept-key", "--why", "bored"] });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /--why must be one of: scheduled, lost-key, breach, other\. Nothing ran\./);
});

test("daemon: /health is not ok after a flagged change, until it is reviewed", linux, async () => {
  const s = setUp();
  const key = newKey(s);
  const daemon = await startTestDaemon(s.root, { writeEnabled: true, signing: asDaemon(s.keys) });
  try {
    out(await accept(s, key, "other"));
    assert.equal((await httpRequest(daemon.port, "GET", "/health")).status, 503);
    const [infraction] = getTrulyOpenInfractions(s.root);
    const review = { dispositions: [{ infraction_id: infraction.infraction_id, decision: "confirmed", rationale: "it was me" }] };
    out(await run(s, "infraction review", review, { ...approvalFor(), allowDirty: true }));
    assert.deepEqual(open(s), []);
    assert.equal((await httpRequest(daemon.port, "GET", "/health")).status, 200);
  } finally {
    daemon.close();
  }
});
