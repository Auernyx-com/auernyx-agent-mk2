import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "fs";
import * as path from "path";
import { spawn } from "child_process";
import { tryRunViaDaemon } from "../core/daemonClient";
import { makeGitRepoRoot, makeServerRepoRoot, startTestDaemon, validApproval } from "./helpers/testDaemon";

// When a receipt breaks after a step ran, the person at the CLI or in VS Code
// must be told the step ran. The bare refusal code reads as "nothing happened".

process.setMaxListeners(200);

const CLI = path.join(__dirname, "..", "clients", "cli", "auernyx.js");
const REASON = /receipt_incomplete:outputs\.json:ENOSPC; steps already run: step-1; changes not undone/;

// The real module object: `import * as fs` is a read-only view of it.
const realFs = require("fs");

async function withBrokenOutputs<T>(when: (runDir: string) => boolean, fn: () => Promise<T>): Promise<T> {
  const realWrite = realFs.writeFileSync;
  realFs.writeFileSync = (file: any, ...rest: any[]) => {
    if (String(file).endsWith("outputs.json") && when(path.dirname(String(file)))) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    return realWrite(file, ...rest);
  };
  try {
    return await fn();
  } finally {
    realFs.writeFileSync = realWrite;
  }
}

// /plan writes outputs.json too; only break runs that executed something.
const aStepRan = (runDir: string) => fs.statSync(path.join(runDir, "toolcalls.ndjson")).size > 0;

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

function runCli(cwd: string, args: string[], env: Record<string, string>): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "ignore", "pipe"], timeout: 15000 });
    let stderr = "";
    child.stderr.on("data", (c) => (stderr += c));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stderr }));
  });
}

test("daemon client: a write that was applied before the receipt broke is reported with its outputs", async () => {
  const repoRoot = makeGitRepoRoot(["searchDocPreview", "searchDocApply"]);
  const daemon = await startTestDaemon(repoRoot, { writeEnabled: true });
  const target = path.join(repoRoot, "docs", "SEARCH.md");
  try {
    const approval = { ...validApproval, identity: "Test Approver", apply: true, confirm: "APPLY", acknowledgedRollbackPointIds: ["rb-1"] };
    const r = await withBrokenOutputs(() => fs.existsSync(target), () =>
      withPort(daemon.port, () => tryRunViaDaemon({ repoRoot }, "search doc apply x", { action: "add", docPath: "docs/a.md" }, approval))
    );
    assert.equal(fs.existsSync(target), true);
    assert.equal(r!.ok, false);
    assert.equal(r!.error, "REFUSE_AUDIT_WEAKENING");
    assert.match(r!.reason!, /steps already run: step-2; changes not undone; earlier steps already run: step-1$/);
    assert.equal((r!.result as any[])[0].stepId, "step-2");
  } finally {
    daemon.close();
  }
});

test("daemon client: when /plan can't be recorded, no approval is asked for", async () => {
  const repoRoot = makeServerRepoRoot();
  const daemon = await startTestDaemon(repoRoot, { writeEnabled: true });
  try {
    fs.rmSync(path.join(repoRoot, ".auernyx", "receipts"), { recursive: true, force: true });
    fs.writeFileSync(path.join(repoRoot, ".auernyx", "receipts"), "not a folder");
    const r = await withPort(daemon.port, () => tryRunViaDaemon({ repoRoot }, "scan the repo"));
    assert.equal(r!.error, "REFUSE_AUDIT_WEAKENING");
    assert.match(r!.reason!, /^receipt_unavailable:/);
  } finally {
    daemon.close();
  }
});

test("CLI through the daemon shows the reason and the steps that already ran", async () => {
  const repoRoot = makeServerRepoRoot();
  const daemon = await startTestDaemon(repoRoot, { writeEnabled: true });
  try {
    const r = await withBrokenOutputs(aStepRan, () => runCli(repoRoot, ["scan", repoRoot], { AUERNYX_HOST: "127.0.0.1", AUERNYX_PORT: String(daemon.port) }));
    assert.equal(r.code, 3);
    assert.match(r.stderr, /REFUSE_AUDIT_WEAKENING/);
    assert.match(r.stderr, REASON);
    assert.match(r.stderr, /Steps that already ran:\n[\s\S]*"scanRepo"/);
  } finally {
    daemon.close();
  }
});

test("CLI without a daemon shows the reason and the steps that already ran", async () => {
  const repoRoot = makeServerRepoRoot();
  const preload = path.join(repoRoot, "break-outputs.js");
  fs.writeFileSync(preload, `const fs = require("fs"); const real = fs.writeFileSync;
fs.writeFileSync = (f, ...r) => { if (String(f).endsWith("outputs.json")) throw Object.assign(new Error("disk full"), { code: "ENOSPC" }); return real(f, ...r); };`);
  const r = await runCli(repoRoot, ["scan", ".", "--no-daemon"], { NODE_OPTIONS: `--require ${JSON.stringify(preload)}` });
  assert.equal(r.code, 3);
  assert.match(r.stderr, REASON);
  assert.match(r.stderr, /Steps that already ran:\n[\s\S]*"scanRepo"/);
});

// ─── VS Code extension, against a stand-in for the `vscode` module ─────────

async function runVsCodeScan(repoRoot: string, port: number) {
  const lines: string[] = [];
  const dialogs: string[] = [];
  const commands = new Map<string, () => Promise<void>>();
  const uri = (p: string) => ({ fsPath: p });
  const vscode = {
    Uri: { file: uri, joinPath: (u: any, ...parts: string[]) => uri(path.join(u.fsPath, ...parts)) },
    StatusBarAlignment: { Left: 1 },
    workspace: { workspaceFolders: [{ uri: uri(repoRoot) }], fs: { stat: async (u: any) => fs.statSync(u.fsPath) } },
    window: {
      createOutputChannel: () => ({ appendLine: (l: string) => lines.push(l), show() {}, dispose() {} }),
      createStatusBarItem: () => ({ show() {}, dispose() {} }),
      showWarningMessage: async () => "Approve",
      showInputBox: async () => "test",
      showInformationMessage: async () => undefined,
      showErrorMessage: async (_m: string, o: any) => { dialogs.push(o?.detail ?? _m); return "Dismiss"; },
    },
    commands: {
      registerCommand: (name: string, fn: () => Promise<void>) => { commands.set(name, fn); return { dispose() {} }; },
      executeCommand: async () => undefined,
    },
  };
  const Module = require("module");
  const realLoad = Module._load;
  Module._load = (request: string, ...rest: any[]) => (request === "vscode" ? vscode : realLoad(request, ...rest));
  const extPath = require.resolve("../clients/vscode/extension");
  delete require.cache[extPath];
  try {
    await require(extPath).activate({ subscriptions: [] });
  } finally {
    Module._load = realLoad;
  }
  await withBrokenOutputs(aStepRan, () => withPort(port, () => commands.get("auernyx.scanRepo")!()));
  return { log: lines.join("\n"), dialogs };
}

test("VS Code local run: shows the steps that ran and writes the failure to the ledger", async () => {
  const repoRoot = makeServerRepoRoot();
  const saved = process.env.AUERNYX_WRITE_ENABLED;
  process.env.AUERNYX_WRITE_ENABLED = "1";
  try {
    const r = await runVsCodeScan(repoRoot, 1); // nothing listens on port 1
    assert.match(r.dialogs[0], REASON);
    assert.match(r.dialogs[0], /Check which steps already ran/);
    assert.match(r.log, /Steps that already ran:\n[\s\S]*"scanRepo"/);
    assert.match(fs.readFileSync(path.join(repoRoot, "logs", "ledger.ndjson"), "utf8"), /"lifecycle\.receipt_failed"/);
  } finally {
    if (saved === undefined) delete process.env.AUERNYX_WRITE_ENABLED;
    else process.env.AUERNYX_WRITE_ENABLED = saved;
  }
});

test("VS Code through the daemon: shows why the run could not be recorded", async () => {
  const repoRoot = makeServerRepoRoot();
  const daemon = await startTestDaemon(repoRoot, { writeEnabled: true });
  try {
    // scanRepo's first call has no approval; the extension only sends one if
    // it was given one, so drive the refusal through /plan instead.
    fs.rmSync(path.join(repoRoot, ".auernyx", "receipts"), { recursive: true, force: true });
    fs.writeFileSync(path.join(repoRoot, ".auernyx", "receipts"), "not a folder");
    const r = await runVsCodeScan(repoRoot, daemon.port);
    assert.match(r.dialogs[0], /receipt_unavailable:/);
    assert.match(r.dialogs[0], /Free disk space or fix permissions/);
  } finally {
    daemon.close();
  }
});
