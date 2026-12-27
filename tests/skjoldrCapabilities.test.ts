import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { skjoldrFirewallStatus } from "../capabilities/skjoldrFirewallStatus";
import { skjoldrFirewallApplyProfile } from "../capabilities/skjoldrFirewallApplyProfile";
import { skjoldrFirewallApplyRulesetFile } from "../capabilities/skjoldrFirewallApplyRulesetFile";
import { skjoldrFirewallExportBaseline } from "../capabilities/skjoldrFirewallExportBaseline";
import { skjoldrFirewallRestoreBaseline } from "../capabilities/skjoldrFirewallRestoreBaseline";
import { skjoldrFirewallAdviseInboundRuleSets } from "../capabilities/skjoldrFirewallAdviseInboundRuleSets";
import { isBeforeAnyChange, isMarkedRefusal } from "../core/governanceRefusal";
import { sha256FileHex } from "../core/integrity";
import { makeSkjoldrRepoRoot, makeTempDir } from "./helpers/fakeSkjoldrCli";

// First test coverage for all 6 skjoldrFirewall* capability wrappers, using
// a real, directly-spawnable fake CLI (tests/helpers/fakeSkjoldrCli.ts)
// standing in for the actual Skjoldr executable — same technique already
// proven in tests/skjoldrFirewall.test.ts for the underlying core module.

function ctx(repoRoot: string) {
  return { repoRoot, sessionId: "test-session" } as any;
}

test("skjoldrFirewallStatus: reports ok when the fake CLI responds cleanly", async () => {
  const { repoRoot } = makeSkjoldrRepoRoot("mk2-skjoldr-status-");
  const result = (await skjoldrFirewallStatus(ctx(repoRoot))) as any;
  assert.equal(result.ok, true);
  assert.equal(result.enabled, true);
  assert.equal(result.available, true);
});

test("skjoldrFirewallStatus: reports disabled cleanly when the addon isn't enabled", async () => {
  const repoRoot = makeSkjoldrRepoRoot("mk2-skjoldr-status-disabled-").repoRoot;
  fs.writeFileSync(repoRoot + "/config/auernyx.config.json", JSON.stringify({ addons: { skjoldrFirewall: { enabled: false } } }));
  const result = (await skjoldrFirewallStatus(ctx(repoRoot))) as any;
  assert.equal(result.enabled, false);
  assert.equal(result.available, false);
});

test("skjoldrFirewallApplyProfile: runs export -> dry-run -> apply -> status in sequence and reports each", async () => {
  const { repoRoot } = makeSkjoldrRepoRoot("mk2-skjoldr-apply-");
  const result = (await skjoldrFirewallApplyProfile(ctx(repoRoot), { profile: "conservative" })) as any;

  assert.equal(result.ok, true);
  assert.equal(result.profile, "conservative");
  assert.equal(result.preExport.ok, true);
  assert.equal(result.dryRun.ok, true);
  assert.equal(result.applied.ok, true);
  assert.equal(result.postStatus.ok, true);
  assert.ok(result.dryRun.data.args.includes("--dry-run"));
});

test("skjoldrFirewallApplyProfile: requires a profile in the input", async () => {
  const { repoRoot } = makeSkjoldrRepoRoot("mk2-skjoldr-apply-noprofile-");
  await assert.rejects(() => skjoldrFirewallApplyProfile(ctx(repoRoot), {}), /profile is required/);
});

test("skjoldrFirewallApplyProfile: propagates a dry-run failure rather than proceeding to the real apply", async () => {
  const { repoRoot } = makeSkjoldrRepoRoot("mk2-skjoldr-apply-fail-");
  process.env.FAKE_SKJOLDR_FAIL_VERB = "apply";
  try {
    await assert.rejects(
      () => skjoldrFirewallApplyProfile(ctx(repoRoot), { profile: "fortress" }),
      /dry-run returned ok=false/
    );
  } finally {
    delete process.env.FAKE_SKJOLDR_FAIL_VERB;
  }
});

test("skjoldrFirewallApplyRulesetFile: requires the ruleset file to actually exist on disk", async () => {
  const { repoRoot } = makeSkjoldrRepoRoot("mk2-skjoldr-ruleset-missing-");
  await assert.rejects(
    () => skjoldrFirewallApplyRulesetFile(ctx(repoRoot), { rulesetPath: "/definitely/not/a/real/file.json" }),
    /Ruleset file not found/
  );
});

test("skjoldrFirewallApplyRulesetFile: applies a real, existing ruleset file end to end", async () => {
  const { repoRoot } = makeSkjoldrRepoRoot("mk2-skjoldr-ruleset-ok-");
  const rulesetPath = repoRoot + "/ruleset.json";
  fs.writeFileSync(rulesetPath, JSON.stringify({ rules: [] }));

  const result = (await skjoldrFirewallApplyRulesetFile(ctx(repoRoot), { rulesetPath })) as any;
  assert.equal(result.ok, true);
  assert.equal(result.rulesetPath, rulesetPath);
  assert.equal(result.applied.ok, true);
});

test("skjoldrFirewallExportBaseline: extracts the real snapshot path/hash and verifies the file exists", async () => {
  const { repoRoot } = makeSkjoldrRepoRoot("mk2-skjoldr-export-");
  const result = (await skjoldrFirewallExportBaseline(ctx(repoRoot))) as any;

  assert.equal(result.ok, true);
  assert.ok(fs.existsSync(result.baselineSnapshotPath));
  assert.equal(result.baselineSnapshotHash, result.computedHash);
});

test("skjoldrFirewallRestoreBaseline: requires both a snapshot path and a matching hash before restoring", async () => {
  const { repoRoot } = makeSkjoldrRepoRoot("mk2-skjoldr-restore-missing-");
  await assert.rejects(() => skjoldrFirewallRestoreBaseline(ctx(repoRoot), {}), /baselineSnapshotPath is required/);
});

test("skjoldrFirewallRestoreBaseline: refuses when the snapshot hash doesn't match the file content", async () => {
  const { repoRoot } = makeSkjoldrRepoRoot("mk2-skjoldr-restore-badhash-");
  const snapshotPath = repoRoot + "/snapshot.json";
  fs.writeFileSync(snapshotPath, "content");

  await assert.rejects(
    () =>
      skjoldrFirewallRestoreBaseline(ctx(repoRoot), {
        baselineSnapshotPath: snapshotPath,
        baselineSnapshotHash: "0".repeat(64),
      }),
    /Baseline verification failed/
  );
});

test("skjoldrFirewallRestoreBaseline: a snapshot that can't be read is a refused check, not a failed command", async () => {
  const { repoRoot } = makeSkjoldrRepoRoot("mk2-skjoldr-restore-unreadable-");
  for (const file of ["config", "missing.json"]) { // a folder, and nothing
    await assert.rejects(
      () => skjoldrFirewallRestoreBaseline(ctx(repoRoot), { baselineSnapshotPath: file, baselineSnapshotHash: "0".repeat(64) }),
      (e: any) => /Baseline verification failed/.test(e.message) && isMarkedRefusal(e) && isBeforeAnyChange(e)
    );
  }
});

test("skjoldrFirewallRestoreBaseline: restores end to end when the snapshot hash matches", async () => {
  const { repoRoot } = makeSkjoldrRepoRoot("mk2-skjoldr-restore-ok-");
  const snapshotPath = repoRoot + "/snapshot.json";
  const content = "real snapshot content";
  fs.writeFileSync(snapshotPath, content);

  const crypto = require("crypto");
  const hash = crypto.createHash("sha256").update(content).digest("hex");

  const result = (await skjoldrFirewallRestoreBaseline(ctx(repoRoot), {
    baselineSnapshotPath: snapshotPath,
    baselineSnapshotHash: hash,
  })) as any;

  assert.equal(result.ok, true);
  assert.equal(result.restored.ok, true);
});

test("skjoldrFirewallAdviseInboundRuleSets: returns advisory recommendations without applying any changes", async () => {
  const { repoRoot } = makeSkjoldrRepoRoot("mk2-skjoldr-advise-");
  const result = (await skjoldrFirewallAdviseInboundRuleSets(ctx(repoRoot), {})) as any;

  assert.equal(result.ok, true);
  assert.ok(result.advice.length > 0);
  assert.ok(result.notes.some((n: string) => n.includes("read-only")));
  assert.match(result.summary, /General advice.*Your own rules were not checked/);
  assert.ok(result.notes.some((n: string) => n.includes("Your own rules were not checked")));
  assert.doesNotMatch(JSON.stringify([result.summary, result.advice, result.notes]), /analy[sz]/i);
});

test("skjoldrFirewallRestoreBaseline: stops before restoring when its own backup reports a failure", async () => {
  const { repoRoot } = makeSkjoldrRepoRoot("mk2-skjoldr-restore-nobackup-");
  const snap = repoRoot + "/snap.json";
  fs.writeFileSync(snap, "{}");
  const calls = repoRoot + "/calls.txt";
  process.env.FAKE_SKJOLDR_FAIL_VERB = "export";
  process.env.FAKE_SKJOLDR_LOG = calls;
  try {
    await assert.rejects(
      () => skjoldrFirewallRestoreBaseline(ctx(repoRoot), { baselineSnapshotPath: snap, baselineSnapshotHash: sha256FileHex(snap) }),
      (e: any) => /export returned ok=false/.test(e.message) && isBeforeAnyChange(e)
    );
    assert.deepEqual(fs.readFileSync(calls, "utf8").trim().split("\n"), ["export"]);
  } finally {
    delete process.env.FAKE_SKJOLDR_FAIL_VERB;
    delete process.env.FAKE_SKJOLDR_LOG;
  }
});

test("skjoldrFirewallExportBaseline: a hash from Skjoldr that differs from the file fails, with nothing to pin", async () => {
  const { repoRoot } = makeSkjoldrRepoRoot("mk2-skjoldr-export-badhash-");
  process.env.FAKE_SKJOLDR_HASH = "a".repeat(64);
  try {
    const result = (await skjoldrFirewallExportBaseline(ctx(repoRoot))) as any;
    assert.equal(result.ok, false);
    assert.equal(result.baselineSnapshotHash, undefined);
    assert.equal(result.reportedHash, "a".repeat(64));
    assert.match(result.error, /does not match/);
  } finally {
    delete process.env.FAKE_SKJOLDR_HASH;
  }
});

test("skjoldrFirewallExportBaseline: the same hash in capitals or with a sha256: prefix is a match", async () => {
  const { repoRoot } = makeSkjoldrRepoRoot("mk2-skjoldr-export-caps-");
  process.env.FAKE_SKJOLDR_HASH = "CAPS";
  try {
    const result = (await skjoldrFirewallExportBaseline(ctx(repoRoot))) as any;
    assert.equal(result.ok, true);
    assert.equal(result.baselineSnapshotHash, sha256FileHex(result.baselineSnapshotPath));
  } finally {
    delete process.env.FAKE_SKJOLDR_HASH;
  }
});

test("skjoldrFirewallExportBaseline: a relative path from Skjoldr comes back as a full path that restore can use", async () => {
  const { repoRoot } = makeSkjoldrRepoRoot("mk2-skjoldr-export-relative-");
  process.env.FAKE_SKJOLDR_RELATIVE = "1";
  try {
    const { exported, baselineSnapshotPath, baselineSnapshotHash } = (await skjoldrFirewallExportBaseline(ctx(repoRoot))) as any;
    assert.equal(path.isAbsolute(exported.data.snapshot_path), false);
    assert.equal(path.isAbsolute(baselineSnapshotPath), true);
    const restored = (await skjoldrFirewallRestoreBaseline(ctx(repoRoot), { baselineSnapshotPath, baselineSnapshotHash })) as any;
    assert.equal(restored.ok, true);
  } finally {
    delete process.env.FAKE_SKJOLDR_RELATIVE;
  }
});

// Runs with a temp folder of its own, so what is left behind can be seen.
async function withTmp<T>(name: string, run: (left: () => string[]) => Promise<T>): Promise<T> {
  const tmp = path.join(makeTempDir("mk2-skjoldr-tmp-"), name);
  fs.mkdirSync(tmp);
  const saved = process.env.TMPDIR;
  process.env.TMPDIR = tmp;
  try {
    return await run(() => fs.readdirSync(tmp).filter((f) => f.startsWith("auernyx-skjoldr-")));
  } finally {
    if (saved === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = saved;
  }
}

function withRules(prefix: string) {
  const { repoRoot } = makeSkjoldrRepoRoot(prefix);
  const file = path.join(repoRoot, "rules.json");
  fs.writeFileSync(file, "checked");
  const hash = sha256FileHex(file);
  return { file, hash, restore: () => skjoldrFirewallRestoreBaseline(ctx(repoRoot), { baselineSnapshotPath: file, baselineSnapshotHash: hash }) as Promise<any>,
    apply: () => skjoldrFirewallApplyRulesetFile(ctx(repoRoot), { rulesetPath: file }) as Promise<any> };
}

test("restore and apply: a file that changes during the run does not reach the firewall", async () => {
  await withTmp("t", async (left) => {
    try {
      const a = withRules("mk2-skjoldr-swap-restore-");
      process.env.FAKE_SKJOLDR_CHANGE_FILE = a.file;
      const restored = await a.restore();
      assert.equal(restored.restored.data.read, "checked");
      assert.equal(restored.baselineSnapshotPath, a.file);
      assert.equal(restored.baselineSnapshotHash, a.hash);

      const b = withRules("mk2-skjoldr-swap-apply-");
      process.env.FAKE_SKJOLDR_CHANGE_FILE = b.file;
      const applied = await b.apply();
      assert.equal(applied.dryRun.data.read, "checked");
      assert.equal(applied.applied.data.read, "checked");
      assert.equal(applied.rulesetPath, b.file);
      assert.equal(applied.rulesetHash, b.hash);
      assert.equal(fs.readFileSync(b.file, "utf8"), "changed during status");
    } finally {
      delete process.env.FAKE_SKJOLDR_CHANGE_FILE;
    }
    assert.deepEqual(left(), []);
  });
});

test("restore and apply: the copy is removed after a failure too", async () => {
  await withTmp("t", async (left) => {
    const { restore, apply } = withRules("mk2-skjoldr-copy-fail-");
    try {
      for (const [verb, run, untouched] of [["restore", restore, false], ["apply", apply, true], ["export", restore, true]] as const) {
        process.env.FAKE_SKJOLDR_FAIL_VERB = verb;
        await assert.rejects(run(), (e: any) => /returned ok=false/.test(e.message) && isBeforeAnyChange(e) === untouched);
        assert.deepEqual(left(), [], verb);
      }
    } finally {
      delete process.env.FAKE_SKJOLDR_FAIL_VERB;
    }
  });
});

test("restore and apply: a copy that can't be removed is reported, and does not change how the run ended", async (t) => {
  await withTmp("t", async (left) => {
    const { restore, apply } = withRules("mk2-skjoldr-copy-stuck-");
    t.mock.method(require("fs"), "rmSync", () => {
      throw new Error("busy");
    });
    const result = await apply();
    assert.equal(result.ok, true);
    assert.match(result.copyNotRemoved, /could not be removed: busy/);
    if (process.platform !== "win32") {
      const dir = path.join(os.tmpdir(), left()[0]);
      assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
      assert.equal(fs.statSync(path.join(dir, "rules.json")).mode & 0o777, 0o600);
    }
    process.env.FAKE_SKJOLDR_FAIL_VERB = "export";
    try {
      await assert.rejects(restore(), (e: any) => /export returned ok=false.*could not be removed: busy/.test(e.message) && isBeforeAnyChange(e));
    } finally {
      delete process.env.FAKE_SKJOLDR_FAIL_VERB;
    }
  });
});

test("restore and apply: nothing runs when the copy can't be made", { skip: process.platform === "win32" }, async () => {
  await withTmp("t", async () => {
    const { restore, apply } = withRules("mk2-skjoldr-copy-none-");
    process.env.TMPDIR = path.join(os.tmpdir(), "missing");
    for (const run of [restore, apply]) await assert.rejects(run(), (e: any) => e.code === "ENOENT" && isBeforeAnyChange(e));
  });
});

test("Windows .cmd: a name cmd.exe would interpret is refused before anything runs", { skip: process.platform === "win32" }, async () => {
  const bin = makeTempDir("mk2-fake-cmd-");
  const log = path.join(bin, "calls");
  // Stands in for Windows' cmd.exe: notes each call and answers like Skjoldr.
  fs.writeFileSync(path.join(bin, "cmd.exe"), `#!/bin/sh\necho "$4" >> '${log}'\necho '{"ok":true}'\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "skjoldr.cmd"), "");
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").length : 0);
  const savedPath = process.env.PATH;
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  process.env.PATH = `${bin}${path.delimiter}${savedPath}`;
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  try {
    const repo = (folder: string, command: string) => {
      const root = path.join(makeTempDir("mk2-skjoldr-names-"), folder);
      fs.mkdirSync(path.join(root, "config"), { recursive: true });
      for (const f of ["rules.json", "skjoldr.cmd"]) fs.writeFileSync(path.join(root, f), "");
      fs.writeFileSync(path.join(root, "config", "auernyx.config.json"), JSON.stringify({ addons: { skjoldrFirewall: { enabled: true, command } } }));
      return root;
    };
    const restore = (root: string) => skjoldrFirewallRestoreBaseline(ctx(root), { baselineSnapshotPath: "rules.json", baselineSnapshotHash: sha256FileHex(path.join(root, "rules.json")) });
    const apply = (root: string) => skjoldrFirewallApplyRulesetFile(ctx(root), { rulesetPath: "rules.json" });
    const profile = (name: string) => (root: string) => skjoldrFirewallApplyProfile(ctx(root), { profile: name });

    const refused: Array<[(root: string) => Promise<unknown>, string, string, RegExp]> = [
      [profile("a&b"), "plain", "skjoldr.cmd", /profile name.*"&"/],
      [restore, "a&b", "./skjoldr.cmd", /not configured\/resolved.*folder name.*"&"/],
      [(root) => skjoldrFirewallExportBaseline(ctx(root)), "a&b", "./skjoldr.cmd", /not configured\/resolved.*folder name.*"&"/],
      [(root) => skjoldrFirewallAdviseInboundRuleSets(ctx(root)), "a&b", "./skjoldr.cmd", /not configured\/resolved.*folder name.*"&"/],
    ];
    for (const [run, folder, command, expected] of refused) {
      await assert.rejects(run(repo(folder, command)), (e: Error) => {
        assert.match(e.message, expected);
        if (run === restore || run === apply) assert.equal(isBeforeAnyChange(e), true);
        return true;
      });
      assert.equal(calls(), 0, `${folder} ${command}`);
    }

    // The rules file goes through cmd.exe as a copy in the temp folder, so that folder's name counts.
    for (const run of [restore, apply]) {
      await withTmp("t&mp", () => assert.rejects(run(repo("plain", "skjoldr.cmd")), (e: Error) => /folder name.*"&"/.test(e.message) && isBeforeAnyChange(e)));
    }
    assert.equal(calls(), 0);

    for (const run of [restore, apply]) assert.equal(((await run(repo("a&b", "skjoldr.cmd"))) as any).ok, true);
    assert.equal(calls(), 3 + 4);

    for (const run of [restore, apply, profile("home")]) assert.equal(((await run(repo("plain", "./skjoldr.cmd"))) as any).ok, true);
    assert.equal(calls(), 3 + 4 + 3 + 4 + 4);
  } finally {
    process.env.PATH = savedPath;
    Object.defineProperty(process, "platform", platform);
  }
});
