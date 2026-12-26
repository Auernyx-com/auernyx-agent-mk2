import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { scanRepo } from "../capabilities/scanRepo";
import { memoryCheck } from "../capabilities/memoryCheck";
import { Ledger } from "../core/ledger";
import { ensureGenesisRecord } from "../core/provenance";
import { recordKnownGood } from "../core/knownGood";

function makeRepoRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mk2-scanrepo-test-"));
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "test" }));
  return dir;
}

function ctx(repoRoot: string) {
  return { repoRoot, sessionId: "test-session" } as any;
}

test("scanRepo counts files under repoRoot by default, excluding node_modules/dist/logs/artifacts", async () => {
  const repoRoot = makeRepoRoot();
  fs.writeFileSync(path.join(repoRoot, "a.ts"), "");
  fs.writeFileSync(path.join(repoRoot, "b.ts"), "");
  fs.mkdirSync(path.join(repoRoot, "node_modules", "pkg"), { recursive: true });
  fs.writeFileSync(path.join(repoRoot, "node_modules", "pkg", "index.js"), "");
  fs.mkdirSync(path.join(repoRoot, "dist"), { recursive: true });
  fs.writeFileSync(path.join(repoRoot, "dist", "out.js"), "");

  const result = await scanRepo(ctx(repoRoot));
  // package.json + a.ts + b.ts = 3; node_modules/dist contents excluded.
  assert.equal(result.fileCount, 3);
  assert.equal(result.root, repoRoot);
});

test("scanRepo refuses a targetDir outside repoRoot when no scanAllowedRoots is configured", async () => {
  const repoRoot = makeRepoRoot();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "mk2-scanrepo-outside-"));

  await assert.rejects(() => scanRepo(ctx(repoRoot), { targetDir: outside }), /scan_root_not_allowed/);
});

test("scanRepo reads relative folders from the repo, not from where the process was started", async () => {
  const repoRoot = fs.realpathSync(makeRepoRoot());
  fs.mkdirSync(path.join(repoRoot, "docs"));
  fs.writeFileSync(path.join(repoRoot, "docs", "a.md"), "");
  const scan = (targetDir: string) => scanRepo(ctx(repoRoot), { targetDir });
  const startedIn = process.cwd();
  try {
    for (const cwd of [os.tmpdir(), path.join(repoRoot, "docs")]) {
      process.chdir(cwd);
      assert.deepEqual([(await scan(".")).root, (await scan(".")).fileCount], [repoRoot, 2], cwd);
      assert.deepEqual([(await scan("docs")).root, (await scan("docs")).fileCount], [path.join(repoRoot, "docs"), 1], cwd);
      await assert.rejects(() => scan(".."), /^Error: scan_root_not_allowed$/, cwd);
    }
    // An allowed folder from the config, too.
    fs.mkdirSync(path.join(repoRoot, "config"));
    fs.writeFileSync(path.join(repoRoot, "config", "auernyx.config.json"), JSON.stringify({ paths: { scanAllowedRoots: ["docs"] } }));
    assert.equal((await scan("docs")).fileCount, 1);
    await assert.rejects(() => scan("."), /^Error: scan_root_not_allowed$/);
  } finally {
    process.chdir(startedIn);
  }
});

test("scanRepo refuses another folder whose name differs from the repo's only in capital letters", async (t) => {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mk2-scanrepo-caps-")));
  const repoRoot = path.join(parent, "app");
  fs.mkdirSync(repoRoot);
  const scan = (targetDir: string) => scanRepo(ctx(repoRoot), { targetDir });
  if (fs.existsSync(path.join(parent, "App"))) {
    // Capital letters don't matter on this disk: it's the same folder.
    assert.equal((await scan("../App")).fileCount, 0);
    return t.diagnostic("same folder on this disk; the refusal was not tested");
  }
  fs.mkdirSync(path.join(parent, "App", "docs"), { recursive: true });
  for (const other of ["../App", path.join(parent, "App"), "../App/docs"]) {
    await assert.rejects(() => scan(other), /^Error: scan_root_not_allowed$/, other);
  }
  assert.equal((await scan("../app")).fileCount, 0);
});

test("scanRepo allows a targetDir outside repoRoot when explicitly listed in scanAllowedRoots", async () => {
  const repoRoot = makeRepoRoot();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "mk2-scanrepo-allowed-"));
  fs.writeFileSync(path.join(outside, "x.txt"), "");

  fs.mkdirSync(path.join(repoRoot, "config"), { recursive: true });
  fs.writeFileSync(
    path.join(repoRoot, "config", "auernyx.config.json"),
    JSON.stringify({ paths: { scanAllowedRoots: [outside] } })
  );

  const result = await scanRepo(ctx(repoRoot), { targetDir: outside });
  assert.equal(result.fileCount, 1);
});

test("scanRepo doesn't follow links, and says what it skipped or couldn't read", async () => {
  const repoRoot = makeRepoRoot();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "mk2-scanrepo-symlink-target-"));
  fs.writeFileSync(path.join(outside, "secret1.txt"), "");
  fs.symlinkSync(outside, path.join(repoRoot, "out"), "dir");
  fs.symlinkSync(repoRoot, path.join(repoRoot, "loop"), "dir");
  fs.symlinkSync(path.join(repoRoot, "nowhere"), path.join(repoRoot, "dead"));

  const result = await scanRepo(ctx(repoRoot));
  assert.deepEqual([result.fileCount, result.linksSkipped, result.unreadableCount], [1, 3, 0]); // package.json

  // Naming the link itself doesn't get out either.
  await assert.rejects(() => scanRepo(ctx(repoRoot), { targetDir: path.join(repoRoot, "out") }), /scan_root_not_allowed/);
});

test("scanRepo goes on past a folder it can't read, and reports it", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
  const repoRoot = makeRepoRoot();
  const locked = path.join(repoRoot, "locked");
  fs.mkdirSync(locked, { mode: 0o000 });
  try {
    const result = await scanRepo(ctx(repoRoot));
    assert.deepEqual([result.fileCount, result.unreadableCount, result.unreadable], [1, 1, ["locked"]]);
    await assert.rejects(() => scanRepo(ctx(repoRoot), { targetDir: locked }), /EACCES/);
  } finally {
    fs.chmodSync(locked, 0o755);
  }
});

test("memoryCheck aggregates both mk2 and kintsugi integrity/policy/knownGood state", async () => {
  const repoRoot = makeRepoRoot();
  fs.mkdirSync(path.join(repoRoot, "config"), { recursive: true });
  fs.writeFileSync(path.join(repoRoot, "config", "allowlist.json"), JSON.stringify({ allowedCapabilities: [] }));
  fs.writeFileSync(path.join(repoRoot, "config", "auernyx.config.json"), JSON.stringify({}));

  ensureGenesisRecord(repoRoot, { writeEnabled: true }); // a run seals before it logs
  const ledger = new Ledger(repoRoot);
  ledger.append("s1", "e1");
  recordKnownGood(repoRoot, { createdBy: "x", reason: "x" });

  const result = (await memoryCheck(ctx(repoRoot))) as any;
  assert.equal(result.ok, true);
  assert.equal(result.mk2.ok, true);
  assert.equal(result.mk2.checkedEntries, 2); // sealing writes the first one
  assert.equal(result.mk2.knownGoodSnapshots, 1);
  assert.equal(result.kintsugi.ok, true);
  assert.equal(typeof result.kintsugi.policyHash, "string");
});

test("memoryCheck reports ok:false overall when either side's integrity check fails", async () => {
  const repoRoot = makeRepoRoot();
  const ledger = new Ledger(repoRoot);
  ledger.append("s1", "e1", { amount: 1 });

  const ledgerPath = path.join(repoRoot, "logs", "ledger.ndjson");
  const lines = fs.readFileSync(ledgerPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  lines[0].data.amount = 999;
  fs.writeFileSync(ledgerPath, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");

  const result = (await memoryCheck(ctx(repoRoot))) as any;
  assert.equal(result.ok, false);
  assert.equal(result.mk2.ok, false);
});

test("memoryCheck respects a maxEntries input for the mk2 ledger check", async () => {
  const repoRoot = makeRepoRoot();
  const ledger = new Ledger(repoRoot);
  for (let i = 0; i < 5; i++) ledger.append("s1", `e${i}`);

  const result = (await memoryCheck(ctx(repoRoot), { maxEntries: 2 })) as any;
  assert.equal(result.mk2.checkedEntries, 2);
});
