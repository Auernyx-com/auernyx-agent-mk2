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
const CODEOWNERS = ".github/CODEOWNERS";
const OWNER = "Ghostwolf101";
const BOT = "github-actions[bot]";
const NONE = "0".repeat(40); // GitHub's "no commit" in the push log

type Step = { name: string; id?: string; if?: string; uses?: string; run?: string; ref?: string; script?: string; env: Record<string, string> };
type Review = { state: string; commit: string; login?: string };
type Push = { by: string | null; sha: string; type?: string; before?: string };

/** A record as the gate writes it. */
const gateRecord = (n: number, by = "Ghostwolf101", day = "2026-12-25") => ({
  governance_record: `${day}-pr-${n}`, authorization_logic: `${by} authorized via allowlist for PR #${n}: t`,
  signature: `${by}-${day}-pr${n}`, authorizedBy: by, authorizedAt: day, reason: `PR #${n}: t`, pullRequest: n,
});

// main's rules as GitHub reports them, with the owner-approval lock on.
const LOCKED = [{ type: "pull_request", parameters: { required_approving_review_count: 1, require_code_owner_review: true, dismiss_stale_reviews_on_push: true } }];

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
    // Both in one step: two steps ran together, and one is lost.
    assert.ok(!(step.run && step.uses), `step "${step.name}" has both run: and uses:`);
  }
  return steps;
}

/** Does this event start the workflow? Reads the `on:` block. */
function starts(event: string, action: string, base: string): boolean {
  const on = WORKFLOW.slice(WORKFLOW.indexOf("\non:\n"), WORKFLOW.indexOf("\nconcurrency:"));
  const block = new RegExp(`\\n  ${event}:\\n((?: {4}.*\\n)+)`).exec(on)?.[1];
  if (!block) return false;
  const list = (key: string) => new RegExp(`${key}: \\[(.*?)\\]`).exec(block)?.[1].split(",").map((x) => x.trim());
  return (list("types") ?? []).includes(action) && (list("branches")?.includes(base) ?? true);
}

/** The job's own `if:`, or "" when it has none. */
function jobIf(job: string): string {
  const from = WORKFLOW.indexOf(`\n  ${job}:\n`);
  const head = WORKFLOW.slice(from, WORKFLOW.indexOf("    steps:", from));
  return /\n {4}if: (?:\|\n((?: {6}.*\n)+)|(.*)\n)/.exec(head)?.slice(1).find(Boolean)?.trim() ?? "";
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
const context = { repo: { owner: "o", repo: "r" }, issue: { number: 1 }, actor: input.actor, payload: { action: input.action, pull_request: input.pr, sender: { login: input.actor }, changes: input.changes } };
const github = {
  // Answers only for the event types the query asks for.
  graphql: async (q) => {
    const last = (wanted) => ({ nodes: input.history.filter(([type]) => wanted.includes(type) && q.includes(type)).slice(-1).map(([, login, at]) => ({ actor: login && { login }, createdAt: at })) });
    return { repository: { pullRequest: { target: last(["BASE_REF_CHANGED_EVENT", "AUTOMATIC_BASE_CHANGE_SUCCEEDED_EVENT"]), offered: last(["REOPENED_EVENT", "READY_FOR_REVIEW_EVENT"]) } } };
  },
  paginate: async (fn, args) => (await fn({ ...args, everything: true })).data,
  rest: {
    pulls: { listReviews: async (a) => ({ data: a.everything ? input.reviews : input.reviews.slice(0, 30) }),
      get: async () => ({ data: input.pr }), listCommits: async () => ({ data: input.commits }),
      listFiles: async () => ({ data: [{ filename: "package.json" }] }) },
    repos: { listActivities: async () => ({ data: input.activity }), getBranchRules: async () => ({ data: input.rules }) },
    issues: { createComment: async () => {} },
    checks: { create: async (c) => console.log("REGISTERED " + c.name + " " + c.head_sha) },
  },
};
const setTimeout = (f) => globalThis.setTimeout(f, 0); // no real waiting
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
    write(this.up, CODEOWNERS, "# owner\n* @ghostwolf101\n/.github/ @ghostwolf101\n");
    // GitHub serves any commit by its id, also one no branch holds anymore.
    git(this.up, "config", "uploadpack.allowAnySHA1InWant", "true");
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

  /** Run git on the PR's branch, publish the result, and return its new head. */
  then(ref: string, ...args: string[]) {
    const work = path.join(this.root, "work");
    git(work, "fetch", "-q", "origin");
    git(work, "reset", "-q", "--hard", `origin/${ref}`);
    git(work, ...args);
    git(work, "push", "-q", "-f", "origin", ref);
    return git(work, "rev-parse", "HEAD");
  }

  mainMoves() {
    git(this.up, "checkout", "-q", "main");
    write(this.up, "newer.txt", "newer\n");
    this.base = commit(this.up, "main moves");
    git(this.up, "checkout", "-q", "--detach");
  }

  run(e: { ref: string; sha: string; author: string; actor?: string; event?: string; fork?: boolean; reviews?: Review[]; liveCommit?: string; pushes?: Push[]; action?: string; base?: string; rules?: any[]; history?: [string, string | null, string?][]; changes?: any; closed?: boolean }) {
    const event = e.event ?? "pull_request";
    const base = e.base ?? "main";
    const action = e.action ?? (event === "pull_request" ? "synchronize" : "submitted");
    this.log = "";
    if (!starts(event, action, base)) return { pass: false, started: false, log: "" };
    const actor = e.actor ?? e.author;
    const pr = {
      number: 1, title: "t", state: e.closed ? "closed" : "open", updated_at: "2026-12-25T01:00:00Z", user: { login: e.author }, assignees: [], requested_reviewers: [],
      head: { ref: e.ref, sha: e.sha, repo: { full_name: e.fork ? "someone/r" : "o/r" } },
      base: { ref: base, sha: this.base },
    };
    const reviews = (e.reviews ?? []).map((r, i) => ({
      id: i + 1, state: r.state, commit_id: r.commit, user: { login: r.login ?? OWNER },
      submitted_at: `2026-12-25T00:${String(i).padStart(2, "0")}:00Z`,
    }));
    const github = { event_name: event, actor, repository: "o/r", base_ref: event === "pull_request" ? base : "", token: "t", event: { pull_request: pr } };
    // What the API says the PR holds now; the event's commit unless told otherwise.
    const commits = [{ sha: e.liveCommit ?? e.sha, author: { login: e.author }, commit: { verification: { verified: true } } }];
    const activity = (e.pushes ?? [{ by: e.author, sha: e.sha }])
      .map((p, i, all) => ({
        activity_type: p.type ?? (i ? "push" : "branch_creation"), ref: `refs/heads/${e.ref}`,
        before: p.before ?? (i ? all[i - 1].sha : NONE), after: p.sha, actor: p.by && { login: p.by },
      })).reverse();
    const input = JSON.stringify({ actor, pr, reviews, commits, activity, rules: e.rules ?? LOCKED, history: e.history ?? [], changes: e.changes, action });
    const needs: any = {};
    for (const before of ["auto-authorize", "dependabot-approval"]) {
      if (!evaluate(jobIf(before), { github })) continue;
      const job = this.job(before, { github, needs, secrets: {} }, input);
      const from = WORKFLOW.indexOf(`\n  ${before}:`);
      const outputs: any = {};
      for (const m of WORKFLOW.slice(from, WORKFLOW.indexOf("    steps:", from)).matchAll(/^ {6}([\w-]+): (\$\{\{.*\}\})$/gm)) outputs[m[1]] = fill(m[2], job.ctx);
      needs[before] = { outputs };
    }
    // GitHub reports a job skipped by its own `if:` as a success.
    if (!evaluate(jobIf("gate"), { github })) return { pass: true, started: true, log: `${this.log}[gate] SKIPPED, counts as passed\n` };
    const gate = this.job("gate", { github, needs, secrets: {} }, input);
    return { pass: gate.ok, started: true, log: this.log };
  }

  private job(name: string, base: any, input: string) {
    const dir = fs.mkdtempSync(path.join(this.root, `${name}-`));
    const cwd = path.join(dir, "ws");
    const temp = path.join(dir, "temp");
    fs.mkdirSync(temp);
    fs.mkdirSync(cwd);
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
        git(this.root, "clone", "-q", "--no-local", this.up, cwd);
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
  blocked(s.run({ ref: "work", sha, author: "writer", actor: OWNER, pushes: [{ by: OWNER, sha }] }), NOT_VOUCHED);
  blocked(s.run({ ref: "work", sha, author: "writer", actor: OWNER, action: "reopened" }), NOT_VOUCHED);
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

// ── Who pushed the commit ───────────────────────────────────────────────────

for (const [what, event, action] of [["a comment review", "pull_request_review", "submitted"], ["a reopen by the owner", "pull_request", "reopened"]]) {
  scenario(`${what} doesn't authorize a commit someone else pushed to the owner's PR`, (s) => {
    const first = s.branch("work", { "a.txt": "a" }, { record: true });
    const sha = s.branch("work", { "a.txt": "theirs" }, { record: true });
    const pr = { ref: "work", sha, author: OWNER, pushes: [{ by: OWNER, sha: first }, { by: "writer", sha }] };
    blocked(s.run({ ...pr, actor: "writer" }), NOT_VOUCHED);
    const reviews = event === "pull_request_review" ? [{ state: "COMMENTED", commit: sha }] : [];
    blocked(s.run({ ...pr, actor: OWNER, event, action, reviews }), NOT_VOUCHED);
  });
}

scenario("a commit GitHub shows no push for needs an approval", (s) => {
  const sha = s.branch("work", { "a.txt": "a" }, { record: true });
  const pr = { ref: "work", sha, author: OWNER, pushes: [] };
  blocked(s.run(pr), NOT_VOUCHED);
});

const EMPTY = ["commit", "-q", "--allow-empty", "-m", "checked"];
const MERGE_MAIN = ["merge", "-q", "--no-edit", "--no-ff", "origin/main"];
const REBASE = ["rebase", "-q", "origin/main"];

for (const by of ["writer", BOT, null]) {
  scenario(`once ${by ?? "an unknown login"} has pushed to the owner's branch, nothing makes it the owner's again`, (s) => {
    const first = s.branch("work", { "a.txt": "a" }, { record: true });
    const middle = s.then("work", ...EMPTY);
    const theirs = s.then("work", ...EMPTY);
    s.mainMoves();
    const pushes = [{ by: OWNER, sha: first }, { by, sha: theirs }];
    const gone = { by: OWNER, sha: NONE, type: "branch_deletion" };
    const tries: [string, Push[]][] = [
      [theirs, [gone, { by: OWNER, sha: theirs, type: "branch_creation" }]],
      [middle, [{ by: OWNER, sha: first, type: "force_push" }, { by: OWNER, sha: middle }]],
      [first, [{ by: OWNER, sha: first, type: "force_push" }]],
    ];
    for (const [args, type] of [[EMPTY, "push"], [MERGE_MAIN, "push"], [REBASE, "force_push"]] as [string[], string][]) {
      const sha = s.then("work", ...args);
      tries.push([sha, [{ by: OWNER, sha, type }]], [sha, [gone, { by: OWNER, sha, type: "branch_creation" }]]);
      s.then("work", "reset", "-q", "--hard", theirs);
    }
    for (const [sha, more] of tries) blocked(s.run({ ref: "work", sha, author: OWNER, pushes: [...pushes, ...more] }), NOT_VOUCHED);
  });
}

scenario("a new branch the owner starts from someone's work is the owner's", (s) => {
  const theirs = s.branch("mine", { "a.txt": "theirs" }, { record: true });
  passes(s.run({ ref: "mine", sha: theirs, author: OWNER, pushes: [{ by: OWNER, sha: theirs }] }));
});

scenario("the owner may update, rewrite, delete and restore a branch nobody else pushed to", (s) => {
  const first = s.branch("work", { "a.txt": "a" }, { record: true });
  s.mainMoves();
  const merged = s.then("work", ...MERGE_MAIN);
  s.then("work", "reset", "-q", "--hard", first);
  const rebased = s.then("work", ...REBASE);
  const pushes = [
    { by: OWNER, sha: first }, { by: OWNER, sha: merged }, { by: OWNER, sha: rebased, type: "force_push" },
    { by: "writer", sha: NONE, type: "branch_deletion" }, { by: OWNER, sha: rebased, type: "branch_creation" },
  ];
  passes(s.run({ ref: "work", sha: merged, author: OWNER, pushes: pushes.slice(0, 2) }));
  passes(s.run({ ref: "work", sha: rebased, author: OWNER, actor: "writer", action: "edited", pushes }));
});

scenario("a push log with a gap in it doesn't make the PR the owner's", (s) => {
  const first = s.branch("work", { "a.txt": "a" }, { record: true });
  const theirs = s.then("work", ...EMPTY);
  s.mainMoves();
  const sha = s.then("work", ...MERGE_MAIN);
  for (const pushes of [
    [{ by: OWNER, sha: first }, { by: OWNER, sha, before: theirs }],
    [{ by: OWNER, sha, type: "push", before: theirs }],
    [{ by: OWNER, sha: NONE, type: "branch_deletion", before: theirs }, { by: OWNER, sha, type: "branch_creation" }],
    [{ by: OWNER, sha: first }],
  ]) blocked(s.run({ ref: "work", sha, author: OWNER, pushes }), NOT_VOUCHED);
});

scenario("the gate's own record commit leaves the PR the owner's, any other bot push doesn't", (s) => {
  const first = s.branch("work", { "a.txt": "a" });
  passes(s.run({ ref: "work", sha: first, author: OWNER }));
  const record = git(s.up, "rev-parse", "work");
  s.mainMoves();
  const sha = s.then("work", ...MERGE_MAIN);
  passes(s.run({ ref: "work", sha, author: OWNER, pushes: [{ by: OWNER, sha: first }, { by: BOT, sha: record }, { by: OWNER, sha }] }));
  blocked(s.run({ ref: "work", sha, author: OWNER, pushes: [{ by: OWNER, sha: s.base }, { by: BOT, sha: record }, { by: OWNER, sha }] }), NOT_VOUCHED);
});

scenario("the record names the PR's author, not whoever started the run", (s) => {
  const sha = s.branch("work", { "a.txt": "a" });
  passes(s.run({ ref: "work", sha, author: OWNER, actor: "writer", action: "edited" }));
  const file = git(s.up, "diff", "--name-only", sha, "work");
  assert.ok(!git(s.up, "show", `work:${file}`).includes("writer"));
});

scenario("the owner may rebase the gate's record commit away", (s) => {
  const first = s.branch("work", { "a.txt": "a" });
  passes(s.run({ ref: "work", sha: first, author: OWNER }));
  const record = git(s.up, "rev-parse", "work");
  s.mainMoves();
  const sha = s.then("work", ...REBASE);
  passes(s.run({ ref: "work", sha, author: OWNER, pushes: [{ by: OWNER, sha: first }, { by: BOT, sha: record }, { by: OWNER, sha, type: "force_push" }] }));
});

for (const [what, name, body] of [
  ["another name", "2026-12-25-x.json", gateRecord(1)],
  ["another PR's number", "2026-12-25-pr-1.json", gateRecord(2)],
  ["an approver not on the allowlist", "2026-12-25-pr-1.json", gateRecord(1, "writer")],
  ["made-up text", "2026-12-25-pr-1.json", { ...gateRecord(1), authorization_logic: "the owner said yes" }],
  ["another date", "2026-12-25-pr-1.json", { ...gateRecord(1), authorizedAt: "2026-12-24" }],
  ["an extra field", "2026-12-25-pr-1.json", { ...gateRecord(1), note: "x" }],
] as [string, string, any][]) {
  scenario(`a bot-pushed record with ${what} isn't taken for the gate's own`, (s) => {
    const first = s.branch("work", { "a.txt": "a" });
    write(path.join(s.root, "work"), `${AUTH}/records/${name}`, JSON.stringify(body));
    const sha = commit(path.join(s.root, "work"), "record");
    git(path.join(s.root, "work"), "push", "-q", "origin", "work");
    blocked(s.run({ ref: "work", sha, author: OWNER, pushes: [{ by: OWNER, sha: first }, { by: BOT, sha }] }), /own branch of: \[\]/);
  });
}

scenario("the gate's record for an earlier PR from the same branch is still the gate's own", (s) => {
  const first = s.branch("work", { "a.txt": "a" });
  const work = path.join(s.root, "work");
  write(work, `${AUTH}/records/2026-12-24-pr-7.json`, JSON.stringify(gateRecord(7, OWNER, "2026-12-24")));
  const sha = commit(work, "record");
  git(work, "push", "-q", "origin", "work");
  passes(s.run({ ref: "work", sha, author: OWNER, pushes: [{ by: OWNER, sha: first }, { by: BOT, sha }] }));
});

scenario("a branch rolled back to the owner's older commit waits for the log to show who did it", (s) => {
  const old = s.branch("work", { "a.txt": "a" }, { record: true });
  const newer = s.then("work", ...EMPTY);
  const pushes = [{ by: OWNER, sha: old }, { by: OWNER, sha: newer }];
  blocked(s.run({ ref: "work", sha: old, author: OWNER, actor: "writer", pushes }), NOT_VOUCHED);
  blocked(s.run({ ref: "work", sha: old, author: OWNER, actor: "writer", pushes: [...pushes, { by: "writer", sha: old, type: "force_push" }] }), NOT_VOUCHED);
  passes(s.run({ ref: "work", sha: old, author: OWNER, pushes: [...pushes, { by: OWNER, sha: old, type: "force_push" }] }));
});

scenario("someone else aiming the owner's PR at main doesn't authorize it, then or later", (s) => {
  const sha = s.branch("work", { "a.txt": "a" }, { record: true });
  const pr = { ref: "work", sha, author: OWNER };
  const changes = { base: { ref: { from: "side" } } };
  blocked(s.run({ ...pr, actor: "writer", action: "edited", changes }), NOT_VOUCHED);
  // GitHub re-aims a PR by itself when its target branch is merged and deleted.
  for (const type of ["BASE_REF_CHANGED_EVENT", "AUTOMATIC_BASE_CHANGE_SUCCEEDED_EVENT"]) {
    for (const by of ["writer", null]) blocked(s.run({ ...pr, history: [["BASE_REF_CHANGED_EVENT", OWNER], [type, by]] }), NOT_VOUCHED);
    passes(s.run({ ...pr, action: "edited", changes, history: [["BASE_REF_CHANGED_EVENT", "writer"], [type, OWNER]] }));
  }
});

scenario("an approval given before the PR was aimed at main doesn't count for main", (s) => {
  const sha = s.branch("work", { "a.txt": "a" }, { record: true });
  const pr = { ref: "work", sha, author: "writer", reviews: [{ state: "APPROVED", commit: sha }] }; // submitted 00:00
  blocked(s.run({ ...pr, action: "edited", changes: { base: { ref: { from: "side" } } } }), NOT_VOUCHED);
  for (const type of ["BASE_REF_CHANGED_EVENT", "AUTOMATIC_BASE_CHANGE_SUCCEEDED_EVENT"]) {
    blocked(s.run({ ...pr, history: [[type, OWNER, "2026-12-25T00:00:30Z"]] }), NOT_VOUCHED);
    passes(s.run({ ...pr, history: [[type, "writer", "2026-12-24T00:00:00Z"]] }));
  }
});

for (const [action, event] of [["reopened", "REOPENED_EVENT"], ["ready_for_review", "READY_FOR_REVIEW_EVENT"]] as [string, string][]) scenario(`${action} by someone else doesn't authorize the owner's PR, then or later`, (s) => {
  const sha = s.branch("work", { "a.txt": "a" }, { record: true });
  const pr = { ref: "work", sha, author: OWNER };
  blocked(s.run({ ...pr, actor: "writer", action }), NOT_VOUCHED);
  blocked(s.run({ ...pr, history: [[event, OWNER], [event, "writer"]] }), NOT_VOUCHED);
  passes(s.run({ ...pr, action, history: [[event, "writer"], [event, OWNER]] }));
});

scenario("editing a closed PR pushes nothing to its branch", (s) => {
  const sha = s.branch("work", { "a.txt": "a" });
  blocked(s.run({ ref: "work", sha, author: OWNER, action: "edited", closed: true }), NO_RECORD);
  assert.equal(git(s.up, "rev-parse", "work"), sha);
  // Its commit may also be another PR's, so the verdict must be the real one.
  const own = s.branch("work", { "a.txt": "a" }, { record: true });
  passes(s.run({ ref: "work", sha: own, author: OWNER, action: "edited", closed: true }));
});

// ── Taking over someone's work with tools/open-pr.sh ────────────────────────

const DEP = `${AUTH}/records/2026-12-24-dependabot-pr-9.json`;
for (const [what, record, kept] of [
  ["someone else's record", { authorizedBy: OWNER, branch: "theirs", reason: "made up" }, false],
  ["the gate's record for another PR", gateRecord(12), false],
  ["this branch's own record", { authorizedBy: OWNER, branch: "mine", reason: "mine" }, true],
] as [string, any, boolean][]) {
  scenario(`open-pr.sh ${kept ? "keeps" : "replaces"} ${what}`, (s) => {
    s.branch("mine", { "a.txt": "a", [`${AUTH}/records/2026-12-24-x.json`]: JSON.stringify(record), [DEP]: "{}",
      "tools/backfill-dependabot-records.js": `const fs = require("fs"); if (!fs.existsSync("${DEP}")) { fs.mkdirSync("${AUTH}/records", { recursive: true }); fs.writeFileSync("${DEP}", "{}"); console.log("wrote ${DEP}"); }` });
    const work = path.join(s.root, "work");
    write(s.root, "bin/gh", `#!/bin/sh\n[ "$1" = api ] && echo ${OWNER}\nexit 0\n`);
    const r = spawnSync("bash", [path.join(REPO, "tools", "open-pr.sh"), "title"], { cwd: work, encoding: "utf8", env: { ...process.env, ...GIT_ENV, PATH: `${path.join(s.root, "bin")}:${process.env.PATH}` } });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const all = git(work, "diff", "--name-only", "origin/main...HEAD", "--", `${AUTH}/records`).split("\n");
    assert.ok(all.includes(DEP), "the Dependabot record must stay");
    assert.equal(new Set(all.map((f) => git(work, "log", "-1", "--format=%H", "--", f))).size, 1, "the gate vouches for one commit only");
    const added = all.filter((f) => f !== DEP);
    assert.equal(added.length, 1, `${added}`);
    assert.equal(added[0].endsWith("/2026-12-24-x.json"), kept);
    assert.equal(JSON.parse(git(work, "show", `origin/mine:${added[0]}`)).branch, "mine");
  });
}

// ── A PR that isn't aimed at main ───────────────────────────────────────────

scenario("a review on a PR to a side branch doesn't leave a passing gate behind", (s) => {
  const sha = s.branch("work", { "a.txt": "a" });
  const r = s.run({ ref: "work", sha, author: "writer", event: "pull_request_review", base: "side", reviews: [{ state: "COMMENTED", commit: sha, login: "writer" }] });
  blocked(r, /Fail-closed: this PR is aimed at side/);
});

scenario("aiming a PR at main runs the gate", (s) => {
  const sha = s.branch("work", { "a.txt": "a" });
  const r = s.run({ ref: "work", sha, author: "writer", action: "edited" });
  assert.ok(r.started, "the gate must run when a PR's target changes");
  blocked(r, NO_RECORD);
});

// ── The lock the PR's own files can't reach ─────────────────────────────────

for (const [what, rules] of [
  ["no approval rule", []],
  ["an approval rule without the owner", [{ type: "pull_request", parameters: { ...LOCKED[0].parameters, require_code_owner_review: false } }]],
  ["approvals that outlive a push", [{ type: "pull_request", parameters: { ...LOCKED[0].parameters, dismiss_stale_reviews_on_push: false } }]],
] as [string, any[]][]) {
  scenario(`the gate stops when main has ${what}`, (s) => {
    const sha = s.branch("work", { "a.txt": "a" }, { record: true });
    blocked(s.run({ ref: "work", sha, author: OWNER, rules }), /Fail-closed: .*owner approval/);
  });
}

for (const [what, owners] of [["no owner for everything", "/.github/ @ghostwolf101\n"], ["another owner for some files", "* @ghostwolf101\n/docs/ @writer\n"], ["files without an owner", "* @ghostwolf101\n/docs/\n"], ["no CODEOWNERS file", null]] as [string, string | null][]) {
  scenario(`a PR that would leave main with ${what} is stopped, and one that repairs it is not`, (s) => {
    s.branch("work", { "a.txt": "a", ...(owners === null ? {} : { [CODEOWNERS]: owners }) }, { record: true });
    const sha = owners === null ? s.then("work", "-c", "alias.gone=!git rm -q .github/CODEOWNERS && git commit -q -m gone", "gone") : git(s.up, "rev-parse", "work");
    blocked(s.run({ ref: "work", sha, author: OWNER }), /Fail-closed: .*CODEOWNERS/);
    git(s.up, "checkout", "-q", "main");
    if (owners === null) fs.rmSync(path.join(s.up, CODEOWNERS));
    else write(s.up, CODEOWNERS, owners);
    s.base = commit(s.up, "main is broken");
    git(s.up, "checkout", "-q", "--detach");
    git(path.join(s.root, "work"), "fetch", "-q", "origin");
    const repair = s.branch("repair", { [CODEOWNERS]: "* @ghostwolf101\n" }, { record: true });
    passes(s.run({ ref: "repair", sha: repair, author: OWNER }));
  });
}

scenario("changing the allowlist without the matching CODEOWNERS is stopped", (s) => {
  const sha = s.branch("work", { [ALLOWLIST]: JSON.stringify({ authorizedLogins: ["new-owner"] }) }, { record: true });
  blocked(s.run({ ref: "work", sha, author: OWNER }), /Fail-closed: .*CODEOWNERS/);
});
