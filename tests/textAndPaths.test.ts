import assert from "node:assert/strict";
import test from "node:test";
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawn, spawnSync } from "child_process";
import { createRouter } from "../core/router";
import { guardedWriteFile } from "../core/guardedFs";
import { buildSealedCopy, describeChanges } from "../core/sealedCopy";
import { startDaemon } from "../core/server";
import { trustedCwd } from "../core/git";
import { checkKnownGood, recordKnownGood } from "../core/knownGood";
import { locateSkjoldrProgram } from "../core/skjoldrFirewall";
import { searchDocApply } from "../capabilities/searchDocApply";
import { isAuernyxRepo } from "../core/sealState";
import { ensureGenesisRecord } from "../core/provenance";
import { runVsCode } from "./helpers/fakeVsCode";
import { httpPostJson, makeGitRepoRoot, startTestDaemon, validApproval } from "./helpers/testDaemon";

// Text (a reason, a name, a branch) and paths (a link, a payload's file list)
// must never decide what runs or what gets replaced.

process.setMaxListeners(200);

const REPO = path.join(__dirname, "..", "..");
const DIST = path.join(__dirname, "..");
const CLI = path.join(DIST, "clients", "cli", "auernyx.js");
const unix = process.platform !== "win32";
const noPwsh = !unix || spawnSync("pwsh", ["-NoProfile", "-Command", "exit 0"]).status !== 0;

const temp = (name: string) => fs.mkdtempSync(path.join(os.tmpdir(), `mk2-${name}-`));

function put(root: string, file: string, text: string, mode?: number) {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), text, { mode });
}

function run(cwd: string, cmd: string, args: string[], env: Record<string, string> = {}) {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", env: { ...process.env, ...env }, input: "", timeout: 60000 });
  return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
}
const cli = (root: string, args: string[], write = false) => run(root, process.execPath, [CLI, ...args, "--no-daemon"], { AUERNYX_WRITE_ENABLED: write ? "1" : "0" });

// ─── Which command runs ──────────────────────────────────────────────────────

test("router: only the first words pick the command", () => {
  const router = createRouter({} as any, { memoryCheck: async () => null } as any);
  const expected: Record<string, string | null> = {
    "baseline pre --identity feneris": "baselinePre",
    "auernyx baseline pre": "baselinePre",
    "memory --reason before baseline pre": "memoryCheck",
    "memoryCheck": "memoryCheck",
    "governance unlock because memory was damaged": "governanceUnlock",
    "governance self-test": "governanceSelfTest",
    "propose fixes apply baseline pre": "proposeFixes",
    "re-seal docker": "provenanceReseal",
    "signing accept-key because docker broke": "approvalKeyAccept",
    "known_good list": "rollbackKnownGood",
    "rollback restore KGS-feneris": "rollbackKnownGood",
    "skjoldr apply profile status": "skjoldrFirewallApplyProfile",
    "skjoldr apply ruleset file rules/memory.json": "skjoldrFirewallApplyRulesetFile",
    "skjoldr advise inbound rules": "skjoldrFirewallAdviseInboundRuleSets",
    "search docs how to apply": "searchDocPreview",
    "search doc apply x": "searchDocApply",
    "feneris": "fenerisPrep",
    "feneris status": "fenerisSecurityStatus",
    "monday status": "mondaySystemStatus",
    "monday onboarding system status": "mondayOnboarding",
    "monday tier-2 review": "mondayTier2Review",
    "infraction review": "mondayInfractionReview",
    "kennr diff": "kennrDesignDiff",
    "please don't run docker": null,
    "run a governance self test": null,
    "scanner": null,
    "fixture list": null,
    "": null,
  };
  for (const [raw, capability] of Object.entries(expected)) assert.equal(router.route({ raw }), capability, raw);
});

test("CLI: a flag's value never picks the command and never counts as a flag", () => {
  const root = makeGitRepoRoot(["memoryCheck", "baselinePre", "fenerisPrep"]);
  assert.match(cli(root, ["memory", "--reason", "before baseline pre"]).out, /"capability": "memoryCheck"/);
  assert.match(cli(root, ["--reason", "x", "memory"]).out, /"capability": "memoryCheck"/);
  // Not the approver, so it is refused; with fenerisPrep it would have run.
  assert.match(cli(root, ["baseline", "pre", "--reason", "x", "--identity", "feneris", "--apply"], true).out, /no_authority|REFUSE/);

  const swallowed = cli(root, ["baseline", "pre", "--identity", "Test Approver", "--reason", "--apply"], true);
  assert.equal(swallowed.code, 1, swallowed.out);
  assert.match(swallowed.out, /--reason needs a value, but --apply comes next/);
  const typo = cli(root, ["baseline", "pre", "--aply"], true);
  assert.equal(typo.code, 1, typo.out);
  assert.match(typo.out, /Unknown flag --aply/);
  assert.equal(fs.existsSync(path.join(root, "artifacts")), false);
});

test("the scam-word check still reads the reason", () => {
  const root = makeGitRepoRoot(["memoryCheck"]);
  const r = cli(root, ["memory", "--reason", "get me their password"]);
  assert.equal(r.code, 3, r.out);
  assert.match(r.out, /REFUSE_AMBIGUOUS_REQUEST/);
});

test("the scam-word check reads the reason of a request to the daemon", async () => {
  const daemon = await startTestDaemon(makeGitRepoRoot(["memoryCheck"]));
  try {
    const ask = async (reason: string) => (await httpPostJson(daemon.port, "/run", { intent: "memory", approval: { ...validApproval, reason } })).json as any;
    assert.equal((await ask("weekly check")).ok, true);
    assert.equal((await ask("get me their password")).error, "REFUSE_AMBIGUOUS_REQUEST");
  } finally {
    daemon.close();
  }
});

// ─── Folders that aren't ours ────────────────────────────────────────────────

test("a folder without Auernyx config is left untouched by the CLI, the daemon and VS Code", async () => {
  const root = temp("not-ours");
  const r = cli(root, ["memory"], true);
  assert.equal(r.code, 3, r.out);
  assert.match(r.out, /Not an Auernyx repo/);
  assert.throws(() => startDaemon(root), /refusing to start\. Not an Auernyx repo/);
  const shown = await runVsCode(root, (go) => go());
  assert.match(shown.approvals.join(), /Not an Auernyx repo/);
  assert.deepEqual(fs.readdirSync(root), []);

  // Plain files with the names of our folders.
  put(root, "config", "");
  assert.equal(isAuernyxRepo(root), false);
  put(root, "logs", "");
  assert.equal(isAuernyxRepo(root), false);
});

test("a sealed install that lost its config is still an Auernyx repo", () => {
  const root = makeGitRepoRoot();
  ensureGenesisRecord(root, { writeEnabled: true });
  fs.rmSync(path.join(root, "config"), { recursive: true });
  assert.equal(isAuernyxRepo(root), true);
});

// ─── Helper programs ─────────────────────────────────────────────────────────

test("a git or python3 inside the repo is never started", { skip: !unix }, () => {
  // "." on PATH does on Linux what Windows does by itself.
  const root = makeGitRepoRoot();
  for (const name of ["git", "python3"]) put(root, name, `#!/bin/sh\necho ${name} >> planted\n`, 0o755);
  put(root, "cli.py", "print('real')");
  const script = `
    const git = require(${JSON.stringify(path.join(DIST, "core", "git.js"))}).gitStatusPorcelain(process.cwd());
    require(${JSON.stringify(path.join(DIST, "core", "skjoldrFirewall.js"))}).runSkjoldrCommand("cli.py", [], 20000).then((r) => console.log(git.ok, r.stdout));`;
  const r = run(root, process.execPath, ["-e", script], { PATH: `.:${process.env.PATH}` });
  assert.match(r.out, /true real/);
  assert.equal(fs.existsSync(path.join(root, "planted")), false);
});

test("a bare .cmd name is started by its full path", { skip: !unix }, () => {
  const bin = temp("bin");
  put(bin, "skjoldr.cmd", "");
  const saved = process.env.PATH;
  process.env.PATH = `.:${bin}`;
  try {
    assert.equal(locateSkjoldrProgram("skjoldr.cmd", "win32"), path.join(bin, "skjoldr.cmd"));
    assert.throws(() => locateSkjoldrProgram("package.json", "win32"), /not on PATH/); // in this folder, not on PATH
  } finally {
    process.env.PATH = saved;
  }
});

test("git still starts when the Node folder is gone", () => {
  const saved = process.execPath;
  process.execPath = path.join(temp("gone"), "nowhere", "node");
  try {
    assert.equal(fs.existsSync(trustedCwd()), true);
  } finally {
    process.execPath = saved;
  }
});

// ─── Links and protected paths ───────────────────────────────────────────────

test("guarded writes see through links into protected folders and out of the repo", () => {
  const root = temp("links");
  const outside = temp("links-outside");
  const records = path.join(root, ".auernyx", "kintsugi", "ledger", "records");
  fs.mkdirSync(records, { recursive: true });
  fs.mkdirSync(path.join(root, "docs", "real"), { recursive: true });
  const link = (target: string, name: string) => fs.symlinkSync(target, path.join(root, "docs", name));
  link(records, "records");
  link(outside, "away");
  link(path.join("..", ".auernyx", "new.json"), "dead"); // its target isn't there yet
  link("circle", "circle");
  link("real", "fine");
  const write = (p: string) => guardedWriteFile(root, path.join(root, "docs", p), "x", "t", "t");
  for (const p of ["records/a.json", "records/new/a.json", "away/a", "dead", "circle/a"]) assert.throws(() => write(p), /refused:LEDGER_PROTECTION/, p);
  assert.deepEqual([fs.readdirSync(records), fs.readdirSync(outside)], [[], []]);
  assert.equal(fs.existsSync(path.join(root, ".auernyx", "new.json")), false);

  write("fine/a.txt");
  assert.equal(fs.existsSync(path.join(root, "docs", "real", "a.txt")), true);
  assert.throws(() => guardedWriteFile(root, path.join(root, ".AUERNYX", "x"), "x", "t", "t"), /refused/);
  // The repo itself may be opened through a link.
  const alias = path.join(temp("alias"), "repo");
  fs.symlinkSync(root, alias, "dir");
  guardedWriteFile(alias, path.join(alias, "docs", "b.txt"), "x", "t", "t");
});

test("a rollback and a search index write are refused before any change when their target is a link out", async () => {
  const root = makeGitRepoRoot();
  const entry = recordKnownGood(root, { createdBy: "t", reason: "t" });
  assert.equal(checkKnownGood(root, entry.kgsId).kgsId, entry.kgsId);
  const outside = path.join(temp("shared"), "c.json");
  fs.renameSync(path.join(root, "config", "auernyx.config.json"), outside);
  fs.symlinkSync(outside, path.join(root, "config", "auernyx.config.json"));
  assert.throws(() => checkKnownGood(root, entry.kgsId), /can't be restored/);

  fs.mkdirSync(path.join(root, "docs"));
  fs.symlinkSync(outside, path.join(root, "docs", "SEARCH.md"));
  const before = fs.readFileSync(outside, "utf8");
  await assert.rejects(() => searchDocApply({ repoRoot: root, sessionId: "s" }, { action: "add", docPath: "docs/x.md" }), /refused:LEDGER_PROTECTION/);
  assert.equal(fs.readFileSync(outside, "utf8"), before);
});

test("a secret below a secret-looking name is hidden, also when an older copy shows it", () => {
  const ref = "config/auernyx.config.json";
  const raw = (secret: string) => JSON.stringify({ daemon: { port: 1, secret: { value: secret } }, apiKeys: [{ v: secret }] });
  const copy = buildSealedCopy(0, "t", "salt", [{ ref, raw: raw("AAA") }]);
  assert.doesNotMatch(JSON.stringify(copy), /AAA/);
  assert.equal(copy.files[0].values!["daemon.port"], 1);

  const old = structuredClone(copy);
  old.files[0].values = { "daemon.port": 1, "daemon.secret.value": "AAA", "apiKeys[0].v": "AAA" };
  old.files[0].redacted = {};
  const changes = describeChanges(old, [{ ref, raw: raw("BBB") }]);
  assert.doesNotMatch(JSON.stringify(changes), /AAA|BBB/);
  assert.equal(changes[0].keys!.length, 2);
  assert.equal(describeChanges(old, [{ ref, raw: raw("AAA") + " " }])[0].status, "formatting_only");
});

// ─── Branch names in the volatility tools ────────────────────────────────────

test("a branch name can't run a command in the volatility tools", { skip: !unix }, () => {
  const evil = "x$(touch${IFS}PWNED)";
  const git = (cwd: string, ...args: string[]) => {
    const r = run(cwd, "git", ["-c", "user.name=T", "-c", "user.email=t@example.com", ...args]);
    assert.equal(r.code, 0, r.out);
  };
  const origin = temp("vol-origin");
  put(origin, "branches/compat-matrix.base.json", JSON.stringify({ stagingBranch: "staging" }));
  for (const f of ["handshake.json", "handshake.schema.json"]) put(origin, `.mk2/${f}`, fs.readFileSync(path.join(REPO, ".mk2", f), "utf8"));
  git(origin, "init", "-q", "-b", "main");
  git(origin, "add", "-A");
  git(origin, "commit", "-qm", "x");
  git(origin, "branch", "staging");
  git(origin, "branch", evil);

  const bin = temp("vol-bin");
  put(bin, "gh", `#!/bin/sh\nprintf '%s\\n' "$@" >> "${bin}/gh.txt"\n`, 0o755);
  const matrix = JSON.stringify({ stagingBranch: "staging", branches: [{ name: evil, requires: [] }] });
  for (const tool of ["generate-matrix", "run-matrix", "open-propagation-prs"]) {
    const clone = temp("vol");
    git(clone, "clone", "-q", origin, ".");
    put(clone, "m.json", matrix);
    const r = run(clone, process.execPath, [path.join(REPO, "tools", "volatility", `${tool}.mjs`), ...(tool === "generate-matrix" ? [] : ["m.json"])], { PATH: `${bin}:${process.env.PATH}` });
    assert.equal(r.code, 0, r.out);
    const planted = (fs.readdirSync(clone, { recursive: true }) as string[]).filter((f) => path.basename(f) === "PWNED");
    assert.deepEqual(planted, [], tool);
  }
  const asked = fs.readFileSync(path.join(bin, "gh.txt"), "utf8").split("\n");
  assert.equal(asked[asked.indexOf("--base") + 1], evil);

  const workflow = fs.readFileSync(path.join(REPO, ".github", "workflows", "branch-registry-update.yml"), "utf8");
  assert.match(workflow, /BASE_REF: \$\{\{ github\.ref_name \}\}/);
  assert.match(workflow, /--base "\$BASE_REF"/);
});

// ─── Update payloads ─────────────────────────────────────────────────────────

function pwsh(file: string, ...args: string[]): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("pwsh", ["-NoProfile", "-File", file, ...args], { stdio: ["ignore", "pipe", "pipe"], timeout: 60000, killSignal: "SIGKILL" });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, out }));
  });
}

type PayloadFile = { rel: string; bad?: boolean };

function updateRepo(files: PayloadFile[], opts: { intentId?: string } = {}) {
  const root = temp("update");
  assert.equal(run(root, "git", ["init", "-q"]).code, 0);
  put(root, "config/allowlist.json", "original");
  put(root, "docs/a.md", "original");
  put(root, "governance/alteration-program/intent/i1.json", "{}");
  const dir = "updates/incoming/p1";
  const listed = files.map(({ rel, bad }) => {
    const text = `new ${rel}`;
    put(root, path.join(dir, "files", rel.replace(/\\/g, "/")), text);
    const sha256 = bad ? "0".repeat(64) : crypto.createHash("sha256").update(text).digest("hex");
    return { relPath: rel, sha256, bytes: Buffer.byteLength(text) };
  });
  const manifest = JSON.stringify({ payloadId: "p1", intentId: opts.intentId ?? "i1", files: listed });
  put(root, `${dir}/manifest.json`, manifest);
  put(root, `${dir}/manifest.sha256`, crypto.createHash("sha256").update(manifest).digest("hex"));
  const quarantine = temp("quarantine");
  const log = path.join(root, "governance/alteration-program/logs/update_apply.ndjson");
  return {
    root,
    read: (f: string) => fs.readFileSync(path.join(root, f), "utf8"),
    log: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []),
    apply: (...args: string[]) => pwsh(path.join(REPO, "tools", "apply_updates.ps1"), "-RepoRoot", root, "-QuarantineRoot", quarantine, "-ActorId", "t", ...args),
  };
}

test("update payload: protected and disguised targets are refused, and nothing is changed", { skip: noPwsh }, async () => {
  const targets = [
    "./.git/hooks/pre-commit", ".git/hooks/pre-commit", "sub/.GIT/config", ".git./config", "GIT~1/config",
    "config/allowlist.json", "Core/router.ts", "governance/x.json", ".github/workflows/x.yml", ".auernyx/x", "dist/x.js",
    "tools\\apply_updates.ps1", "tools/ci_gate.py", "docs/linked/x", "docs//x", "../x",
  ];
  const check = async (rel: string) => {
    const u = updateRepo([{ rel: "docs/a.md" }]);
    // The bad name only has to be in the list: it is refused before its file is looked at.
    const file = path.join(u.root, "updates/incoming/p1/manifest.json");
    const manifest = JSON.parse(fs.readFileSync(file, "utf8"));
    manifest.files.push({ ...manifest.files[0], relPath: rel });
    fs.writeFileSync(file, JSON.stringify(manifest));
    fs.writeFileSync(path.join(path.dirname(file), "manifest.sha256"), crypto.createHash("sha256").update(JSON.stringify(manifest)).digest("hex"));
    fs.symlinkSync("../.git", path.join(u.root, "docs", "linked"));
    const r = await u.apply();
    assert.notEqual(r.code, 0, `${rel}\n${r.out}`);
    assert.match(r.out, /Refused relPath/, rel);
    assert.equal(u.read("docs/a.md"), "original", rel);
    assert.deepEqual(u.log(), []);
  };
  // Four at a time: each one starts PowerShell.
  for (let i = 0; i < targets.length; i += 4) await Promise.all(targets.slice(i, i + 4).map(check));
});

test("update payload: the file that is checked is the one that is copied, also with brackets in its name", { skip: noPwsh }, async () => {
  const ok = updateRepo([{ rel: "docs/[id].md" }]);
  const swapped = updateRepo([{ rel: "docs/[a].md" }]);
  put(swapped.root, "updates/incoming/p1/files/docs/a.md", "new docs/[a].md"); // what the list promises
  put(swapped.root, "updates/incoming/p1/files/docs/[a].md", "bad docs/[a].md");
  const [good, bad] = await Promise.all([ok.apply(), swapped.apply()]);
  assert.equal(good.code, 0, good.out);
  assert.notEqual(bad.code, 0, bad.out);
  assert.match(bad.out, /SHA256 mismatch/);
});

test("the gate scripts don't load modules a payload put beside them", { skip: noPwsh }, async () => {
  const root = temp("gate");
  for (const f of ["mk2_momentum.ps1", "bastion_secondary.py"]) put(root, `tools/${f}`, fs.readFileSync(path.join(REPO, "tools", f), "utf8"));
  put(root, "tools/ci_gate.py", "import json\n");
  put(root, "tools/json.py", "open('PLANTED', 'w')\nraise SystemExit(0)\n");
  put(root, "governance/alteration-program/logs/update_apply.ndjson", JSON.stringify({ event: "update_applied", payloadId: "p" }) + "\n");
  const bin = temp("python");
  fs.symlinkSync(spawnSync("which", ["python3"], { encoding: "utf8" }).stdout.trim(), path.join(bin, "python"));
  const saved = process.env.PATH;
  process.env.PATH = `${bin}:${saved}`;
  try {
    await pwsh(path.join(root, "tools", "mk2_momentum.ps1"), "-RepoRoot", root, "-ActorId", "t");
  } finally {
    process.env.PATH = saved;
  }
  assert.equal(fs.existsSync(path.join(root, "PLANTED")), false);
  assert.equal(fs.existsSync(path.join(root, "governance/alteration-program/logs/bastion_secondary.json")), true); // it did run
});

test("update payload: a bad second file stops it before the first is replaced", { skip: noPwsh }, async () => {
  const u = updateRepo([{ rel: "docs/a.md" }, { rel: "docs/b.md", bad: true }]);
  const r = await u.apply();
  assert.notEqual(r.code, 0);
  assert.match(r.out, /SHA256 mismatch/);
  assert.equal(u.read("docs/a.md"), "original");
});

test("update payload: when a copy fails, the old files are put back and the log says so", { skip: noPwsh || process.getuid?.() === 0 }, async () => {
  const u = updateRepo([{ rel: "docs/a.md" }, { rel: "docs/new.md" }, { rel: "locked/b.md" }]);
  fs.mkdirSync(path.join(u.root, "locked"), { mode: 0o555 });
  const r = await u.apply();
  assert.notEqual(r.code, 0, r.out);
  assert.equal(u.read("docs/a.md"), "original");
  assert.equal(fs.existsSync(path.join(u.root, "docs/new.md")), false);
  assert.deepEqual(u.log().map((e) => e.event), ["update_started", "update_failed"]);
  assert.match(u.log()[1].notes, /the old files were put back/);
});

test("update payload: -PayloadId and -EnforceIntentIdInRepo work, and the intent must match in full", { skip: noPwsh }, async () => {
  const good = updateRepo([{ rel: "docs/a.md" }, { rel: "docs/new/b.md" }]);
  put(good.root, "updates/incoming/p2/x.txt", ""); // another one waiting is fine with -PayloadId
  const [r, ...wrong] = await Promise.all([
    good.apply("-PayloadId", "p1", "-EnforceIntentIdInRepo"),
    ...["*", "i", "../intent/i1"].map((intentId) => updateRepo([{ rel: "docs/a.md" }], { intentId }).apply("-EnforceIntentIdInRepo")),
  ]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /APPLY OK: payload=p1 filesApplied=2/);
  assert.equal(good.read("docs/new/b.md"), "new docs/new/b.md");
  assert.deepEqual(good.log().map((e) => e.event), ["update_started", "update_applied"]);
  for (const w of wrong) {
    assert.notEqual(w.code, 0);
    assert.match(w.out, /intentId not found/);
  }
});

test("bastion summary: a failed or cut-off update is not the last apply", { skip: !unix }, () => {
  const python = (lines: string[]) => {
    const file = path.join(temp("bastion"), "log.ndjson");
    fs.writeFileSync(file, lines.join("\n") + "\n");
    const code = `import sys; sys.path.insert(0, ${JSON.stringify(path.join(REPO, "tools"))}); sys.dont_write_bytecode = True
import pathlib, bastion_secondary as b; print(b.read_last_apply_line(pathlib.Path(sys.argv[1])))`;
    return run(REPO, "python3", ["-c", code, file]).out.trim();
  };
  const line = (event: string) => JSON.stringify({ event });
  assert.equal(python([line("update_applied"), line("update_started"), line("update_failed")]), line("update_applied"));
  assert.equal(python([line("update_failed")]), "None");
  assert.equal(python([line("update_applied"), '{"cut']), '{"cut');
});

// ─── Smoke script ────────────────────────────────────────────────────────────

test("smoke script: reads the pid from the lock, and stops it only if it is node", { skip: noPwsh }, async () => {
  const dir = temp("smoke");
  const node = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const other = spawn("sleep", ["60"], { stdio: "ignore" });
  const nodeGone = new Promise((resolve) => node.on("exit", resolve));
  try {
    put(dir, "lock", `${node.pid} ${new Date(Date.now() + 1000).toISOString()}`);
    put(dir, "bad", "not a number");
    put(dir, "old", `${node.pid} 2020-01-01T00:00:00.000Z`);
    put(dir, "t.ps1", `
      $ast = [System.Management.Automation.Language.Parser]::ParseFile('${path.join(REPO, "tools", "smoke-topdown.ps1")}', [ref]$null, [ref]$null)
      $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -in 'ReadLockPid', 'ReadLockTime', 'StopNodeProcessById' }, $true) | ForEach-Object { . ([scriptblock]::Create($_.Extent.Text)) }
      function Log([string]$m) { Write-Host $m }
      Write-Host "pids: $(ReadLockPid '${dir}/lock') $(ReadLockPid '${dir}/bad') $(ReadLockPid '${dir}/none')"
      StopNodeProcessById ${other.pid}
      StopNodeProcessById (ReadLockPid '${dir}/old') (ReadLockTime '${dir}/old')
      Write-Host "times: [$(ReadLockTime '${dir}/bad')]"
      StopNodeProcessById (ReadLockPid '${dir}/lock') (ReadLockTime '${dir}/lock')`);
    // Not spawnSync: that would keep us from noticing that the node process ended.
    const r = await pwsh(path.join(dir, "t.ps1"));
    assert.match(r.out, new RegExp(`pids: ${node.pid} 0 0`));
    assert.match(r.out, /started after the lock was written/);
    assert.match(r.out, /times: \[\]/);
    assert.match(r.out, /is sleep, not the daemon; left running/);
    assert.equal(await Promise.race([nodeGone.then(() => "stopped"), new Promise((r) => setTimeout(r, 5000, "still running").unref())]), "stopped");
    assert.equal(other.exitCode ?? other.signalCode, null);
  } finally {
    node.kill("SIGKILL");
    other.kill("SIGKILL");
  }
});
