import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "fs";
import * as path from "path";
import { httpRequest, makeGitRepoRoot, makeServerRepoRoot, startTestDaemon } from "./helpers/testDaemon";
import { tryRunViaDaemon } from "../core/daemonClient";
import { checkRequestSource } from "../core/requestSource";
import { execFileSync } from "child_process";

process.setMaxListeners(200);

// The daemon used to accept commands from anyone who could reach the port when
// no secret was set (the shipped config), and never looked at who was asking.

const secretFile = (repoRoot: string) => path.join(repoRoot, ".auernyx", "daemon.secret");
const readSecret = (repoRoot: string) => fs.readFileSync(secretFile(repoRoot), "utf8").trim();

const pingBody = JSON.stringify({ intent: "ping" });
const ping = (port: number, headers: Record<string, string>) =>
  httpRequest(port, "POST", "/run", { headers: { "content-type": "application/json", ...headers }, body: pingBody, noSecret: true });

async function withPort<T>(port: number, fn: () => Promise<T>): Promise<T> {
  const saved = { h: process.env.AUERNYX_HOST, p: process.env.AUERNYX_PORT, s: process.env.AUERNYX_SECRET };
  process.env.AUERNYX_HOST = "127.0.0.1";
  process.env.AUERNYX_PORT = String(port);
  delete process.env.AUERNYX_SECRET;
  try {
    return await fn();
  } finally {
    for (const [k, v] of [["AUERNYX_HOST", saved.h], ["AUERNYX_PORT", saved.p], ["AUERNYX_SECRET", saved.s]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test("a request from another website can't run a write on the shipped setup (no secret set)", async () => {
  const repoRoot = makeGitRepoRoot(["baselinePre", "memoryCheck"]);
  const daemon = await startTestDaemon(repoRoot, { writeEnabled: true });
  try {
    const approval = {
      approvedBy: "human", at: new Date().toISOString(), reason: "x",
      identity: "Test Approver", apply: true, confirm: "APPLY", acknowledgedRollbackPointIds: ["rb-1"],
    };
    const r = await httpRequest(daemon.port, "POST", "/run", {
      noSecret: true,
      headers: { origin: "https://evil.example", "content-type": "text/plain" },
      body: JSON.stringify({ intent: "baseline pre", approval, stepApprovals: [{ ...approval, stepId: "step-1" }] }),
    });
    assert.equal(r.status, 403, r.bodyText);
    const receipts = path.join(repoRoot, ".auernyx", "receipts");
    assert.deepEqual(fs.existsSync(receipts) ? fs.readdirSync(receipts) : [], []);
  } finally {
    daemon.close();
  }
});

test("with no secret set, commands and private pages need the saved one", async () => {
  const repoRoot = makeServerRepoRoot();
  const daemon = await startTestDaemon(repoRoot);
  try {
    assert.equal((await ping(daemon.port, {})).status, 401);
    for (const p of ["/ledger", "/config", "/receipts", "/health/detail"]) {
      assert.equal((await httpRequest(daemon.port, "GET", p, { noSecret: true })).status, 401, p);
    }
    assert.equal((await ping(daemon.port, { "x-auernyx-secret": readSecret(repoRoot) })).status, 200);
  } finally {
    daemon.close();
  }
});

test("the saved secret is private to the user and stays the same across restarts", async () => {
  const repoRoot = makeServerRepoRoot();
  const first = await startTestDaemon(repoRoot);
  first.close();
  const secret = readSecret(repoRoot);
  assert.ok(secret.length >= 43);
  if (process.platform !== "win32") assert.equal(fs.statSync(secretFile(repoRoot)).mode & 0o777, 0o600);
  // This process still holds the single-instance lock; a second daemon in the
  // same process needs it gone, as it would be after a real exit.
  const { daemonLockPathForRepo } = await import("../core/server");
  fs.rmSync(daemonLockPathForRepo(repoRoot), { force: true });
  const second = await startTestDaemon(repoRoot);
  try {
    assert.equal(readSecret(repoRoot), secret);
    assert.equal((await ping(second.port, { "x-auernyx-secret": secret })).status, 200);
  } finally {
    second.close();
  }
});

test("a secret you set yourself is used, and no file is made", async () => {
  const repoRoot = makeServerRepoRoot();
  const daemon = await startTestDaemon(repoRoot, { secret: "my-own" });
  try {
    assert.equal((await ping(daemon.port, { "x-auernyx-secret": "my-own" })).status, 200);
    assert.equal(fs.existsSync(secretFile(repoRoot)), false);
  } finally {
    daemon.close();
  }
});

test("the daemon won't start when the secret can't be saved, is damaged, or is open to other users", async () => {
  const blocked = makeServerRepoRoot();
  fs.mkdirSync(secretFile(blocked), { recursive: true });
  await assert.rejects(startTestDaemon(blocked), /daemon\.secret/);

  const damaged = makeServerRepoRoot();
  fs.mkdirSync(path.join(damaged, ".auernyx"));
  fs.writeFileSync(secretFile(damaged), "", { mode: 0o600 });
  await assert.rejects(startTestDaemon(damaged), /daemon\.secret/);

  if (process.platform !== "win32") {
    const open = makeServerRepoRoot();
    fs.mkdirSync(path.join(open, ".auernyx"));
    fs.writeFileSync(secretFile(open), "a".repeat(43) + "\n");
    fs.chmodSync(secretFile(open), 0o644);
    await assert.rejects(startTestDaemon(open), /daemon\.secret/);
  }
});

test("each source check refuses on its own, even with the right secret", async () => {
  const repoRoot = makeServerRepoRoot();
  const daemon = await startTestDaemon(repoRoot, { secret: "s" });
  const auth = { "x-auernyx-secret": "s" };
  const own = `127.0.0.1:${daemon.port}`;
  try {
    assert.equal((await ping(daemon.port, { ...auth, origin: "https://evil.example" })).status, 403);
    assert.equal((await ping(daemon.port, { ...auth, origin: "null" })).status, 403);
    assert.equal((await ping(daemon.port, { ...auth, origin: "http://127.0.0.1:1" })).status, 403, "another local port");
    assert.equal((await ping(daemon.port, { ...auth, host: "evil.example" })).status, 403);
    assert.equal((await ping(daemon.port, { ...auth, host: "evil.example", origin: "http://evil.example" })).status, 403);
    assert.equal((await ping(daemon.port, { ...auth, "content-type": "text/plain" })).status, 415);
    assert.equal((await httpRequest(daemon.port, "GET", "/health", { headers: { host: "evil.example" } })).status, 403);

    assert.equal((await ping(daemon.port, auth)).status, 200, "CLI: no Origin");
    assert.equal((await ping(daemon.port, { ...auth, origin: `http://${own}` })).status, 200, "own /ui page");
    assert.equal((await ping(daemon.port, { ...auth, host: `localhost:${daemon.port}`, origin: `http://localhost:${daemon.port}` })).status, 200);
    assert.equal((await ping(daemon.port, { ...auth, "content-type": "application/json; charset=utf-8" })).status, 200);
  } finally {
    daemon.close();
  }
});

test("refused requests reach the ledger, but a flood does not fill it", async () => {
  const repoRoot = makeServerRepoRoot();
  const daemon = await startTestDaemon(repoRoot, { secret: "s", writeEnabled: true });
  try {
    for (let i = 0; i < 20; i++) await ping(daemon.port, { origin: "https://evil.example" });
    const lines = fs.readFileSync(path.join(repoRoot, "logs", "ledger.ndjson"), "utf8").split("\n")
      .filter((l) => l.includes("daemon.request_refused"));
    assert.equal(lines.length, 1);
    assert.match(lines[0], /evil\.example/);
  } finally {
    daemon.close();
  }
});

test("the CLI and VS Code client finds the saved secret by itself", async () => {
  const repoRoot = makeServerRepoRoot();
  const daemon = await startTestDaemon(repoRoot);
  try {
    const r = await withPort(daemon.port, () => tryRunViaDaemon({ repoRoot }, "ping"));
    assert.equal(r?.ok, true, JSON.stringify(r));
    assert.ok(readSecret(repoRoot));
  } finally {
    daemon.close();
  }
});

test("a client with the wrong secret is refused with a reason, never run locally", async () => {
  const daemon = await startTestDaemon(makeServerRepoRoot());
  const other = makeServerRepoRoot();
  try {
    for (const intent of ["ping", "memory"]) {
      const r = await withPort(daemon.port, () => tryRunViaDaemon({ repoRoot: other }, intent));
      assert.equal(r?.ok, false);
      assert.equal(r?.error, "unauthorized");
      assert.match(r?.reason ?? "", /daemon\.secret/);
    }
  } finally {
    daemon.close();
  }
});

test("git never picks the saved secret up, even in a repo that doesn't ignore .auernyx", async () => {
  const repoRoot = makeGitRepoRoot();
  fs.writeFileSync(path.join(repoRoot, ".gitignore"), "");
  fs.mkdirSync(path.join(repoRoot, ".auernyx"), { recursive: true });
  fs.writeFileSync(path.join(repoRoot, ".auernyx", ".gitignore"), "something-else"); // an existing one is kept
  (await startTestDaemon(repoRoot)).close();
  assert.ok(readSecret(repoRoot));
  execFileSync("git", ["add", "-A"], { cwd: repoRoot });
  const staged = execFileSync("git", ["diff", "--cached", "--name-only"], { cwd: repoRoot, encoding: "utf8" });
  assert.doesNotMatch(staged, /daemon\.secret/);
  assert.match(fs.readFileSync(path.join(repoRoot, ".auernyx", ".gitignore"), "utf8"), /^something-else\n/);
});

test("a drive that can't keep the secret private stops the first start, says what to do, and leaves no secret", { skip: process.platform === "win32" }, async () => {
  const repoRoot = makeServerRepoRoot();
  const realFs = require("fs");
  const real = realFs.lstatSync;
  realFs.lstatSync = (p: string, ...rest: unknown[]) => {
    const st = real(p, ...rest);
    if (String(p).endsWith("daemon.secret")) st.mode |= 0o777;
    return st;
  };
  try {
    await assert.rejects(startTestDaemon(repoRoot), /set AUERNYX_SECRET/);
  } finally {
    realFs.lstatSync = real;
  }
  assert.equal(fs.existsSync(secretFile(repoRoot)), false);
});

test("an empty AUERNYX_SECRET counts as not set, so the config's secret is used", async () => {
  const repoRoot = makeServerRepoRoot();
  fs.writeFileSync(path.join(repoRoot, "config", "auernyx.config.json"), JSON.stringify({ daemon: { secret: "from-config" } }));
  const daemon = await startTestDaemon(repoRoot, { secret: "" });
  try {
    assert.equal((await ping(daemon.port, { "x-auernyx-secret": "from-config" })).status, 200);
  } finally {
    daemon.close();
  }
});

test("a refused start leaves no lock behind", async () => {
  const repoRoot = makeServerRepoRoot();
  fs.mkdirSync(secretFile(repoRoot), { recursive: true });
  await assert.rejects(startTestDaemon(repoRoot), /daemon\.secret/);
  fs.rmdirSync(secretFile(repoRoot));
  (await startTestDaemon(repoRoot)).close(); // was: daemon_already_running
});

test("host names are checked however the daemon listens, and AUERNYX_ALLOWED_HOSTS adds your own", () => {
  const ask = (bind: string, headers: Record<string, string>) =>
    checkRequestSource({ method: "POST", headers: { "content-type": "application/json", ...headers } } as any, bind)?.error ?? null;
  const saved = process.env.AUERNYX_ALLOWED_HOSTS;
  try {
    delete process.env.AUERNYX_ALLOWED_HOSTS;
    for (const bind of ["127.0.0.1", "127.0.0.2", "LOCALHOST", "0.0.0.0"]) {
      assert.equal(ask(bind, { host: "evil.example:43117", origin: "http://evil.example:43117" }), "forbidden_host", bind);
      assert.equal(ask(bind, { host: "[::1]:43117", origin: "http://[::1]:43117" }), null, bind);
    }
    assert.equal(ask("mybox.lan", { host: "mybox.lan:43117" }), null);
    process.env.AUERNYX_ALLOWED_HOSTS = "other.lan, MyBox.lan";
    assert.equal(ask("0.0.0.0", { host: "mybox.lan:43117" }), null);
    assert.equal(ask("0.0.0.0", { host: "mybox.lan", origin: "https://mybox.lan" }), null);
    assert.equal(ask("0.0.0.0", { host: "mybox.lan", origin: "https://evil.example" }), "forbidden_origin");
    assert.equal(ask("0.0.0.0", { host: "evil.example" }), "forbidden_host");
  } finally {
    if (saved === undefined) delete process.env.AUERNYX_ALLOWED_HOSTS;
    else process.env.AUERNYX_ALLOWED_HOSTS = saved;
  }
});

test("a .gitignore that already covers the secret is left alone, so the repo stays clean", async () => {
  const repoRoot = makeGitRepoRoot();
  fs.writeFileSync(path.join(repoRoot, ".gitignore"), "logs/\n");
  fs.mkdirSync(path.join(repoRoot, ".auernyx"), { recursive: true });
  fs.writeFileSync(path.join(repoRoot, ".auernyx", ".gitignore"), "*\n!.gitignore\n");
  execFileSync("git", ["add", "-A"], { cwd: repoRoot });
  execFileSync("git", ["commit", "-qm", "ignore"], { cwd: repoRoot });
  (await startTestDaemon(repoRoot)).close();
  assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: repoRoot, encoding: "utf8" }), "");
});

test("a linked .auernyx/.gitignore is never written through, and no secret is saved", { skip: process.platform === "win32" }, async () => {
  const repoRoot = makeGitRepoRoot();
  fs.writeFileSync(path.join(repoRoot, ".gitignore"), "");
  const outside = path.join(makeServerRepoRoot(), "outside.txt");
  fs.writeFileSync(outside, "mine\n");
  fs.mkdirSync(path.join(repoRoot, ".auernyx"), { recursive: true });
  fs.symlinkSync(outside, path.join(repoRoot, ".auernyx", ".gitignore"));
  await assert.rejects(startTestDaemon(repoRoot), /\.gitignore/);
  assert.equal(fs.readFileSync(outside, "utf8"), "mine\n");
  assert.equal(fs.existsSync(secretFile(repoRoot)), false);
});

test("a saved secret still works when the git rule can't be added", async () => {
  const repoRoot = makeServerRepoRoot();
  fs.mkdirSync(path.join(repoRoot, ".auernyx", ".gitignore"), { recursive: true }); // a folder: can't be written
  fs.writeFileSync(secretFile(repoRoot), "a".repeat(43) + "\n", { mode: 0o600 });
  const daemon = await startTestDaemon(repoRoot);
  try {
    assert.equal((await ping(daemon.port, { "x-auernyx-secret": "a".repeat(43) })).status, 200);
  } finally {
    daemon.close();
  }
});

test("a saved secret that is committed to git is not trusted", async () => {
  const repoRoot = makeGitRepoRoot();
  fs.mkdirSync(path.join(repoRoot, ".auernyx"), { recursive: true });
  fs.writeFileSync(secretFile(repoRoot), "a".repeat(43) + "\n", { mode: 0o600 });
  execFileSync("git", ["add", "-f", ".auernyx/daemon.secret"], { cwd: repoRoot });
  await assert.rejects(startTestDaemon(repoRoot), /daemon\.secret is committed to git/);
});

test("no secret is saved where git would still pick it up after adding the rule", async () => {
  const repoRoot = makeGitRepoRoot();
  fs.writeFileSync(path.join(repoRoot, ".gitignore"), "");
  fs.mkdirSync(path.join(repoRoot, ".auernyx"), { recursive: true });
  fs.writeFileSync(path.join(repoRoot, ".auernyx", ".gitignore"), "/daemon.secret*\n!/daemon.secret\n");
  await assert.rejects(startTestDaemon(repoRoot), /git would still pick it up/);
  assert.equal(fs.existsSync(secretFile(repoRoot)), false);
});

test("git is never started from inside the repo, which could hold its own git program", async () => {
  const repoRoot = makeGitRepoRoot();
  const cp = require("child_process");
  const real = cp.spawnSync;
  const folders: string[] = [];
  cp.spawnSync = (cmd: string, args: string[], opts: any) => {
    if (args.includes("check-ignore") || args.includes("ls-files")) folders.push(String(opts?.cwd));
    return real(cmd, args, opts);
  };
  try {
    (await startTestDaemon(repoRoot)).close();
  } finally {
    cp.spawnSync = real;
  }
  assert.ok(folders.length > 0);
  assert.ok(folders.every((f) => f === path.dirname(process.execPath)), folders.join());
});
