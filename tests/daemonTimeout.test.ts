import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "fs";
import * as net from "net";
import * as http from "http";
import * as path from "path";
import { spawn, execFileSync } from "child_process";
import { tryRunViaDaemon } from "../core/daemonClient";
import { getKintsugiPolicy } from "../core/kintsugi/memory";
import { findReceiptsByRequestId } from "../core/receipts";
import { httpPostJson, makeServerRepoRoot, startTestDaemon, validApproval } from "./helpers/testDaemon";

// The client used to treat every failure as "no daemon", so a step slower than
// 1.5s was run again locally while the daemon was still running it. Reproduced
// with a firewall apply: applied twice, two OK receipts, exit 0, no warning.

process.setMaxListeners(200);

const CLI = path.join(__dirname, "..", "clients", "cli", "auernyx.js");
const approval = { ...validApproval, identity: "Test Approver", apply: true, confirm: "APPLY", acknowledgedRollbackPointIds: ["rb-1"] };
const applyArgs = ["skjoldr", "apply-profile", "home", "--reason", "test", "--identity", "Test Approver", "--apply"];

// A git repo whose firewall tool takes `delayMs` to apply and logs each apply.
function makeSlowApplyRepo(delayMs: number): { repoRoot: string; applies: () => number } {
  const repoRoot = makeServerRepoRoot(["skjoldrFirewallApplyProfile"]);
  const log = path.join(repoRoot, "logs", "applies.log");
  const tool = path.join(repoRoot, "slow-tool.js");
  fs.mkdirSync(path.dirname(log));
  fs.writeFileSync(tool, `#!/usr/bin/env node
const isApply = process.argv[2] === "apply" && !process.argv.includes("--dry-run");
if (isApply) require("fs").appendFileSync(${JSON.stringify(log)}, "apply\\n");
setTimeout(() => process.stdout.write('{"ok":true}'), isApply ? ${delayMs} : 0);
`, { mode: 0o755 });
  fs.writeFileSync(path.join(repoRoot, "config", "auernyx.config.json"), JSON.stringify({
    governance: { approverIdentity: "Test Approver" },
    addons: { skjoldrFirewall: { enabled: true, command: tool, json: true, timeoutMs: 15000 } },
  }));
  fs.writeFileSync(path.join(repoRoot, ".gitignore"), ".canon/\nvar/canon/\n.auernyx/\nlogs/\n");
  const policyDir = path.join(repoRoot, ".auernyx", "kintsugi", "policy");
  fs.mkdirSync(policyDir, { recursive: true });
  fs.writeFileSync(path.join(policyDir, "active.policy.json"), JSON.stringify({ ...getKintsugiPolicy(repoRoot), riskTolerance: "CONTROLLED" }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repoRoot });
  git("init", "-q");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  git("add", "-A");
  git("commit", "-q", "-m", "initial");
  return { repoRoot, applies: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean).length : 0) };
}

async function withPort<T>(port: number, fn: () => Promise<T>): Promise<T> {
  const saved = process.env.AUERNYX_PORT;
  process.env.AUERNYX_PORT = String(port);
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env.AUERNYX_PORT;
    else process.env.AUERNYX_PORT = saved;
  }
}

function runCli(cwd: string, port: number, args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd,
      env: { ...process.env, AUERNYX_HOST: "127.0.0.1", AUERNYX_PORT: String(port), AUERNYX_WRITE_ENABLED: "1" },
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 30000,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

async function waitFor(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("condition not met within 10s");
}

const requestIdIn = (reason: string) => {
  const dir = /Receipt for step-1: (.+?) \(/.exec(reason)![1];
  return JSON.parse(fs.readFileSync(path.join(dir, "request.json"), "utf8")).requestId as string;
};

// Stands in for a daemon. `reply` returns undefined to say nothing at all.
type Reply = { status?: number; body: string } | "hang up" | undefined;
async function startFakeDaemon(reply: (url: string, n: number, server: http.Server) => Reply) {
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      seen.push(req.url!);
      const r = reply(req.url!, seen.filter((u) => u === req.url).length, server);
      if (r === "hang up") req.socket.destroy();
      else if (r) res.writeHead(r.status ?? 200, { connection: "close" }).end(r.body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    seen,
    port: (server.address() as net.AddressInfo).port,
    close: () => { server.close(); server.closeAllConnections(); },
  };
}
const plan = (...ids: string[]) => ({ body: JSON.stringify({ ok: true, capability: "x", result: { plan: { steps: ids.map((id) => ({ id })) } } }) });

test("CLI: a write slower than 1.5s runs once, and the person is told it is still working", async () => {
  const { repoRoot, applies } = makeSlowApplyRepo(2500);
  const daemon = await startTestDaemon(repoRoot, { writeEnabled: true });
  try {
    const r = await runCli(repoRoot, daemon.port, applyArgs);
    assert.equal(applies(), 1);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stderr, /Daemon is still working\. Stopping this command won't stop the run\./);
  } finally {
    daemon.close();
  }
});

test("a step that outlasts the wait is reported as unknown, with a receipt that later shows it finished", async () => {
  const { repoRoot, applies } = makeSlowApplyRepo(1500);
  const daemon = await startTestDaemon(repoRoot, { writeEnabled: true });
  try {
    const r = await withPort(daemon.port, () =>
      tryRunViaDaemon({ repoRoot, stepTimeoutMs: 1000 }, "skjoldr apply profile home", { profile: "home" }, approval));
    assert.equal(r!.error, "outcome_unknown");
    assert.match(r!.reason!, /may still be running/);
    assert.match(r!.reason!, /not finished: still running, or stopped partway/);
    const id = requestIdIn(r!.reason!);
    await waitFor(() => findReceiptsByRequestId(repoRoot, id)[0]?.status !== undefined);
    assert.equal(findReceiptsByRequestId(repoRoot, id)[0].status, "OK");
    assert.equal(applies(), 1);
  } finally {
    daemon.close();
  }
});

test("CLI: a daemon that dies mid-step exits 5 and names the receipt, without running the write locally", async () => {
  const { repoRoot, applies } = makeSlowApplyRepo(5000);
  const port = await new Promise<number>((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
  const daemon = spawn(process.execPath, [path.join(__dirname, "..", "clients", "cli", "auernyx-daemon.js"), "--root", repoRoot], {
    cwd: repoRoot,
    env: { ...process.env, AUERNYX_HOST: "127.0.0.1", AUERNYX_PORT: String(port), AUERNYX_WRITE_ENABLED: "1" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  try {
    await new Promise((resolve) => daemon.stdout.once("data", resolve));
    const cli = runCli(repoRoot, port, applyArgs);
    await waitFor(() => applies() === 1);
    daemon.kill("SIGKILL");
    const r = await cli;
    assert.equal(r.code, 5, r.stderr);
    assert.match(r.stderr, /outcome_unknown/);
    assert.match(r.stderr, /Receipt for step-1: .*not finished/);
    assert.equal(applies(), 1);
  } finally {
    daemon.kill("SIGKILL");
  }
});

test("an unreadable or dropped reply to a step is unknown, never 'no daemon'", async () => {
  for (const bad of [{ body: "<html>" }, "hang up"] as Reply[]) {
    const repoRoot = makeServerRepoRoot();
    const fake = await startFakeDaemon((url) => (url === "/plan" ? plan("step-1") : bad));
    try {
      const r = await withPort(fake.port, () => tryRunViaDaemon({ repoRoot }, "x", undefined, approval));
      assert.equal(r!.error, "outcome_unknown");
      assert.match(r!.reason!, /No receipt found yet for request [0-9a-f-]{36}/);
    } finally {
      fake.close();
    }
  }
});

test("a daemon that goes away between steps reports what ran and what was not started", async () => {
  const repoRoot = makeServerRepoRoot();
  const fake = await startFakeDaemon((url, _n, server) => {
    if (url === "/plan") return plan("step-1", "step-2");
    server.close();
    return { body: '{"ok":true}' };
  });
  try {
    const r = await withPort(fake.port, () => tryRunViaDaemon({ repoRoot }, "x", undefined, approval));
    assert.equal(r!.error, "daemon_lost_partway");
    assert.match(r!.reason!, /step-2 was not started\. Earlier steps already run: step-1\./);
  } finally {
    fake.close();
  }
});

test("a daemon that connects but never answers /plan or a meta request is busy, not missing", async () => {
  const repoRoot = makeServerRepoRoot();
  const fake = await startFakeDaemon(() => undefined);
  try {
    for (const intent of ["scan", "ping"]) {
      const r = await withPort(fake.port, () => tryRunViaDaemon({ repoRoot, planTimeoutMs: 200 }, intent, undefined, approval));
      assert.equal(r!.error, "daemon_busy");
      assert.match(r!.reason!, /Nothing ran/);
    }
    assert.deepEqual(fake.seen, ["/plan", "/run"]);
  } finally {
    fake.close();
  }
});

test("still 'no daemon' (run locally): nothing listening, an invalid port, or another program on the port", async () => {
  const repoRoot = makeServerRepoRoot();
  const other = await startFakeDaemon(() => ({ status: 404, body: "<html>" }));
  try {
    for (const port of [1, 99999, other.port]) {
      assert.equal(await withPort(port, () => tryRunViaDaemon({ repoRoot }, "scan", undefined, approval)), null, `port ${port}`);
    }
  } finally {
    other.close();
  }
});

test("/step refuses a malformed requestId before running anything", async () => {
  const repoRoot = makeServerRepoRoot();
  const daemon = await startTestDaemon(repoRoot, { writeEnabled: true });
  try {
    for (const requestId of ["../x", "", 7, "a".repeat(65)]) {
      const r = await httpPostJson(daemon.port, "/step", { intent: "scan", stepId: "step-1", approval: validApproval, requestId });
      assert.equal(r.status, 400);
      assert.equal((r.json as any).error, "invalid requestId");
    }
  } finally {
    daemon.close();
  }
});
