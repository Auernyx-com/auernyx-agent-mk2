import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawn, spawnSync } from "child_process";
import { configuredDaemonSecret, loadOrCreateDaemonSecret, findDaemonSecret } from "../core/daemonSecret";
import { getModuleHealthStatus } from "../core/moduleRegistry";
import { getSkjoldrFirewallStatus, runSkjoldrCommand, skjoldrCommandExists } from "../core/skjoldrFirewall";
import { httpRequest, makeServerRepoRoot, startTestDaemon } from "./helpers/testDaemon";

// A command, script or health check that failed must never look like a pass.

const REPO = path.join(__dirname, "..", "..");
const CLI = path.join(__dirname, "..", "clients", "cli", "auernyx.js");

function runCli(cwd: string, args: string[], env: Record<string, string> = {}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"], timeout: 30000 });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function breakAuditLedger(repoRoot: string) {
  fs.mkdirSync(path.join(repoRoot, "logs"), { recursive: true });
  fs.writeFileSync(path.join(repoRoot, "logs", "ledger.ndjson"), "{not a ledger line\n");
}

// ─── CLI exit code ───────────────────────────────────────────────────────────

test("CLI: a healthy memory check exits 0", async () => {
  const r = await runCli(makeServerRepoRoot(), ["memory", "--no-daemon"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).result[0].output.ok, true);
});

test("CLI: a memory check that finds a broken audit ledger exits 6 and still prints the result", async () => {
  const repoRoot = makeServerRepoRoot();
  breakAuditLedger(repoRoot);
  const r = await runCli(repoRoot, ["memory", "--no-daemon"]);
  assert.equal(r.code, 6, r.stderr);
  assert.equal(JSON.parse(r.stdout).result[0].output.ok, false);
  assert.match(r.stderr, /step-1 ran but reported a failure/);
});

test("CLI through a daemon: the same broken ledger also exits 6", async () => {
  const repoRoot = makeServerRepoRoot();
  const daemon = await startTestDaemon(repoRoot);
  try {
    breakAuditLedger(repoRoot);
    const r = await runCli(repoRoot, ["memory"], { AUERNYX_PORT: String(daemon.port), AUERNYX_HOST: "127.0.0.1" });
    assert.equal(r.code, 6, r.stderr);
    assert.equal(JSON.parse(r.stdout).result.outputs[0].output.ok, false);
  } finally {
    daemon.close();
  }
});

// ─── Daemon secret ───────────────────────────────────────────────────────────

test("the old onboarding placeholder is never used as the daemon secret", () => {
  const saved = process.env.AUERNYX_SECRET;
  delete process.env.AUERNYX_SECRET;
  try {
    const repoRoot = makeServerRepoRoot();
    const placeholder = "<set AUERNYX_SECRET env var — do not hardcode>";
    fs.writeFileSync(path.join(repoRoot, "config", "auernyx.config.json"), JSON.stringify({ daemon: { secret: placeholder } }));
    assert.throws(() => loadOrCreateDaemonSecret(repoRoot), /refusing to start: .*placeholder/);
    assert.throws(() => configuredDaemonSecret(repoRoot), /placeholder/);
    assert.equal(findDaemonSecret(repoRoot), null);
    process.env.AUERNYX_SECRET = "a-real-secret";
    assert.equal(loadOrCreateDaemonSecret(repoRoot).secret, "a-real-secret");
  } finally {
    if (saved === undefined) delete process.env.AUERNYX_SECRET;
    else process.env.AUERNYX_SECRET = saved;
  }
});

// ─── Module health ───────────────────────────────────────────────────────────

function withModule(repoRoot: string, extra: Record<string, unknown>) {
  fs.writeFileSync(path.join(repoRoot, "config", "module-registry.json"), JSON.stringify({
    schema: "auernyx.module-registry.v1",
    modules: [{ id: "m", name: "M", identifier: "m", version: "1", attached_at: "2026-01-01T00:00:00Z", capabilities: ["docker"], indicator_capability: "docker", ...extra }],
  }));
}

test("/health: a module marked off is shown as off and is not unhealthy; one that is just missing is", async () => {
  const repoRoot = makeServerRepoRoot();
  const daemon = await startTestDaemon(repoRoot, { writeEnabled: true });
  try {
    withModule(repoRoot, { enabled: false });
    assert.equal((await httpRequest(daemon.port, "GET", "/health")).status, 200);
    assert.equal(getModuleHealthStatus(repoRoot, new Set())[0].state, "off");

    // Only a real false counts.
    for (const extra of [{}, { enabled: "false" }, { enabled: null }]) {
      withModule(repoRoot, extra);
      assert.equal((await httpRequest(daemon.port, "GET", "/health")).status, 503);
      assert.equal(getModuleHealthStatus(repoRoot, new Set())[0].state, "missing");
    }
  } finally {
    daemon.close();
  }
});

test("the shipped registry has no module that is missing by accident", () => {
  const allowed = new Set<string>(JSON.parse(fs.readFileSync(path.join(REPO, "config", "allowlist.json"), "utf8")).allowedCapabilities);
  const states = Object.fromEntries(getModuleHealthStatus(REPO, allowed).map((m) => [m.id, m.state]));
  assert.equal(states["squad-bat"], "off");
  assert.ok(!Object.values(states).includes("missing"), JSON.stringify(states));
});

// ─── Skjoldr process handling ────────────────────────────────────────────────

test("a configured Skjoldr command that does not exist is not available", () => {
  const status = (command: string) => {
    const repoRoot = makeServerRepoRoot();
    fs.writeFileSync(path.join(repoRoot, "config", "auernyx.config.json"), JSON.stringify({ addons: { skjoldrFirewall: { enabled: true, command } } }));
    return getSkjoldrFirewallStatus(repoRoot);
  };
  assert.equal(status("/no/such/skjoldr").available, false);
  assert.match(status("/no/such/skjoldr").notes.join(" "), /not found/);
  assert.equal(status("/no/such/SkjoldrCLI.py").available, false);
  assert.equal(status("no-such-program-anywhere").available, false);
  assert.equal(status(os.tmpdir()).available, false);
  assert.equal(status(process.execPath).available, true);
  assert.equal(status("git").available, true);
});

test("a timed-out Skjoldr command also stops what it started", { skip: process.platform === "win32" }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mk2-skjoldr-tree-"));
  const late = path.join(dir, "late.txt");
  const ready = path.join(dir, "ready.txt");
  const script = path.join(dir, "cli.sh");
  fs.writeFileSync(script, `#!/bin/sh\n(sleep 2; echo changed > '${late}') &\necho > '${ready}'\nwait\n`, { mode: 0o755 });
  await assert.rejects(runSkjoldrCommand(script, [], 700), /timed out/);
  assert.equal(fs.existsSync(ready), true);
  await new Promise((r) => setTimeout(r, 2500));
  assert.equal(fs.existsSync(late), false);
});

test("a timed-out Skjoldr command: work it left behind on its own is stopped too, or the error warns", { skip: process.platform !== "linux" }, async () => {
  for (const after of ["sleep 20", "exit 0"]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mk2-skjoldr-orphan-"));
    const late = path.join(dir, "late.txt");
    const script = path.join(dir, "cli.sh");
    // The process in between is gone at once, so nothing links the two any more.
    fs.writeFileSync(script, `#!/bin/sh\n( (sleep 2; echo changed > '${late}') & )\n${after}\n`, { mode: 0o755 });
    await assert.rejects(runSkjoldrCommand(script, [], 700), /check the firewall/i);
    await new Promise((r) => setTimeout(r, 2200));
    assert.equal(fs.existsSync(late), false, after);
  }
});

test("a Skjoldr command is found the way the platform would start it", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mk2-skjoldr-find-"));
  for (const f of ["skjoldr.cmd", "tool.exe", "cli.py"]) fs.writeFileSync(path.join(dir, f), "");
  const saved = process.env.PATH;
  process.env.PATH = dir;
  try {
    assert.equal(skjoldrCommandExists("skjoldr.cmd", "win32"), true); // cmd.exe looks on PATH
    assert.equal(skjoldrCommandExists("tool", "win32"), true);
    assert.equal(skjoldrCommandExists(path.join(dir, "tool"), "win32"), true); // Windows adds .exe
    assert.equal(skjoldrCommandExists(path.join(dir, "tool"), "linux"), false);
    assert.equal(skjoldrCommandExists("cli.py", "win32"), false); // python does not look on PATH
    assert.equal(skjoldrCommandExists("other.cmd", "win32"), false);
  } finally {
    process.env.PATH = saved;
  }
});

// ─── Wrappers ────────────────────────────────────────────────────────────────

const hasPwsh = spawnSync("pwsh", ["-NoProfile", "-Command", "exit 0"]).status === 0;

test("weekly-audit.ps1 at the top level passes on the exit code of the real script", { skip: !hasPwsh }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mk2-weekly-"));
  fs.mkdirSync(path.join(dir, "tools"));
  fs.copyFileSync(path.join(REPO, "weekly-audit.ps1"), path.join(dir, "weekly-audit.ps1"));
  const inner = path.join(dir, "tools", "weekly-audit.ps1");
  for (const [body, code] of [["exit 2", 2], ["Write-Host ok", 0], ["throw 'broken'", 1]] as const) {
    fs.writeFileSync(inner, body);
    assert.equal(spawnSync("pwsh", ["-NoProfile", "-File", path.join(dir, "weekly-audit.ps1")]).status, code, body);
  }
});

test("Launch-Auernyx.cmd --smoke does not print an exit code read before the test ran", () => {
  const text = fs.readFileSync(path.join(REPO, "Launch-Auernyx.cmd"), "utf8");
  const line = text.split(/\r?\n/).find((l) => l.startsWith('start "Auernyx Mk2 Smoke Topdown"'))!;
  assert.doesNotMatch(line, /%errorlevel%/i);
  assert.match(line, /LASTEXITCODE/);
  // A folder like C:\\Users\\O'Brien would end a quoted path early.
  assert.doesNotMatch(line, /%~dp0/);
  assert.match(line, /& \$env:MK2_SMOKE;/);
});
