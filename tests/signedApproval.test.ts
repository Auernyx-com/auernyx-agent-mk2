import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { execFileSync, spawnSync } from "child_process";
import { getKintsugiPolicy } from "../core/kintsugi/memory";
import { getTrulyOpenInfractions } from "../core/monday";
import { planForIntent, type Plan } from "../core/planner";
import { getCapabilityMeta, isKnownCapability } from "../core/policy";
import { verifyProvenance } from "../core/provenance";
import { APPROVERS_FILE, approvalText, needsSignature, SIGNATURE_NAMESPACE, SignedApprovals, stepToSign } from "../core/signedApproval";
import { runVsCode } from "./helpers/fakeVsCode";
import { APPROVER, approvalFor, asDaemon, cli, ELEVATE, numberFor, PASSPHRASE, run, setUp, setUpCli, signFor, stop, type Setup, type Signing } from "./helpers/signedRun";
import { keyLine, makeSigning, openSecurityKeyFile, sshPart, UID } from "./helpers/signing";
import { httpPostJson, startTestDaemon } from "./helpers/testDaemon";

const linux = { skip: process.platform !== "linux" };
const SLIP = /^this command needs a signed approval: /;
const WRONG = ["FENERIS.REFUSAL.WRONG_SIGNATURE"];

const editConfig = (root: string) => {
  const file = path.join(root, "config", "auernyx.config.json");
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), daemon: { port: 45000 } }));
};

const tolerance = (root: string) => getKintsugiPolicy(root).riskTolerance;
const open = (root: string) => getTrulyOpenInfractions(root).map((i) => i.rule_id);

function assertRefused(s: Setup, r: any, infractions: string[], reason = SLIP, code = "REFUSE_NO_AUTHORITY") {
  assert.equal(r.ok, false);
  assert.equal(r.refusal.code, code, JSON.stringify(r.refusal));
  assert.match(r.refusal.reason, reason);
  if (code === "REFUSE_NO_AUTHORITY") assert.match(r.refusal.reason, /Nothing ran\.$/);
  assert.equal(r.writesStarted, undefined);
  assert.equal(JSON.parse(fs.readFileSync(path.join(r.receipt.dirPath, "final.json"), "utf8")).refusal.code, code);
  assert.equal(tolerance(s.root), "WITHIN_TOLERANCE");
  assert.deepEqual(open(s.root), infractions);
}

// 1, 6: what is accepted and what is refused.

test("a good signature runs, and the receipt holds what is needed to check it again", linux, async () => {
  const s = setUp();
  const { plan, number } = numberFor(s, "propose fixes", ELEVATE);
  const r = await run(s, "propose fixes", ELEVATE, signFor(s.root, plan, number, s.keys.key));
  assert.equal(r.ok, true, JSON.stringify(r.refusal));
  assert.equal(tolerance(s.root), "CONTROLLED");

  const text = fs.readFileSync(path.join(r.receipt!.dirPath, "signed-approval.step-1.txt"), "utf8");
  const kept = JSON.parse(fs.readFileSync(path.join(r.receipt!.dirPath, "approvals.ndjson"), "utf8").trim());
  const sigFile = path.join(s.keys.dir, "kept.sig");
  fs.writeFileSync(sigFile, kept.signature.value);
  const again = spawnSync("/usr/bin/ssh-keygen", ["-Y", "verify", "-f", s.keys.approversFile, "-I", "approver", "-n", SIGNATURE_NAMESPACE, "-s", sigFile], { input: text });
  assert.equal(again.status, 0, String(again.stderr));
});

test("no signature is a slip: refused with a receipt, no infraction", linux, async () => {
  const s = setUp();
  assertRefused(s, await run(s, "propose fixes", ELEVATE, approvalFor()), []);
});

for (const [name, spoil] of Object.entries<(s: Setup, plan: Plan, number: string) => any>({
  "another key": (s, plan, number) => signFor(s.root, plan, number, s.keys.makeKey("other")),
  "another purpose": (s, plan, number) => signFor(s.root, plan, number, s.keys.key, undefined, "git"),
  "a changed reason": (s, plan, number) => ({ ...signFor(s.root, plan, number, s.keys.key), reason: "something else" }),
  "an added flag": (s, plan, number) => ({ ...signFor(s.root, plan, number, s.keys.key), allowDirty: true }),
  "another repo": (s, plan, number) => signFor("/somewhere/else", plan, number, s.keys.key),
  "another input": (s, _plan, number) => signFor(s.root, planForIntent(s.router, "propose fixes", { ...ELEVATE, suggestionId: "x" }), number, s.keys.key),
  "a junk signature": (_s, _plan, number) => ({ ...approvalFor(), signature: { number, value: "junk" } }),
  "a signature in the wrong form": () => ({ ...approvalFor(), signature: "yes" }),
})) {
  test(`${name}: refused with a receipt and an infraction`, linux, async () => {
    const s = setUp();
    const { plan, number } = numberFor(s, "propose fixes", ELEVATE);
    assertRefused(s, await run(s, "propose fixes", ELEVATE, spoil(s, plan, number)), WRONG);
  });
}

test("changing any signed field changes the text", () => {
  const action = { repoRoot: "/r", capability: "governanceUnlock" as const, planId: "p", stepId: "s" };
  const approval = approvalFor();
  const texts = [
    approvalText(action, approval, "n"), approvalText(action, approval, "m"),
    ...[{ repoRoot: "/q" }, { capability: "docker" as const }, { planId: "q" }, { stepId: "t" }].map((c) => approvalText({ ...action, ...c }, approval, "n")),
    ...[{ identity: "x" }, { reason: "x" }, { apply: false }, { confirm: undefined }, { allowDirty: true }, { acknowledgedRollbackPointIds: [] }, { at: "x" }]
      .map((c) => approvalText(action, { ...approval, ...c }, "n")),
  ];
  assert.equal(new Set(texts).size, texts.length);
  // A line break can't start another field.
  assert.equal(approvalText(action, { ...approval, reason: "x\nnumber: \"n\"" }, "n").split("\n").length, texts[0].split("\n").length);
});

// 2: once, for 5 minutes, and never after a restart.

test("a signature works once", linux, async () => {
  const s = setUp();
  const back = { apply: true, suggestionId: "disable-confirmArtifactWrites" };
  const { plan, number } = numberFor(s, "propose fixes", back);
  const signed = signFor(s.root, plan, number, s.keys.key);
  assert.equal((await run(s, "propose fixes", back, signed)).ok, true);
  assertRefused(s, await run(s, "propose fixes", back, signed), [], /already used or is too old/);
});

for (const [name, wait, ok] of [["just under 5 minutes", 299_999, true], ["5 minutes", 300_000, false], ["a clock set back", -1, false]] as const) {
  test(`a signature after ${name} is ${ok ? "good" : "refused"}`, linux, async () => {
    let now = Date.now();
    const s = setUp({ now: () => now });
    const { plan, number } = numberFor(s, "propose fixes", ELEVATE);
    now += wait;
    const r = await run(s, "propose fixes", ELEVATE, signFor(s.root, plan, number, s.keys.key));
    if (ok) assert.equal(r.ok, true);
    else assertRefused(s, r, [], /already used or is too old/);
  });
}

test("a number given for one plan does not work for another", linux, async () => {
  const s = setUp();
  const { number } = numberFor(s, "governance unlock", undefined);
  const plan = planForIntent(s.router, "propose fixes", ELEVATE);
  assertRefused(s, await run(s, "propose fixes", ELEVATE, signFor(s.root, plan, number, s.keys.key)), [], /already used or is too old/);
});

// 3: which commands are covered.

test("every tier 2 write and every policy change is covered, nothing else", () => {
  const all = Object.values<string>(JSON.parse(fs.readFileSync(path.join(__dirname, "..", "..", "config", "allowlist.json"), "utf8")).allowedCapabilities)
    .concat("docker", "rollbackKnownGood", "governanceUnlock", "provenanceReseal", "approvalKeyAccept", "proposeFixes").filter(isKnownCapability);
  for (const c of all) {
    const meta = getCapabilityMeta(c);
    if (c !== "proposeFixes") assert.equal(needsSignature(c, { apply: true }), meta.tier === 2 && !meta.readOnly, c);
  }
  for (const c of ["docker", "rollbackKnownGood", "governanceUnlock", "skjoldrFirewallApplyProfile", "skjoldrFirewallApplyRulesetFile", "skjoldrFirewallExportBaseline", "skjoldrFirewallRestoreBaseline"] as const) {
    assert.equal(needsSignature(c, undefined), true, c);
  }
  for (const apply of [true, "yes", 1, "false", {}, []]) {
    assert.equal(needsSignature("proposeFixes", { ...ELEVATE, apply }), true, JSON.stringify(apply));
    assert.equal(needsSignature("provenanceReseal", { apply }), true, JSON.stringify(apply));
    assert.equal(needsSignature("approvalKeyAccept", { apply }), true, JSON.stringify(apply));
    assert.equal(needsSignature("proposeFixes", { apply, suggestionId: "enter-failed-closed" }), false);
    // proposeFixes reads these as enter-failed-closed or as nothing at all: ask anyway.
    for (const suggestionId of [undefined, ["enter-failed-closed"], " enter-failed-closed"]) {
      assert.equal(needsSignature("proposeFixes", { apply, suggestionId }), true);
    }
  }
  for (const input of [undefined, null, {}, { apply: false }, { apply: 0 }, { apply: "" }]) {
    assert.equal(needsSignature("proposeFixes", input), false);
    assert.equal(needsSignature("provenanceReseal", input), false);
    assert.equal(needsSignature("approvalKeyAccept", input), false);
  }
});

for (const apply of ["yes", 1]) {
  test(`propose fixes with apply: ${JSON.stringify(apply)} can't change the policy unsigned`, linux, async () => {
    const s = setUp();
    assertRefused(s, await run(s, "propose fixes", { ...ELEVATE, apply }, approvalFor()), []);
  });
}

test("a re-seal needs a signature too, its preview does not", linux, async () => {
  const s = setUp();
  editConfig(s.root);
  const preview = await run(s, "reseal provenance", {}, { ...approvalFor(), allowDirty: true });
  assert.equal(preview.ok, true);
  const input = { apply: true, governanceHash: (preview.result as any)[0].output.confirm.governanceHash };
  assertRefused(s, await run(s, "reseal provenance", input, { ...approvalFor(), allowDirty: true }), []);

  const { plan, number } = numberFor(s, "reseal provenance", input);
  const r = await run(s, "reseal provenance", input, signFor(s.root, plan, number, s.keys.key, { ...approvalFor(), allowDirty: true }));
  assert.equal((r.result as any)?.[0].output.ok, true, JSON.stringify(r.refusal));
});

test("enter-failed-closed never waits for a signature", linux, async () => {
  const s = setUp();
  const r = await run(s, "propose fixes", { apply: true, suggestionId: "enter-failed-closed" }, approvalFor());
  assert.equal(r.ok, true);
  assert.equal(tolerance(s.root), "FAILED_CLOSED");
});

// 4: a key file that can't be trusted is never "off".

for (const [name, spoil, why] of [
  ["a link", (k: Signing) => { fs.renameSync(k.approversFile, `${k.approversFile}.real`); fs.symlinkSync(`${k.approversFile}.real`, k.approversFile); }, /not a plain file/],
  ["a dead link", (k: Signing) => { fs.rmSync(k.approversFile); fs.symlinkSync("/nowhere", k.approversFile); }, /not a plain file/],
  ["a folder", (k: Signing) => { fs.rmSync(k.approversFile); fs.mkdirSync(k.approversFile); }, /not a plain file/],
  ["writable by its group", (k: Signing) => fs.chmodSync(k.approversFile, 0o664), /changed by other accounts/],
  ["writable by everyone", (k: Signing) => fs.chmodSync(k.approversFile, 0o646), /changed by other accounts/],
  ["in a folder others can change", (k: Signing) => fs.chmodSync(path.dirname(k.approversFile), 0o777), /changed by other accounts/],
  ["in a linked folder", (k: Signing) => { const d = path.dirname(k.approversFile); fs.renameSync(d, `${d}.real`); fs.symlinkSync(`${d}.real`, d); }, /not a plain folder/],
  ["unreadable", (k: Signing) => fs.chmodSync(k.approversFile, 0o200), /can't be read/],
  ["empty", (k: Signing) => fs.writeFileSync(k.approversFile, "# nothing yet\n"), /has no key in it/],
  ["with a bare public key", (k: Signing) => fs.copyFileSync(`${k.key}.pub`, k.approversFile), /has a line that is not/],
  ["with a key that is cut off", (k: Signing) => fs.writeFileSync(k.approversFile, fs.readFileSync(k.approversFile, "utf8").trim().slice(0, -8)), /has a line that is not/],
  ["with two keys", (k: Signing) => fs.appendFileSync(k.approversFile, keyLine(fs.readFileSync(`${k.makeKey("second")}.pub`, "utf8"))), /more than one key/],
  ["without a date", (k: Signing) => fs.writeFileSync(k.approversFile, fs.readFileSync(k.approversFile, "utf8").replace(/,valid-after="\d+"/, "")), /has a line that is not/],
  ["with a date that does not exist", (k: Signing) => k.trust(k.key, "20260230"), /a date that does not exist: 20260230/],
  ["with a date in the future", (k: Signing) => k.trust(k.key, "29990101"), /starts in the future/],
  ["with one good and one bad line", (k: Signing) => fs.appendFileSync(k.approversFile, "junk\n"), /has a line that is not/],
  ["in a closed folder", (k: Signing) => fs.chmodSync(path.dirname(k.approversFile), 0o000), /can't be checked/],
] as const) {
  // root can read everything, so the last two mean nothing there
  test(`key file ${name}: refused, even with a good signature`, { skip: linux.skip || (UID === 0 && /unreadable|closed/.test(name)) }, async () => {
    const s = setUp();
    const { plan, number } = numberFor(s, "propose fixes", ELEVATE);
    const signed = signFor(s.root, plan, number, s.keys.key);
    spoil(s.keys);
    try {
      assert.equal(s.signing.forPlan(plan, s.root)?.state, "broken");
      assertRefused(s, await run(s, "propose fixes", ELEVATE, signed), [], why, "REFUSE_SYSTEM_LOCKED");
    } finally {
      const dir = path.dirname(s.keys.approversFile);
      if (!fs.lstatSync(dir).isSymbolicLink()) fs.chmodSync(dir, 0o755);
    }
  });
}

test("a key file that belongs to another account than root is refused", linux, async () => {
  const s = setUp();
  const signing = new SignedApprovals({ approversFile: s.keys.approversFile, trustedUid: UID + 1 });
  assert.match((signing.keyFile() as any).problem, /does not belong to root/);
});

test("the key file is always the one in /etc, whatever the environment says", () => {
  assert.equal(APPROVERS_FILE, "/etc/auernyx/approvers");
  for (const name of ["signedApproval.ts", "signingKey.ts", "signingRecords.ts"]) {
    assert.doesNotMatch(fs.readFileSync(path.join(__dirname, "..", "..", "core", name), "utf8"), /process\.env|loadConfig/);
  }
});

// 5: no key file yet.

test("no key file: an unsigned approval works as before", linux, async () => {
  const s = setUp({ accept: false });
  fs.rmSync(s.keys.approversFile);
  assert.deepEqual(s.signing.forPlan(planForIntent(s.router, "propose fixes", ELEVATE), s.root), { state: "off" });
  assert.equal((await run(s, "propose fixes", ELEVATE, approvalFor())).ok, true);
  assert.equal(tolerance(s.root), "CONTROLLED");
});

// 8: the signature comes on top of the other gates.

for (const [name, change, code] of [
  ["the typed name", { identity: "Someone Else" }, "REFUSE_NO_AUTHORITY"],
  ["APPLY", { confirm: undefined }, "REFUSE_WRITE_GATE_MISSING"],
] as const) {
  test(`a good signature does not replace ${name}`, linux, async () => {
    const s = setUp();
    const { plan, number } = numberFor(s, "propose fixes", ELEVATE);
    const r = await run(s, "propose fixes", ELEVATE, signFor(s.root, plan, number, s.keys.key, { ...approvalFor(), ...change }));
    assert.equal(r.refusal?.code, code);
    assert.doesNotMatch(r.refusal!.reason, SLIP);
    assert.equal(tolerance(s.root), "WITHIN_TOLERANCE");
  });
}

for (const [name, close, code] of [
  ["the lock", (root: string) => fs.writeFileSync(path.join(root, "logs", "governance.lock.json"), JSON.stringify({ locked: true, reason: "test" })), "REFUSE_SYSTEM_LOCKED"],
  ["Judgment", (root: string) => fs.appendFileSync(path.join(root, "config", "allowlist.json"), "\n"), "REFUSE_JUDGMENT_ACTIVE"],
] as const) {
  test(`a good signature does not get past ${name}`, linux, async () => {
    const s = setUp();
    const { plan, number } = numberFor(s, "propose fixes", ELEVATE);
    fs.mkdirSync(path.join(s.root, "logs"), { recursive: true });
    close(s.root);
    const r = await run(s, "propose fixes", ELEVATE, signFor(s.root, plan, number, s.keys.key, { ...approvalFor(), allowDirty: true }));
    assert.equal(r.refusal?.code, code);
    assert.equal(tolerance(s.root), "WITHIN_TOLERANCE");
  });
}

// 7: through the daemon and the CLI.

test("daemon: /plan gives the number, /run and /step refuse without a good signature, a restart forgets the number", linux, async () => {
  const s = setUp();
  const post = (port: number, route: string, more: object) => httpPostJson(port, route, { intent: "propose fixes", input: ELEVATE, ...more });
  let daemon = await startTestDaemon(s.root, { writeEnabled: true, signing: asDaemon(s.keys) });
  try {
    const plain = await httpPostJson(daemon.port, "/plan", { intent: "propose fixes" });
    assert.equal((plain.json as any).result.signing, undefined);
    const planned = ((await post(daemon.port, "/plan", {})).json as any).result;
    assert.equal(planned.signing.state, "on");

    for (const [route, more] of [
      ["/run", { approval: approvalFor() }], ["/run", { stepApprovals: [approvalFor()] }], ["/step", { stepId: "step-1", approval: approvalFor() }],
    ] as const) {
      const r = await post(daemon.port, route, more);
      assert.equal(r.status, 422);
      assert.equal((r.json as any).error, "REFUSE_NO_AUTHORITY");
      assert.match((r.json as any).hints.reason, SLIP);
    }

    const signed = signFor(s.root, planned.plan, planned.signing.number, s.keys.key);
    stop(daemon);
    daemon = await startTestDaemon(s.root, { writeEnabled: true, signing: asDaemon(s.keys) });
    const old = await post(daemon.port, "/step", { stepId: "step-1", approval: signed });
    assert.match((old.json as any).hints.reason, /already used or is too old/);
    assert.equal(tolerance(s.root), "WITHIN_TOLERANCE");

    const fresh = ((await post(daemon.port, "/plan", {})).json as any).result;
    const good = await post(daemon.port, "/step", { stepId: "step-1", approval: signFor(s.root, fresh.plan, fresh.signing.number, s.keys.key) });
    assert.equal(good.status, 200, good.bodyText);
    assert.equal(tolerance(s.root), "CONTROLLED");
  } finally {
    daemon.close();
  }
});

test("daemon: says at the start that signing is off, or that the key file can't be trusted", linux, async () => {
  const s = setUp({ accept: false });
  const said: string[] = [];
  const real = console.error;
  console.error = (line: string) => said.push(String(line));
  try {
    fs.chmodSync(s.keys.approversFile, 0o666);
    stop(await startTestDaemon(s.root, { writeEnabled: true, signing: asDaemon(s.keys) }));
    fs.rmSync(s.keys.approversFile);
    stop(await startTestDaemon(s.root, { writeEnabled: true, signing: asDaemon(s.keys) }));
  } finally {
    console.error = real;
  }
  const warnings = said.filter((l) => l.startsWith("WARNING: "));
  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /signing_key_problem: .*other accounts.*commands that change something are refused/);
  assert.match(warnings[1], /signed approvals are off/);
});

for (const via of ["local", "daemon"]) {
  test(`CLI (${via}): shows what is signed, asks for the passphrase, and runs`, linux, async () => {
    const s = setUpCli();
    const daemon = via === "daemon" ? await startTestDaemon(s.root, { writeEnabled: true, signing: asDaemon(s.keys) }) : null;
    try {
      const wrong = await cli(s, { port: daemon?.port, passphrase: "not it" });
      assert.equal(wrong.code, 4, wrong.out);
      assert.match(wrong.out, /The approval was not signed\. Nothing ran\./);
      assert.equal(tolerance(s.root), "WITHIN_TOLERANCE");

      const r = await cli(s, { port: daemon?.port });
      assert.equal(r.code, 0, r.out);
      assert.match(r.out, /You are signing this:\r\n  Command:  propose fixes apply enable-riskTolerance-controlled\r\n  Details:  \{.*\}\r\n  Repo:     \/.*\r\n  Risk:     MEDIUM\r\n  Reason:   test \\u\{202e\} reason\r\n/);
      assert.equal(tolerance(s.root), "CONTROLLED");
    } finally {
      daemon?.close();
    }
  });
}

test("CLI: a high-risk command is signed too", linux, async () => {
  const s = setUpCli();
  const r = await cli(s, { words: ["governance", "unlock"] });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Command:  governance unlock\r\n  Repo:     .*\r\n  Risk:     HIGH/);
});

for (const via of ["local", "daemon"]) {
  test(`CLI (${via}): a re-seal is shown first, then signed with the hash that was shown`, linux, async () => {
    const s = setUpCli();
    editConfig(s.root);
    const daemon = via === "daemon" ? await startTestDaemon(s.root, { writeEnabled: true, signing: asDaemon(s.keys) }) : null;
    const words = ["provenance", "reseal", "--allow-dirty"];
    try {
      const preview = await cli(s, { port: daemon?.port, terminal: false, words });
      assert.equal(preview.code, 0, preview.out);
      const hash = /"governanceHash": "([0-9a-f]{64})"/.exec(preview.out)?.[1];
      assert.ok(hash, preview.out);
      assert.match(preview.out, new RegExp(`CLI: provenance reseal --hash ${hash} --apply`));
      assert.equal(verifyProvenance(s.root).ok, false, "a preview seals nothing");

      const old = await cli(s, { port: daemon?.port, words: [...words, "--hash", "0".repeat(64)] });
      assert.equal(old.code, 6, old.out);
      assert.match(old.out, /PREVIEW_STALE/);
      assert.equal(verifyProvenance(s.root).ok, false);

      const r = await cli(s, { port: daemon?.port, words: [...words, "--hash", hash!] });
      assert.equal(r.code, 0, r.out);
      assert.match(r.out, new RegExp(`Command:  provenance reseal\\r\\n  Details:  .*${hash}`));
      assert.equal(verifyProvenance(s.root).ok, true);
    } finally {
      daemon?.close();
    }
  });
}

test("CLI: a re-seal always needs a name, also when the edited config has none", linux, async () => {
  const s = setUpCli();
  const file = path.join(s.root, "config", "auernyx.config.json");
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), governance: {} }));
  const words = ["reseal", "provenance", "--allow-dirty", "--hash", "0".repeat(64)];
  const nameless = await cli(s, { terminal: false, words, identity: "" });
  assert.equal(nameless.code, 4, nameless.out);
  assert.match(nameless.out, /provenanceReseal needs the approver's identity/);
  const preview = await cli(s, { terminal: false, words: words.slice(0, 3), identity: "" });
  assert.equal(preview.code, 0, preview.out);
  const hash = /"governanceHash": "([0-9a-f]{64})"/.exec(preview.out)![1];
  const r = await cli(s, { words: [...words.slice(0, 4), hash] });
  assert.equal(r.code, 0, r.out);
  assert.equal(verifyProvenance(s.root).ok, true);
});

test("CLI: a key without a passphrase is not used, a security key either", linux, async () => {
  const s = setUpCli();
  const key = path.join(s.keys.dir, ".config", "auernyx", "approver_key");
  execFileSync("/usr/bin/ssh-keygen", ["-q", "-p", "-P", PASSPHRASE, "-N", "", "-f", key]);
  const refused = async () => {
    const r = await cli(s);
    assert.equal(r.code, 4, r.out);
    assert.match(r.out, /approver_key has no passphrase, so it would sign without asking you\. Add one \(ssh-keygen -p -f .*\)\. Nothing ran\./s);
    assert.doesNotMatch(r.out, /You are signing this/);
    assert.equal(tolerance(s.root), "WITHIN_TOLERANCE");
  };
  await refused();
  fs.writeFileSync(key, openSecurityKeyFile(), { mode: 0o600 });
  await refused();
});

test("CLI: without a terminal, or without a key, it says so and nothing runs", linux, async () => {
  const s = setUpCli();
  const blind = await cli(s, { terminal: false });
  assert.equal(blind.code, 4, blind.out);
  assert.match(blind.out, /can only be typed in a terminal\. Nothing ran\./);
  fs.rmSync(path.join(s.keys.dir, ".config"), { recursive: true });
  const keyless = await cli(s);
  assert.equal(keyless.code, 4, keyless.out);
  assert.match(keyless.out, /there is no key at .*approver_key\. Nothing ran\./);
  assert.equal(tolerance(s.root), "WITHIN_TOLERANCE");
});

test("CLI: with no key file it warns and runs as before, without a terminal", linux, async () => {
  const s = setUpCli({ accept: false });
  fs.rmSync(s.keys.approversFile);
  const r = await cli(s, { terminal: false });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /WARNING: signed approvals are off/);
  assert.equal(tolerance(s.root), "CONTROLLED");
});

test("CLI: with a key file that can't be trusted, the refusal leaves a receipt", linux, async () => {
  const s = setUpCli();
  fs.chmodSync(s.keys.approversFile, 0o666);
  const r = await cli(s, { terminal: false });
  assert.equal(r.code, 3, r.out);
  assert.match(r.out, /REFUSE_SYSTEM_LOCKED\nsigning_key_problem: /);
  assert.equal(fs.readdirSync(path.join(s.root, ".auernyx", "receipts")).length, 1);
});

test("CLI: with signing on, an older daemon that knows nothing about it gets no command; with signing off it does", linux, async () => {
  const s = setUpCli();
  const signing = asDaemon(s.keys);
  signing.forPlan = () => undefined; // its /plan answer says nothing about signing
  signing.check = () => undefined;
  const daemon = await startTestDaemon(s.root, { writeEnabled: true, signing });
  try {
    const r = await cli(s, { port: daemon.port });
    assert.equal(r.code, 4, r.out);
    assert.match(r.out, /Restart the daemon\. Nothing ran\./);
    assert.equal(tolerance(s.root), "WITHIN_TOLERANCE");
    fs.rmSync(s.keys.approversFile);
    signing.forPlan = () => ({ state: "off" }); // one from before the key records
    assert.match((await cli(s, { port: daemon.port })).out, /Restart the daemon\. Nothing ran\./);
    signing.forPlan = () => undefined;
    fs.rmSync(path.join(s.root, ".auernyx", "provenance", "signing"), { recursive: true });
    assert.match((await cli(s, { port: daemon.port })).out, /Restart the daemon\. Nothing ran\./);
    assert.equal(tolerance(s.root), "WITHIN_TOLERANCE");
  } finally {
    daemon.close();
  }
  const never = setUpCli({ accept: false });
  fs.rmSync(never.keys.approversFile);
  await withOldDaemon(never);
});

async function withOldDaemon(s: Setup) {
  const signing = asDaemon(s.keys);
  signing.forPlan = () => undefined;
  signing.check = () => undefined;
  const daemon = await startTestDaemon(s.root, { writeEnabled: true, signing });
  try {
    assert.equal((await cli(s, { port: daemon.port })).code, 0);
    assert.equal(tolerance(s.root), "CONTROLLED");
  } finally {
    daemon.close();
  }
}

test("other key types count as a key line, security keys too", linux, () => {
  const s = makeSigning();
  const type = "sk-ssh-ed25519@openssh.com";
  const key = Buffer.concat([sshPart(type), sshPart(Buffer.alloc(32, 7)), sshPart("ssh:")]).toString("base64");
  fs.writeFileSync(s.approversFile, keyLine(`${type} ${key} my security key`));
  assert.equal(asDaemon(s).keyFile().state, "on");
});

test("VS Code: refused by the daemon, and told to use the terminal", linux, async () => {
  const s = setUp();
  const daemon = await startTestDaemon(s.root, { writeEnabled: true, signing: asDaemon(s.keys) });
  const saved = { host: process.env.AUERNYX_HOST, port: process.env.AUERNYX_PORT };
  Object.assign(process.env, { AUERNYX_HOST: "127.0.0.1", AUERNYX_PORT: String(daemon.port) });
  try {
    const seen = await runVsCode(s.root, (r) => r(), "Dismiss", { command: "auernyx.askApply", inputs: ["governance unlock", "test", APPROVER, "APPLY"] });
    assert.match(seen.dialogs.join("\n"), /needs a signed approval[^]*from the terminal, with the CLI/);
  } finally {
    for (const [k, v] of [["AUERNYX_HOST", saved.host], ["AUERNYX_PORT", saved.port]] as const) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    daemon.close();
  }
});

