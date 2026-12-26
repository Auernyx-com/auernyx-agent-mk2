import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "fs";
import * as path from "path";
import { spawn } from "child_process";
import { ensureGenesisRecord } from "../core/provenance";
import { makeGitRepoRoot, startTestDaemon } from "./helpers/testDaemon";

const CLI = path.join(__dirname, "..", "clients", "cli", "auernyx.js");
const REPO = path.join(__dirname, "..", "..");
const REASON = ["--reason", "test"];
const IDENTITY = ["--identity", "Test Approver"];

const NO_REASON = 'baselinePre needs a reason. Nothing ran. In a script, add: --reason "<WHY>"\n';
const NO_IDENTITY = 'baselinePre needs the approver\'s identity. Nothing ran. In a script, add: --identity "<APPROVER>"\n';

function makeRepo(): string {
  const root = makeGitRepoRoot(["baselinePre"]);
  ensureGenesisRecord(root, { writeEnabled: true });
  return root;
}

function cli(root: string, args: string[], { input = "", port, writes = "1" }: { input?: string; port?: number; writes?: string } = {}) {
  return new Promise<{ code: number | null; out: string; err: string }>((resolve, reject) => {
    const env = { ...process.env };
    for (const k of Object.keys(env)) if (k.startsWith("AUERNYX_")) delete env[k];
    const child = spawn(process.execPath, [CLI, ...args, ...(port ? [] : ["--no-daemon"])], {
      cwd: root, timeout: 30000, env: { ...env, AUERNYX_WRITE_ENABLED: writes, ...(port ? { AUERNYX_HOST: "127.0.0.1", AUERNYX_PORT: String(port) } : {}) },
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (err += c));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, out, err }));
    child.stdin.on("error", () => {}); // it may exit without reading
    child.stdin.end(input);
  });
}

const nothingRan = (root: string) => assert.equal(fs.existsSync(path.join(root, "artifacts", "known_good", "snapshots")), false);

for (const via of ["local", "daemon"]) {
  const cases: [string, string[], string, string][] = [
    ["--reason but no identity", REASON, "", NO_IDENTITY],
    ["closed input", [], "", NO_REASON],
    ["closed input with --identity", IDENTITY, "", NO_REASON],
    ["a blank reason", [], "\n", NO_REASON],
    ["a reason typed, then closed input", [], "why\n", NO_IDENTITY],
  ];
  for (const [name, args, input, expected] of cases) {
    test(`CLI (${via}): ${name} exits 4 and says what is missing`, async () => {
      const root = makeRepo();
      const daemon = via === "daemon" ? await startTestDaemon(root, { writeEnabled: true }) : null;
      try {
        const r = await cli(root, ["baseline", "pre", ...args, "--apply"], { input, port: daemon?.port });
        assert.deepEqual({ code: r.code, err: r.err }, { code: 4, err: expected });
        nothingRan(root);
      } finally {
        daemon?.close();
      }
    });
  }
}

for (const via of ["local", "daemon"]) {
  test(`CLI (${via}): --identity is not asked for again, and a wrong one is still refused`, async () => {
    const root = makeRepo();
    const daemon = via === "daemon" ? await startTestDaemon(root, { writeEnabled: true }) : null;
    const typed = (identity: string) => cli(root, ["baseline", "pre", "--identity", identity, "--apply"], { input: "why\n", port: daemon?.port });
    try {
      const wrong = await typed("Someone Else");
      assert.equal(wrong.code, 3, wrong.err);
      assert.match(wrong.err, /^REFUSE_NO_AUTHORITY\n/);
      nothingRan(root);
      const right = await typed("Test Approver");
      assert.equal(right.code, 0, right.err);
      assert.doesNotMatch(right.out, /Type identity/);
    } finally {
      daemon?.close();
    }
  });
}

for (const writes of ["1", "0"]) {
  test(`a read-only daemon's refusal is shown and nothing runs locally (CLI writes ${writes})`, async () => {
    const root = makeRepo();
    const daemon = await startTestDaemon(root, { writeEnabled: false });
    try {
      const r = await cli(root, ["baseline", "pre", ...REASON, ...IDENTITY, "--apply"], { port: daemon.port, writes });
      assert.equal(r.code, 3);
      assert.equal(r.err, "REFUSE_WRITE_GATE_MISSING\nwrite_disabled\nNEXT: The daemon was started without writes enabled. To allow writes, restart it with AUERNYX_WRITE_ENABLED=1.\n");
      assert.equal(r.out, "");
      nothingRan(root);
    } finally {
      daemon.close();
    }
  });
}

test("without a daemon, writes off shows the reason and the hint", async () => {
  const root = makeRepo();
  const r = await cli(root, ["baseline", "pre", ...REASON, ...IDENTITY, "--apply"], { writes: "0" });
  assert.equal(r.code, 3);
  assert.equal(r.err, "REFUSE_WRITE_GATE_MISSING\nwrite_disabled\nNEXT: Enable writes with AUERNYX_WRITE_ENABLED=1.\n");
  nothingRan(root);
});

test("without a daemon, another refusal shows its reason and no hint about writes", async () => {
  const root = makeRepo();
  const r = await cli(root, ["baseline", "pre", ...REASON, "--identity", "Someone Else", "--apply"]);
  assert.equal(r.code, 3);
  assert.match(r.err, /^REFUSE_NO_AUTHORITY\n.+\n$/);
  nothingRan(root);
});

for (const via of ["local", "daemon"]) {
  test(`CLI (${via}): a typo is no such command, not a refusal`, async () => {
    const root = makeRepo();
    const daemon = via === "daemon" ? await startTestDaemon(root, { writeEnabled: true }) : null;
    try {
      assert.deepEqual(await cli(root, ["bogus"], { port: daemon?.port }), {
        code: 2, out: "", err: "Unroutable intent: bogus\nStart with the command itself, for example: auernyx governance self-test\n",
      });
    } finally {
      daemon?.close();
    }
  });
}

test("every documented baseline pre --apply command passes a reason and an identity", () => {
  for (const file of ["README.md", "CLAUDE.md", "docs/AGENT_INDEPENDENCE.md", ".github/copilot-instructions.md"]) {
    const text = fs.readFileSync(path.join(REPO, file), "utf8").replace(/\\\r?\n/g, " ");
    const commands = text.split("\n").filter((line) => /baseline pre .*--apply/.test(line));
    assert.ok(commands.length > 0, file);
    for (const line of commands) {
      assert.match(line, /AUERNYX_WRITE_ENABLED=1 .*--reason ".+" .*--identity ".+"/, `${file}: ${line}`);
    }
  }
});
