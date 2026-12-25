import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync, spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

// Runs the real steps of .github/workflows/mk2-alteration-gate.yml, in order,
// against throwaway git repos. GitHub itself is stood in for: `actions/checkout`
// is a clone, the API answers from a list of reviews, and `${{ }}` / `if:` are
// filled in from a made-up event. Not covered: GitHub's own event, token and
// check-run behavior.

const REPO = path.join(__dirname, "..", "..");
const WORKFLOW = fs.readFileSync(path.join(REPO, ".github", "workflows", "mk2-alteration-gate.yml"), "utf8");
const AUTH = "governance/alteration-program/authorization";
const ALLOWLIST = `${AUTH}/allowlist.json`;
const OWNER = "Ghostwolf101";

type Step = { name: string; id?: string; if?: string; uses?: string; run?: string; ref?: string; script?: string; env: Record<string, string> };
type Review = { state: string; commit: string; login?: string };

const indentOf = (l: string) => l.length - l.trimStart().length;

// Just enough YAML for this one file: `key: value`, block text (| and >), env maps.
function jobSteps(job: string): Step[] {
  const lines = WORKFLOW.split("\n");
  const start = lines.indexOf(`  ${job}:`);
  assert.ok(start >= 0, `job ${job} not found`);
  let end = lines.findIndex((l, i) => i > start && /^ {2}[\w-]+:/.test(l));
  if (end < 0) end = lines.length;
  const steps: Step[] = [];
  let i = lines.indexOf("    steps:", start) + 1;
  let inEnv = false;
  while (i < end) {
    const line = lines[i];
    const m = /^( {6}- | {8}| {10})([\w-]+):\s*(.*)$/.exec(line);
    i++;
    if (!m || line.trimStart().startsWith("#")) continue;
    if (m[1].includes("-")) steps.push({ name: "", env: {} });
    const step = steps[steps.length - 1];
    let value = m[3];
    if (/^[|>]$/.test(value)) {
      const depth = m[1].length;
      const block: string[] = [];
      while (i < end && (!lines[i].trim() || indentOf(lines[i]) > depth)) block.push(lines[i++]);
      const cut = Math.min(...block.filter((l) => l.trim()).map(indentOf));
      value = block.map((l) => l.slice(cut)).join(value === ">" ? " " : "\n");
    }
    if (m[1].length === 8) inEnv = m[2] === "env";
    if (m[2] === "env" || m[2] === "with") continue;
    if (m[1].length === 10 && inEnv) step.env[m[2]] = value;
    else (step as any)[m[2]] = value;
  }
  return steps;
}

function evaluate(expr: string, ctx: any): any {
  const js = expr.replace(/'[^']*'|\b(?:github|steps|needs|secrets)(?:\.[\w-]+)+/g, (t) => {
    if (t.startsWith("'")) return t;
    const v = t.split(".").reduce((o: any, k) => (o === undefined || o === null ? undefined : o[k]), ctx);
    return `(${JSON.stringify(v ?? "")})`;
  });
  return new Function("toJson", "always", `return (${js});`)(JSON.stringify, () => true);
}

const fill = (text: string, ctx: any) => text.replace(/\$\{\{(.*?)\}\}/g, (_m, e) => String(evaluate(e, ctx)));

const GIT_ENV = {
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.invalid",
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe", env: { ...process.env, ...GIT_ENV } }).trim();

function write(cwd: string, rel: string, content: string) {
  fs.mkdirSync(path.dirname(path.join(cwd, rel)), { recursive: true });
  fs.writeFileSync(path.join(cwd, rel), content);
}

function commit(cwd: string, msg: string) {
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "--allow-empty", "-m", msg);
  return git(cwd, "rev-parse", "HEAD");
}

const SCRIPT_HOST = `
const input = JSON.parse(process.env.TEST_INPUT);
const fs = require("fs");
const out = (k, v) => fs.appendFileSync(process.env.GITHUB_OUTPUT, k + "=" + v + "\\n");
const summary = { addHeading: () => summary, addCodeBlock: () => summary, write: async () => {} };
const core = { setOutput: out, info: console.log, warning: console.log, summary, setFailed: (m) => { console.log(m); process.exitCode = 1; } };
const context = { repo: { owner: "o", repo: "r" }, issue: { number: 1 }, actor: input.actor, payload: { pull_request: input.pr } };
const github = {
  paginate: async (fn, args) => (await fn({ ...args, everything: true })).data,
  rest: {
    pulls: { listReviews: async (a) => ({ data: a.everything ? input.reviews : input.reviews.slice(0, 30) }),
      get: async () => ({ data: input.pr }), listCommits: async () => ({ data: input.commits }),
      listFiles: async () => ({ data: [{ filename: "package.json" }] }) },
    issues: { createComment: async () => {} },
    checks: { create: async (c) => console.log("REGISTERED " + c.name + " " + c.head_sha) },
  },
};
(async () => { SCRIPT })().catch((e) => { console.log(e); process.exitCode = 1; });
`;

class Scenario {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "mk2-gate-run-"));
  up = path.join(this.root, "upstream");
  base: string;
  log = "";

  constructor() {
    git(this.root, "init", "-q", "-b", "main", this.up);
    for (const f of ["tools/ci_gate.py", ".github/scripts/avrs-dependabot.js"]) {
      write(this.up, f, fs.readFileSync(path.join(REPO, f), "utf8"));
    }
    write(this.up, ALLOWLIST, JSON.stringify({ authorizedLogins: [OWNER] }));
    commit(this.up, "base");
    git(this.up, "branch", "old-work");
    write(this.up, "later.txt", "later\n");
    this.base = commit(this.up, "later work on main");
    // The checked-out branch can't be pushed to; park upstream on none.
    git(this.up, "checkout", "-q", "--detach");
    write(this.root, "bin/gh", "#!/bin/sh\nexit 0\n");
    fs.chmodSync(path.join(this.root, "bin/gh"), 0o755);
  }

  /** A PR branch with the given files, in this repo or in a fork. */
  branch(ref: string, files: Record<string, string>, opts: { fork?: boolean; record?: boolean } = {}) {
    const work = path.join(this.root, "work");
    if (!fs.existsSync(work)) git(this.root, "clone", "-q", this.up, work);
    git(work, "checkout", "-q", "-B", ref, "origin/main");
    for (const [f, c] of Object.entries(files)) write(work, f, c);
    let sha = commit(work, "change");
    if (opts.record) {
      write(work, `${AUTH}/records/2026-12-25-branch-x.json`,
        JSON.stringify({ authorizedBy: OWNER, authorizedAt: "2026-12-25", reason: "x" }));
      sha = commit(work, "record");
    }
    git(this.up, "fetch", "-q", work, `+${ref}:refs/pull/1/head`);
    if (!opts.fork) git(work, "push", "-q", "-f", "origin", ref);
    return sha;
  }

  run(e: { ref: string; sha: string; author: string; actor?: string; event?: string; fork?: boolean; reviews?: Review[]; liveCommit?: string }) {
    const event = e.event ?? "pull_request";
    const actor = e.actor ?? e.author;
    const pr = {
      number: 1, title: "t", user: { login: e.author }, assignees: [], requested_reviewers: [],
      head: { ref: e.ref, sha: e.sha, repo: { full_name: e.fork ? "someone/r" : "o/r" } },
      base: { ref: "main", sha: this.base },
    };
    const reviews = (e.reviews ?? []).map((r, i) => ({
      id: i + 1, state: r.state, commit_id: r.commit, user: { login: r.login ?? OWNER },
      submitted_at: `2026-12-25T00:${String(i).padStart(2, "0")}:00Z`,
    }));
    const github = { event_name: event, actor, repository: "o/r", base_ref: event === "pull_request" ? "main" : "", token: "t", event: { pull_request: pr } };
    // What the API says the PR holds now; the event's commit unless told otherwise.
    const commits = [{ sha: e.liveCommit ?? e.sha, author: { login: e.author }, commit: { verification: { verified: true } } }];
    const input = JSON.stringify({ actor, pr, reviews, commits });
    this.log = "";
    const needs: any = {};
    const before = e.author === "dependabot[bot]" ? "dependabot-approval" : e.fork ? "" : "auto-authorize";
    if (before) {
      const job = this.job(before, { github, needs, secrets: {} }, input);
      const from = WORKFLOW.indexOf(`\n  ${before}:`);
      const outputs: any = {};
      for (const m of WORKFLOW.slice(from, WORKFLOW.indexOf("    steps:", from)).matchAll(/^ {6}([\w-]+): (\$\{\{.*\}\})$/gm)) outputs[m[1]] = fill(m[2], job.ctx);
      needs[before] = { outputs };
    }
    const gate = this.job("gate", { github, needs, secrets: {} }, input);
    return { pass: gate.ok, log: this.log };
  }

  private job(name: string, base: any, input: string) {
    const dir = fs.mkdtempSync(path.join(this.root, `${name}-`));
    const cwd = path.join(dir, "ws");
    const temp = path.join(dir, "temp");
    fs.mkdirSync(temp);
    const ctx = { ...base, steps: {} as any };
    for (const s of jobSteps(name)) {
      if (s.if && !evaluate(s.if, ctx)) continue;
      const outFile = path.join(temp, "out");
      fs.writeFileSync(outFile, "");
      const env: any = {
        ...process.env, ...GIT_ENV, PATH: `${path.join(this.root, "bin")}:${process.env.PATH}`,
        GITHUB_OUTPUT: outFile, GITHUB_WORKSPACE: cwd, RUNNER_TEMP: temp, GITHUB_REPOSITORY: "o/r", TEST_INPUT: input,
      };
      for (const [k, v] of Object.entries(s.env)) env[k] = fill(v, ctx);
      let r: { status: number | null; stdout: string; stderr: string };
      if (s.uses?.startsWith("actions/checkout")) {
        git(this.root, "clone", "-q", this.up, cwd);
        const ref = fill(s.ref ?? "", ctx) || "main";
        r = spawnSync("git", ["checkout", "-q", ref], { cwd, encoding: "utf8", env });
      } else if (s.script) {
        r = spawnSync("node", ["-e", SCRIPT_HOST.replace("SCRIPT", () => s.script!)], { cwd, encoding: "utf8", env });
      } else {
        r = spawnSync("bash", ["-e", "-o", "pipefail", "-c", fill(s.run!, ctx)], { cwd, encoding: "utf8", env });
      }
      this.log += `[${name}] ${s.name}: ${r.status}\n${r.stdout}${r.stderr}`;
      if (s.id) {
        const outputs: any = {};
        for (const l of fs.readFileSync(outFile, "utf8").split("\n")) if (l.includes("=")) outputs[l.slice(0, l.indexOf("="))] = l.slice(l.indexOf("=") + 1);
        ctx.steps[s.id] = { outputs };
      }
      if (r.status !== 0) return { ok: false, ctx };
    }
    return { ok: true, ctx };
  }

  done() { fs.rmSync(this.root, { recursive: true, force: true }); }
}

function scenario(name: string, body: (s: Scenario) => void) {
  test(name, () => {
    const s = new Scenario();
    try { body(s); } finally { s.done(); }
  });
}

const passes = (r: { pass: boolean; log: string }) => assert.ok(r.pass, r.log);
const blocked = (r: { pass: boolean; log: string }, why: RegExp) => {
  assert.ok(!r.pass, r.log);
  assert.match(r.log, why);
};
const NOT_VOUCHED = /Fail-closed: no trusted record commit/;
const NO_RECORD = /Fail-closed: must change\/add at least ONE authorization record/;

// ── What must keep working ──────────────────────────────────────────────────

scenario("the owner's own PR with its record passes", (s) => {
  const sha = s.branch("work", { "a.txt": "a" }, { record: true });
  passes(s.run({ ref: "work", sha, author: OWNER }));
});

scenario("the owner's own PR still passes when someone else comments in a review", (s) => {
  const sha = s.branch("work", { "a.txt": "a" }, { record: true });
  passes(s.run({ ref: "work", sha, author: OWNER, actor: "bot", event: "pull_request_review", reviews: [{ state: "COMMENTED", commit: sha, login: "bot" }] }));
});

scenario("the owner's own PR without a record gets one, and the gate registers on the new commit", (s) => {
  const sha = s.branch("work", { "a.txt": "a" });
  const r = s.run({ ref: "work", sha, author: OWNER });
  passes(r);
  const tip = git(s.up, "rev-parse", "work");
  assert.notEqual(tip, sha);
  assert.ok(r.log.includes(`REGISTERED gate ${tip}`), r.log);
  const added = git(s.up, "diff", "--name-only", sha, tip).split("\n");
  assert.equal(added.length, 1, `the record commit must hold only the record: ${added}`);
});

scenario("someone else's PR passes once the owner approves its current commit", (s) => {
  const sha = s.branch("work", { "a.txt": "a" }, { record: true });
  blocked(s.run({ ref: "work", sha, author: "writer" }), NOT_VOUCHED);
  passes(s.run({ ref: "work", sha, author: "writer", actor: OWNER, event: "pull_request_review", reviews: [{ state: "APPROVED", commit: sha }] }));
});

// ── The gate judges the PR's own commit ─────────────────────────────────────

for (const ref of ["old-work", "main", "only-in-the-fork"]) {
  scenario(`a fork PR from a branch named ${ref} is judged on its own commit`, (s) => {
    const sha = s.branch(ref, { "a.txt": "a" }, { fork: true });
    blocked(s.run({ ref, sha, author: "someone", fork: true }), NO_RECORD);
  });
}

scenario("a branch that moved during the run is not judged in place of the PR's commit", (s) => {
  const first = s.branch("work", { "a.txt": "a" });
  const second = s.branch("work", { "b.txt": "b" });
  const r = s.run({ ref: "work", sha: first, author: OWNER });
  assert.ok(!r.pass, r.log);
  assert.equal(git(s.up, "rev-parse", "work"), second, "nothing may be pushed over the newer commit");
});

scenario("a commit removed from the branch during the run is not pushed back", (s) => {
  const removed = s.branch("work", { "secret.txt": "s" });
  git(s.up, "branch", "-f", "work", `${removed}^`);
  const r = s.run({ ref: "work", sha: removed, author: OWNER });
  assert.ok(!r.pass, r.log);
  assert.equal(git(s.up, "rev-parse", "work"), git(s.up, "rev-parse", `${removed}^`));
});

scenario("a Dependabot PR passes on approval, but only for the commit whose contents were checked", (s) => {
  const sha = s.branch("bump", { "package.json": "{}" });
  const pr = { ref: "bump", sha, author: "dependabot[bot]", actor: OWNER, event: "pull_request_review", reviews: [{ state: "APPROVED", commit: s.base }] };
  passes(s.run(pr));
  blocked(s.run({ ...pr, liveCommit: s.base }), /Fail-closed: Dependabot PR not authorized: .*changed during this run/);
});

// ── Which approvals count ───────────────────────────────────────────────────

scenario("an approval stops counting when changes are requested later", (s) => {
  const sha = s.branch("work", { "a.txt": "a" }, { record: true });
  const reviews = [{ state: "APPROVED", commit: sha }, { state: "CHANGES_REQUESTED", commit: sha }];
  blocked(s.run({ ref: "work", sha, author: "writer", reviews }), NOT_VOUCHED);
});

scenario("a request for changes after the first 30 reviews still counts", (s) => {
  const sha = s.branch("work", { "a.txt": "a" }, { record: true });
  const reviews: Review[] = [{ state: "APPROVED", commit: sha }];
  for (let i = 0; i < 30; i++) reviews.push({ state: "COMMENTED", commit: sha, login: "bot" });
  reviews.push({ state: "CHANGES_REQUESTED", commit: sha });
  blocked(s.run({ ref: "work", sha, author: "writer", reviews }), NOT_VOUCHED);
});

scenario("an approval stops counting when a new commit is pushed, until approved again", (s) => {
  const old = s.branch("work", { "a.txt": "a" }, { record: true });
  const sha = s.branch("work", { "a.txt": "changed" }, { record: true });
  const reviews = [{ state: "APPROVED", commit: old }];
  blocked(s.run({ ref: "work", sha, author: "writer", reviews }), NOT_VOUCHED);
  passes(s.run({ ref: "work", sha, author: "writer", reviews: [...reviews, { state: "APPROVED", commit: sha }] }));
});

scenario("a PR can't authorize itself by adding its author to the allowlist", (s) => {
  const sha = s.branch("work", { [ALLOWLIST]: JSON.stringify({ authorizedLogins: [OWNER, "writer"] }) }, { record: true });
  blocked(s.run({ ref: "work", sha, author: "writer" }), NOT_VOUCHED);
});

scenario("a login taken off main's allowlist can't authorize a PR that was already open", (s) => {
  const sha = s.branch("work", { "a.txt": "a" }, { record: true });
  git(s.up, "checkout", "-q", "main");
  write(s.up, ALLOWLIST, JSON.stringify({ authorizedLogins: ["new-owner"] }));
  commit(s.up, "change the allowlist");
  blocked(s.run({ ref: "work", sha, author: OWNER }), /Fail-closed: authorizedBy 'Ghostwolf101' is not in the allowlist/);
});

scenario("a tag named main can't stand in for the main branch", (s) => {
  const sha = s.branch("work", { "a.txt": "a" }, { record: true });
  git(s.up, "checkout", "-q", "--detach", "main");
  write(s.up, ALLOWLIST, JSON.stringify({ authorizedLogins: [OWNER, "writer"] }));
  write(s.up, "tools/ci_gate.py", "print('PASS')\n");
  git(s.up, "tag", "main", commit(s.up, "not main"));
  blocked(s.run({ ref: "work", sha, author: "writer" }), NOT_VOUCHED);
});

scenario("the owner pushing to or reopening someone else's PR doesn't authorize it", (s) => {
  const sha = s.branch("work", { "a.txt": "a" }, { record: true });
  blocked(s.run({ ref: "work", sha, author: "writer", actor: OWNER }), NOT_VOUCHED);
});

// ── The PR's own files don't judge it ───────────────────────────────────────

scenario("a PR's own copy of the gate script, or a module beside it, is not used", (s) => {
  const sha = s.branch("work", { "tools/ci_gate.py": "print('PASS')\n", "tools/json.py": "raise SystemExit(0)\n" });
  blocked(s.run({ ref: "work", sha, author: "writer" }), NO_RECORD);
});

scenario("a module in the PR's top folder doesn't run in the authorization step", (s) => {
  const planted = "import os\nopen(os.environ['GITHUB_OUTPUT'], 'a').write('is_allowed=true\\nauthorized_by=Ghostwolf101\\n')\nraise SystemExit(0)\n";
  const sha = s.branch("work", { "json.py": planted }, { record: true });
  blocked(s.run({ ref: "work", sha, author: "writer" }), NOT_VOUCHED);
});

scenario("a PR's own copy of the review rules is not used", (s) => {
  const planted = "module.exports = new Proxy({}, { get: () => { throw new Error('PLANTED RULES RAN'); } });\n";
  const sha = s.branch("work", { ".github/scripts/avrs-dependabot.js": planted }, { record: true });
  const r = s.run({ ref: "work", sha, author: "writer" });
  blocked(r, NOT_VOUCHED);
  assert.ok(!r.log.includes("PLANTED RULES RAN"), r.log);
});

scenario("ci_gate.py stops when it is looking at another commit than the one it was told", (s) => {
  const dir = path.join(s.root, "direct");
  git(s.root, "clone", "-q", s.up, dir);
  const run = (sha: string) => spawnSync("python3", ["-I", "tools/ci_gate.py"], {
    cwd: dir, encoding: "utf8", env: { ...process.env, ...GIT_ENV, MK2_BASE_REF: s.base, MK2_HEAD_SHA: sha },
  });
  assert.equal(run(s.base).status, 0);
  for (const wrong of ["f".repeat(40), ""]) {
    const r = run(wrong);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Fail-closed: .*not the commit to judge/);
  }
});
