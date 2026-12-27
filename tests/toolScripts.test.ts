import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawnSync } from "child_process";
import { makeGitRepoRoot } from "./helpers/testDaemon";

// The scripts around Mk2 (audits, scans, release evidence, PR checks) must fail
// when what they check failed, or when they could not check it.

const REPO = path.join(__dirname, "..", "..");
const CLI = path.join(__dirname, "..", "clients", "cli", "auernyx.js");
const has = (cmd: string, ...args: string[]) => spawnSync(cmd, args).status === 0;
const unix = process.platform !== "win32";
const noPwsh = !unix || !has("pwsh", "-NoProfile", "-Command", "exit 0");
const which = (cmd: string) => spawnSync("which", [cmd], { encoding: "utf8" }).stdout.trim();

const temp = (name: string) => fs.mkdtempSync(path.join(os.tmpdir(), `mk2-${name}-`));

function put(root: string, file: string, text: string, mode?: number) {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), text, { mode });
}

function copyIn(root: string, ...files: string[]) {
  for (const f of files) put(root, f, fs.readFileSync(path.join(REPO, f), "utf8"));
}

// A folder of links to put on PATH, so a script finds a program under another name.
function links(names: Record<string, string>): string {
  const dir = temp("path");
  for (const [name, target] of Object.entries(names)) fs.symlinkSync(target, path.join(dir, name));
  return dir;
}

function run(cwd: string, cmd: string, args: string[], env: Record<string, string> = {}) {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", env: { ...process.env, ...env }, input: "", timeout: 60000 });
  return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
}

const git = (cwd: string, ...args: string[]) => assert.equal(run(cwd, "git", ["-c", "user.name=T", "-c", "user.email=t@example.com", ...args]).code, 0, args.join(" "));

// ─── Dependency check on pull requests ───────────────────────────────────────

function dependencyRepo(change: (pkg: any, lock: any) => void) {
  const root = temp("deps");
  const pkg = { dependencies: { good: "^1.0.0" }, devDependencies: { bad: "^2.0.0" } };
  const lock = { packages: { "": {}, "node_modules/good": { version: "1.0.0" }, "node_modules/bad": { version: "2.0.0" }, "node_modules/deep": { version: "3.0.0" } } as any };
  const save = () => {
    put(root, "package.json", JSON.stringify(pkg));
    put(root, "package-lock.json", JSON.stringify(lock));
  };
  // Stands in for the CLI: answers like analyzeDependency, and fails for "bad".
  put(root, "dist/clients/cli/auernyx.js", `
    const a = process.argv; const v = (n) => a[a.indexOf(n) + 1];
    require("fs").appendFileSync("calls.txt", v("--package") + " " + v("--from") + " " + v("--to") + "\\n");
    const ok = v("--package") !== "bad";
    console.log(JSON.stringify({ result: [{ output: { ok, packageName: v("--package"), newVersion: v("--to"), riskLevel: "low", recommendation: ok ? "approve" : "reject", evidence: ["because | @someone"] } }] }));
    process.exitCode = ok ? 0 : 6;`);
  save();
  git(root, "init", "-q");
  git(root, "add", "package.json", "package-lock.json");
  git(root, "commit", "-qm", "base");
  change(pkg, lock);
  save();
  git(root, "add", "package.json", "package-lock.json");
  git(root, "commit", "-q", "--allow-empty", "-m", "head");
  const r = run(root, process.execPath, [path.join(REPO, "tools", "dependency-review.mjs"), "HEAD^1", "HEAD", "report.md"]);
  const calls = fs.existsSync(path.join(root, "calls.txt")) ? fs.readFileSync(path.join(root, "calls.txt"), "utf8").trim().split("\n") : [];
  const reportFile = path.join(root, "report.md");
  return { ...r, calls, report: fs.existsSync(reportFile) ? fs.readFileSync(reportFile, "utf8") : "" };
}

test("dependency check: gives the real old and new version of each changed direct package", () => {
  const r = dependencyRepo((pkg, lock) => {
    pkg.dependencies.good = "^1.0.1";
    lock.packages["node_modules/good"].version = "1.0.1";
    lock.packages["node_modules/deep"].version = "3.0.1";
  });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.calls, ["good 1.0.0 1.0.1"]);
  assert.match(r.report, /\| good \| 1\.0\.0 \| 1\.0\.1 \| low \| \*\*approve\*\*/);
  assert.match(r.report, /NOTE: 1 package/);
  assert.doesNotMatch(r.report, /@someone/); // would notify a real account
});

test("dependency check: one failed package fails the whole check", () => {
  const r = dependencyRepo((_pkg, lock) => {
    lock.packages["node_modules/good"].version = "1.0.1";
    lock.packages["node_modules/bad"].version = "2.0.1";
  });
  assert.equal(r.code, 1);
  assert.equal(r.calls.length, 2);
  assert.match(r.report, /\| bad .*CHECK FAILED/);
  assert.match(r.report, /Result: \*\*FAILED\*\*/);
});

test("dependency check: a change only in the lock file is checked; no change, or a new package, fails", () => {
  const indirect = dependencyRepo((_pkg, lock) => { lock.packages["node_modules/deep"].version = "3.0.1"; });
  assert.equal(indirect.code, 0, indirect.out);
  assert.deepEqual(indirect.calls, ["deep 3.0.0 3.0.1"]);

  const nothing = dependencyRepo(() => {});
  assert.equal(nothing.code, 1);
  assert.match(nothing.report, /nothing was checked/);

  const added = dependencyRepo((pkg, lock) => {
    pkg.dependencies.fresh = "1.0.0";
    lock.packages["node_modules/fresh"] = { version: "1.0.0" };
  });
  assert.equal(added.code, 1);
  assert.match(added.report, /fresh .*check it by hand/);
});

test("the dependency workflow runs that check, and lets it fail the job", () => {
  const text = fs.readFileSync(path.join(REPO, ".github", "workflows", "auernyx-dependency-review.yml"), "utf8");
  assert.match(text, /run: node tools\/dependency-review\.mjs HEAD\^1 HEAD/);
  assert.doesNotMatch(text, /exit 0|continue-on-error/);
});

test("CLI: analyze dependency passes the package on, whatever its name routes to", () => {
  const root = makeGitRepoRoot(["analyzeDependency", "memoryCheck"]);
  const r = run(root, process.execPath, [CLI, "analyze", "dependency", "--no-daemon", "--package", "scan", "--from", "not-a-version", "--to", "1.0.0"]);
  assert.equal(r.code, 6, r.out);
  assert.match(r.out, /"capability": "analyzeDependency"/);
  assert.match(r.out, /"packageName": "scan"/);

  // A later word doesn't make it another command.
  assert.equal(run(root, process.execPath, [CLI, "analyze", "memory", "--no-daemon"]).code, 2);
  assert.equal(run(root, process.execPath, [CLI, "analyze", "foo", "--no-daemon"]).code, 2);
});

// ─── Momentum script ─────────────────────────────────────────────────────────

function momentumRepo(opts: { payloads: string[]; lastApply?: string; applyExit?: number }) {
  const root = temp("momentum");
  copyIn(root, "tools/mk2_momentum.ps1");
  put(root, "tools/apply_updates.ps1", `exit ${opts.applyExit ?? 0}`);
  put(root, "tools/ci_gate.py", "");
  put(root, "tools/bastion_secondary.py", `print('${JSON.stringify({ mk2Gate: "PASS", headCommit: "abc", lastApply: opts.lastApply ? { payloadId: opts.lastApply, manifestSha256: "old-hash" } : null })}')`);
  for (const p of opts.payloads) put(root, `updates/incoming/${p}/x.txt`, "");
  const PATH = `${links({ python: which("python3") })}:${process.env.PATH}`;
  return (...args: string[]) => run(root, "pwsh", ["-NoProfile", "-File", path.join(root, "tools", "mk2_momentum.ps1"), "-RepoRoot", root, "-ActorId", "t", ...args], { PATH });
}

test("momentum: a payload that isn't there fails, and an older payload is never shown as this run's", { skip: noPwsh }, () => {
  const typo = momentumRepo({ payloads: ["p2"], lastApply: "p1" })("-PayloadId", "p3");
  assert.notEqual(typo.code, 0);
  assert.match(typo.out, /'p3' was not found/);
  assert.doesNotMatch(typo.out, /MOMENTUM OK/);

  const none = momentumRepo({ payloads: [], lastApply: "p1" })();
  assert.equal(none.code, 0, none.out);
  assert.match(none.out, /apply=skipped payload=none .*manifestSha256=none/);
  assert.doesNotMatch(none.out, /Kotlin proof battery PASS/);

  const good = momentumRepo({ payloads: ["p2"], lastApply: "p2" })("-PayloadId", "p2");
  assert.equal(good.code, 0, good.out);
  assert.match(good.out, /apply=applied payload=p2/);
});

test("momentum: an apply that failed, or left no record of its own, fails", { skip: noPwsh }, () => {
  for (const opts of [{ payloads: ["p2"], lastApply: "p2", applyExit: 3 }, { payloads: ["p2"], lastApply: "p1" }, { payloads: ["p2"] }]) {
    const r = momentumRepo(opts)();
    assert.notEqual(r.code, 0, r.out);
    assert.doesNotMatch(r.out, /MOMENTUM OK/);
  }
});

// ─── Dependabot audit ────────────────────────────────────────────────────────

test("Dependabot audit: without a working git it fails, and the restore script stops", { skip: !unix }, () => {
  const root = temp("audit");
  copyIn(root, "tools/audit-dependabot.py", "tools/restore-dependabot-governance.py", "tools/intent_generator.py");
  const python = which("python3");
  const audit = path.join(root, "tools", "audit-dependabot.py");
  const restore = path.join(root, "tools", "restore-dependabot-governance.py");

  const noGit = { PATH: links({ python3: python }) };
  for (const env of [noGit, {} /* git works, but this is not a repo */] as Record<string, string>[]) {
    const a = run(root, python, [audit], env);
    assert.equal(a.code, 2, a.out);
    assert.match(a.out, /AUDIT FAILED/);
    assert.doesNotMatch(a.out, /No governance violations/);
    const b = run(root, python, [restore, "--dry-run"], env);
    assert.equal(b.code, 1, b.out);
    assert.doesNotMatch(b.out, /intact/);
  }

  git(root, "init", "-q");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "work");
  git(root, "commit", "-q", "--allow-empty", "--allow-empty-message", "-m", "");
  assert.equal(run(root, python, [audit]).code, 0);
  assert.equal(run(root, python, [restore, "--dry-run"]).code, 0);
  git(root, "commit", "-q", "--allow-empty", "-m", "bump x from 1.0.0 to 1.0.1");
  assert.equal(run(root, python, [audit]).code, 1);
});

// ─── Generated intent records ────────────────────────────────────────────────

test("intent records: the three tools say that nobody reviewed the change, and claim nothing about it", { skip: !unix }, () => {
  const python = which("python3");
  const tools = ["tools/audit-dependabot.py", "tools/restore-dependabot-governance.py", "tools/intent_generator.py", "tools/dependabot"];
  const schema = JSON.parse(fs.readFileSync(path.join(REPO, "governance/alteration-program/schema/intent.schema.json"), "utf8"));
  for (const governance of [false, true]) {
    const root = temp("intent");
    copyIn(root, ...tools);
    git(root, "init", "-q");
    git(root, "add", "-A");
    git(root, "commit", "-qm", "work");
    // Looks like a small update of a dev package, but changes the source too.
    put(root, "package.json", "{}");
    put(root, "core/router.ts", "changed");
    if (governance) put(root, "governance/règle.json", "{}"); // git quotes this name
    git(root, "add", "package.json", "core", ...(governance ? ["governance"] : []));
    git(root, "commit", "-qm", "bump prettier from 1.0.0 to 1.0.1 (#7)");
    const sha = run(root, "git", ["rev-parse", "HEAD"]).out.trim();

    const dir = path.join(root, "governance/alteration-program/intent");
    for (const args of [["tools/dependabot", "--commit", sha, "--actor-id", "tester"], ["tools/intent_generator.py", "--commit", sha, "--actor-id", "tester"], ["tools/restore-dependabot-governance.py"]]) {
      const label = `${args[0]} governance=${governance}`;
      // From another folder: the record still belongs in the repo's own intent folder.
      const r = run(path.join(root, "core"), python, [path.join(root, args[0]), ...args.slice(1)]);
      assert.equal(r.code, 0, `${label}\n${r.out}`);
      const files = fs.readdirSync(dir);
      assert.equal(files.length, 1, label);
      const text = fs.readFileSync(path.join(dir, files[0]), "utf8");
      const intent = JSON.parse(text);
      assert.equal(intent.riskClass, "not_reviewed", label);
      assert.ok(schema.properties.riskClass.enum.includes(intent.riskClass), label);
      assert.deepEqual(intent.scope.out, [], label);
      assert.equal(intent.governanceImpact, governance, label);
      assert.equal(intent.changeClass, governance ? "trunk" : "branch", label);
      assert.equal(intent.evidence.required, governance, label);
      // Governance records can only be closed with a receipt.
      assert.equal(intent.status, args[0].includes("restore") && !governance ? "closed" : "draft", label);
      assert.match(intent.verification.plan, /Not reviewed/, label);
      assert.match(intent.evidence.notes, /Not reviewed/, label);
      assert.doesNotMatch(text, /was reviewed|in_review|Automated dependency update/, label);
      fs.rmSync(dir, { recursive: true });
    }
  }
});

// ─── Update payload builder ──────────────────────────────────────────────────

test("payload builder: one file or many, full or relative folder, hidden files too, and the updater accepts the result", { skip: noPwsh }, () => {
  const root = temp("payload");
  git(root, "init", "-q");
  put(root, "one/docs/a.md", "a");
  put(root, "many/docs/a.md", "a");
  put(root, "many/docs/sub/b.md", "b");
  put(root, "many/docs/.hidden/.c", "c");
  const cases: [string, string, string[]][] = [
    ["p1", path.join(root, "one"), ["docs/a.md"]],
    ["p2", path.join(root, "many"), ["docs/.hidden/.c", "docs/a.md", "docs/sub/b.md"]],
    ["p3", "many/", ["docs/.hidden/.c", "docs/a.md", "docs/sub/b.md"]],
    ["p4", "./one", ["docs/a.md"]],
  ];
  for (const [id, staging, want] of cases) {
    const r = run(root, "pwsh", ["-NoProfile", "-File", path.join(REPO, "tools", "build_payload.ps1"), "-StagingRoot", staging, "-IncomingRoot", "updates/incoming", "-IntentId", "i1", "-PayloadId", id]);
    assert.equal(r.code, 0, `${id}\n${r.out}`);
    const manifest = JSON.parse(fs.readFileSync(path.join(root, "updates/incoming", id, "manifest.json"), "utf8"));
    assert.deepEqual(manifest.files.map((f: any) => f.relPath).sort(), want, id);
    for (const f of want) assert.ok(fs.existsSync(path.join(root, "updates/incoming", id, "files", f)), `${id} ${f}`);
  }
  const apply = run(root, "pwsh", ["-NoProfile", "-File", path.join(REPO, "tools", "apply_updates.ps1"), "-RepoRoot", root, "-QuarantineRoot", temp("quarantine"), "-ActorId", "t", "-PayloadId", "p3"]);
  assert.equal(apply.code, 0, apply.out);
  assert.equal(fs.readFileSync(path.join(root, "docs/sub/b.md"), "utf8"), "b");
  assert.equal(fs.readFileSync(path.join(root, "docs/.hidden/.c"), "utf8"), "c");
});

// ─── Path and retired-word scans ─────────────────────────────────────────────

test("path scan: one hit is reported, folders of others are skipped, and its second scan can fail it", { skip: noPwsh }, () => {
  const make = () => {
    const root = temp("scan");
    copyIn(root, "tools/qa/Scan-HardcodedPaths.ps1", "tools/qa/Scan-RetiredBrand.ps1");
    return root;
  };
  const scan = (root: string, script = "Scan-HardcodedPaths.ps1", ...args: string[]) => run(root, "pwsh", ["-NoProfile", "-File", path.join(root, "tools", "qa", script), ...args]);

  const clean = make();
  put(clean, "a.md", "the PC is called Citadel");
  put(clean, "node_modules/x/a.md", "C:\\AEsir");
  const ok = scan(clean);
  assert.equal(ok.code, 0, ok.out);
  assert.match(ok.out, /no retired word is set/);

  const one = scan(clean, "Scan-RetiredBrand.ps1", "-Token", "citadel is not here");
  assert.equal(one.code, 0, one.out);
  const word = scan(clean, "Scan-RetiredBrand.ps1", "-Token", "called citadel");
  assert.equal(word.code, 1, word.out);
  assert.match(word.out, /HITS: 1/);

  const hit = make();
  put(hit, "a.md", "C:\\AEsir");
  const r = scan(hit);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /HARD-CODED PATH HITS: 1/);

  const broken = make();
  put(broken, "tools/qa/Scan-RetiredBrand.ps1", "exit 1");
  assert.equal(scan(broken).code, 1);
  fs.rmSync(path.join(broken, "tools", "qa", "Scan-RetiredBrand.ps1"));
  assert.equal(scan(broken).code, 1);
});

// ─── Branch launcher ─────────────────────────────────────────────────────────

function branchRepo(baseline?: string, folder = "trunk") {
  const root = path.join(temp("branch"), folder);
  copyIn(root, "consumers/branches/lib/BranchInvoke.ps1");
  put(root, "entry.ps1", `Set-Content -LiteralPath '${root}/ran.txt' -Value 'ran'; exit 0`);
  put(root, "config/branches.json", JSON.stringify({ branches: { demo: { entry: path.join(root, "entry.ps1"), type: "powershell" } } }));
  put(root, "go.ps1", `. "$PSScriptRoot/consumers/branches/lib/BranchInvoke.ps1"\n$r = Invoke-BranchWithReceipt -BranchName 'demo' -RunBaseline\nexit $r.exitCode`);
  if (baseline !== undefined) put(root, "baseline.ps1", baseline);
  const env = {
    PATH: `${links({ powershell: which("pwsh") })}:${process.env.PATH}`,
    TEMP: os.tmpdir(),
    AUERNYX_BASELINE_SCRIPT: baseline === undefined ? "" : path.join(root, "baseline.ps1"),
    BASELINE_SCRIPT: "",
  };
  const dir = path.join(root, "artifacts", "receipts", "branches");
  return {
    root,
    go: (extra: Record<string, string> = {}) => run(root, "pwsh", ["-NoProfile", "-File", path.join(root, "go.ps1")], { ...env, ...extra }),
    ran: () => fs.existsSync(path.join(root, "ran.txt")),
    receipts: () => fs.readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8").replace(/^\uFEFF/, ""))),
  };
}

test("branch launcher: no baseline script, or a failing one, means the branch doesn't run and the receipt says why", { skip: noPwsh }, () => {
  for (const [baseline, why] of [[undefined, /no baseline script/], ["exit 7", /exit 7/]] as const) {
    const b = branchRepo(baseline);
    const r = b.go();
    assert.equal(r.code, 4, r.out);
    assert.equal(b.ran(), false);
    const [receipt] = b.receipts();
    assert.match(receipt.baseline.problem, why);
    assert.equal(receipt.baseline.enabled, false);
    assert.equal(receipt.baseline.requested, true);
    assert.equal(receipt.execution.kind, "not_run");
  }
});

test("branch launcher: a name with a dash reads the documented setting, with an underscore", { skip: noPwsh }, () => {
  const b = branchRepo();
  copyIn(b.root, "config/branches.json"); // the real one: squad-bat has no entry
  put(b.root, "go.ps1", `. "$PSScriptRoot/consumers/branches/lib/BranchInvoke.ps1"\n$r = Invoke-BranchWithReceipt -BranchName 'squad-bat'\nexit $r.exitCode`);
  assert.equal(b.go().code, 2);
  const r = b.go({ AUERNYX_BRANCH_ENTRY_SQUAD_BAT: path.join(b.root, "entry.ps1") });
  assert.equal(r.code, 0, r.out);
  assert.equal(b.ran(), true);
  assert.equal(b.receipts()[0].branch.entrySource, "env");
});

test("branch launcher: a baseline without output works, a failure after the branch shows, receipts are never overwritten", { skip: noPwsh }, () => {
  const quiet = branchRepo("exit 0");
  for (let i = 1; i <= 2; i++) {
    const r = quiet.go();
    assert.equal(r.code, 0, r.out);
    assert.equal(quiet.receipts().length, i);
  }
  assert.equal(quiet.ran(), true);
  assert.equal(quiet.receipts()[0].baseline.enabled, true);

  const spaced = branchRepo("exit 0", "my trunk");
  const s = spaced.go();
  assert.equal(s.code, 0, s.out);
  assert.equal(spaced.ran(), true);

  const after = branchRepo("param($Mode) if ($Mode -eq 'post') { exit 9 }");
  const r = after.go();
  assert.equal(r.code, 5, r.out);
  assert.equal(after.ran(), true);
  assert.match(after.receipts()[0].baseline.problem, /after it failed: .*exit 9/);
});

// ─── Release evidence ────────────────────────────────────────────────────────

test("release evidence: every step has its own receipt and answer; no approver or a wrong answer fails", { skip: noPwsh }, () => {
  const root = makeGitRepoRoot(["baselinePre"]);
  copyIn(root, "tools/proof-battery-release.ps1");
  put(root, "dist/clients/cli/auernyx.js", `process.argv[1] = ${JSON.stringify(CLI)}; require(${JSON.stringify(CLI)});`);
  const go = (...args: string[]) => run(root, "pwsh", ["-NoProfile", "-File", path.join(root, "tools", "proof-battery-release.ps1"), ...args]);
  const evidence = path.join(root, "artifacts", "release_evidence");
  const manifests = () => fs.readdirSync(evidence).sort().map((d) => JSON.parse(fs.readFileSync(path.join(evidence, d, "manifest.json"), "utf8").replace(/^\uFEFF/, "")));

  const nobody = go();
  assert.equal(nobody.code, 1, nobody.out);
  assert.match(nobody.out, /nothing was run/);
  assert.equal(fs.existsSync(evidence), false);

  // Not sealed yet: step 2 is refused, but for another reason than the one to prove.
  const unsealed = go("-ApproverIdentity", "Test Approver", "-TagName", "a");
  assert.equal(unsealed.code, 1, unsealed.out);
  assert.match(unsealed.out, /\[FAIL\] 02_apply_without_env expected answer 'write_disabled'/);

  const gitignore = fs.readFileSync(path.join(root, ".gitignore"), "utf8");
  const good = go("-ApproverIdentity", "Test Approver", "-TagName", "b"); // step 3 of the first run sealed it
  assert.equal(good.code, 0, good.out);
  const manifest = manifests().find((m) => m.tag === "b");
  assert.equal(manifest.result, "PASS");
  assert.deepEqual(manifest.steps.map((s: any) => s.answer), ["OK_PREVIEW_ONLY", "write_disabled", "preflight_git_dirty", "canon_not_gitignored"]);
  assert.equal(new Set(manifest.steps.map((s: any) => s.receipt_dir_name)).size, 4);
  assert.equal(fs.readFileSync(path.join(root, ".gitignore"), "utf8"), gitignore);

  // Writes turned on in the config must not turn step 2 into a real baseline.
  put(root, "config/auernyx.config.json", JSON.stringify({ writeEnabled: true, governance: { approverIdentity: "Test Approver" } }));
  const snapshots = () => fs.existsSync(path.join(root, "artifacts", "known_good", "entries")) ? fs.readdirSync(path.join(root, "artifacts", "known_good", "entries")).length : 0;
  fs.rmSync(path.join(root, ".auernyx"), { recursive: true });
  fs.rmSync(path.join(root, "logs"), { recursive: true });
  const had = snapshots();
  go("-ApproverIdentity", "Test Approver", "-TagName", "d1"); // seals it again
  const on = go("-ApproverIdentity", "Test Approver", "-TagName", "d2");
  assert.equal(on.code, 0, on.out);
  assert.equal(snapshots(), had);

  put(root, "config/vscode-policy.json", JSON.stringify({ canon_rules: { must_be_gitignored: false } }));
  const off = go("-ApproverIdentity", "Test Approver", "-TagName", "c");
  assert.match(off.out, /\[SKIPPED\] 04_canon_not_ignored/);
});
