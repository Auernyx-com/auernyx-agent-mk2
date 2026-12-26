import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "fs";
import * as http from "http";
import * as net from "net";
import * as path from "path";
import { spawn } from "child_process";
import { ensureGenesisRecord } from "../core/provenance";
import { makeGitRepoRoot, startTestDaemon } from "./helpers/testDaemon";

// The CLI took the answer of whatever daemon it reached. With one shared secret,
// a command typed in repo A ran in the daemon's repo B, writes included.

const CLI = path.join(__dirname, "..", "clients", "cli", "auernyx.js");
const SHARED = { AUERNYX_SECRET: "shared" };
const APPROVED = ["--reason", "test", "--identity", "Test Approver", "--apply"];
const COMMANDS = [["scan", "."], ["memory"], ["baseline", "pre", ...APPROVED], ["search", "doc", "apply", "docs/a.md", ...APPROVED]];
const OUTDATED = "The daemon is an older version that doesn't say which repo it works on. Restart it, or use --local. Nothing ran.";

function cli(root: string, port: number, args: string[], extraEnv: Record<string, string> = {}) {
  return new Promise<{ code: number | null; out: string; err: string }>((resolve, reject) => {
    const env = { ...process.env };
    for (const k of Object.keys(env)) if (k.startsWith("AUERNYX_")) delete env[k];
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd: root, timeout: 30000, stdio: ["ignore", "pipe", "pipe"],
      env: { ...env, AUERNYX_WRITE_ENABLED: "1", AUERNYX_HOST: "127.0.0.1", AUERNYX_PORT: String(port), ...extraEnv },
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (err += c));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, out, err }));
  });
}

function makeRepo(): string {
  const root = fs.realpathSync(makeGitRepoRoot(["scanRepo", "memoryCheck", "baselinePre", "searchDocPreview", "searchDocApply"]));
  ensureGenesisRecord(root, { writeEnabled: true });
  return root;
}

// Steps run in a repo: each one leaves an approval in its receipt. A plan alone leaves an empty file.
function stepsRun(root: string): number {
  const base = path.join(root, ".auernyx", "receipts");
  if (!fs.existsSync(base)) return 0;
  return fs.readdirSync(base).filter((id) => {
    const file = path.join(base, id, "approvals.ndjson");
    return fs.existsSync(file) && fs.readFileSync(file, "utf8").trim() !== "";
  }).length;
}

function assertNothingRan(...roots: string[]) {
  for (const root of roots) {
    assert.equal(stepsRun(root), 0, root);
    assert.equal(fs.existsSync(path.join(root, "docs", "SEARCH.md")), false, root);
  }
}

async function withDaemon(root: string, secret: string | undefined, body: (port: number) => Promise<void>) {
  const daemon = await startTestDaemon(root, { writeEnabled: true, secret });
  try {
    await body(daemon.port);
  } finally {
    daemon.close();
  }
}

test("CLI: a daemon for another repo runs nothing, read-only commands too", async () => {
  const [a, b] = [makeRepo(), makeRepo()];
  await withDaemon(b, "shared", async (port) => {
    for (const args of COMMANDS) {
      const r = await cli(a, port, args, SHARED);
      assert.deepEqual(r, {
        code: 3,
        out: "",
        err: `daemon_other_repo\nThe daemon works on ${b}, but you are in ${a}. Nothing ran. Stop that daemon, or start one for this repo. --local runs the command without the daemon.\n`,
      }, args.join(" "));
    }
    assertNothingRan(a, b);

    // Refused before anyone is asked for a reason.
    const unapproved = await cli(a, port, ["baseline", "pre"], SHARED);
    assert.equal(unapproved.code, 3);
    assert.match(unapproved.err, /^daemon_other_repo\n/);

    // --local is a real way out, and it stays in this repo.
    const local = await cli(a, port, ["scan", ".", "--local"], SHARED);
    assert.equal(local.code, 0, local.err);
    assert.equal(stepsRun(a), 1);
    assert.equal(stepsRun(b), 0);
  });
});

test("CLI: another repo's daemon with its own secret runs nothing either", async () => {
  const [a, b] = [makeRepo(), makeRepo()];
  await withDaemon(a, undefined, async () => {}); // saves A's own secret
  await withDaemon(b, undefined, async (port) => {
    for (const args of COMMANDS) {
      const r = await cli(a, port, args);
      assert.equal(r.code, 3, args.join(" "));
      assert.equal(r.out, "");
      assert.match(r.err, /^unauthorized\nThe daemon did not accept this command's secret\. Nothing ran\./);
    }
    assertNothingRan(a, b);
  });
});

test("CLI: this repo's own daemon still runs commands, also when it was started through a link", async () => {
  const root = makeRepo();
  const link = `${root}-link`;
  fs.symlinkSync(root, link);
  await withDaemon(link, "shared", async (port) => {
    for (const args of COMMANDS) {
      const r = await cli(root, port, [...args, ...(args.includes("--apply") ? ["--allow-dirty"] : [])], SHARED);
      assert.equal(r.code, 0, `${args.join(" ")}: ${r.err}`);
    }
    assert.equal(fs.existsSync(path.join(root, "docs", "SEARCH.md")), true);
  });
});

// Stands in for a daemon: `repoFor` is the repo its nth plan names.
async function withFakeDaemon(repoFor: (n: number) => string | undefined, body: (port: number, seen: string[]) => Promise<void>) {
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      seen.push(req.url!);
      const plan = { planId: "p", steps: [{ id: "step-1", type: "READ_ONLY" }] };
      const repoRoot = repoFor(seen.filter((u) => u === "/plan").length);
      res.writeHead(200, { connection: "close" }).end(JSON.stringify({ ok: true, capability: "scanRepo", result: { plan, repoRoot } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await body((server.address() as net.AddressInfo).port, seen);
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

test("CLI: a daemon that doesn't name its repo is refused before any step", async () => {
  const root = makeRepo();
  await withFakeDaemon(() => undefined, async (port, seen) => {
    assert.deepEqual(await cli(root, port, ["scan", "."]), { code: 3, out: "", err: `daemon_outdated\n${OUTDATED}\n` });
    assert.deepEqual(seen, ["/plan"]);
    assertNothingRan(root);
  });
});

test("CLI: a daemon swapped for another repo's after the check gets no step", async () => {
  const [a, b] = [makeRepo(), makeRepo()];
  await withFakeDaemon((n) => (n === 1 ? a : b), async (port, seen) => {
    const r = await cli(a, port, ["scan", "."]);
    assert.equal(r.code, 3);
    assert.match(r.err, /^daemon_changed\n.*Nothing ran\./);
    assert.deepEqual(seen, ["/plan", "/plan"]);
    assertNothingRan(a, b);
  });
});
