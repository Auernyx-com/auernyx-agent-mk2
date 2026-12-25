import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "fs";
import * as http from "http";
import * as net from "net";
import * as path from "path";
import { execFileSync, spawn } from "child_process";
import { analyzeDependency } from "../capabilities/analyzeDependency";
import { kennrDesignDiff } from "../capabilities/kennrDesignDiff";
import { kennrDesignDnaSynthesize } from "../capabilities/kennrDesignDnaSynthesize";
import { kennrDesignExtract } from "../capabilities/kennrDesignExtract";
import { skadiLeadScan } from "../capabilities/skadiLeadScan";
import { evidenceFromFileHash, sha256FileHex } from "../core/evidence";
import { getKintsugiPolicy } from "../core/kintsugi/memory";
import { getDaemonAddress } from "../core/daemonClient";
import { clearJudgment } from "../core/provenance";
import { lockHolderAlive } from "../core/server";
import { postToWorker } from "../core/workerRequest";
import { mockFetchSequence } from "./helpers/mockFetch";
import { httpPostJson, httpRequest, makeGitRepoRoot, makeServerRepoRoot, startTestDaemon, validApproval } from "./helpers/testDaemon";

process.setMaxListeners(200);

const CLI = path.join(__dirname, "..", "clients", "cli", "auernyx.js");
const SERVER = path.join(__dirname, "..", "core", "server.js");
const noPipes = process.platform === "win32" && "no named pipes in the file system";

function run(file: string, cwd: string, args: string[], env: Record<string, string>, stopOn?: string) {
  return new Promise<{ code: number | null; out: string }>((resolve, reject) => {
    const clean = { ...process.env };
    for (const k of Object.keys(clean)) if (k.startsWith("AUERNYX_")) delete clean[k];
    const child = spawn(process.execPath, [file, ...args], { cwd, env: { ...clean, ...env }, stdio: ["ignore", "pipe", "pipe"], timeout: 30000 });
    let out = "";
    const take = (c: Buffer) => {
      out += c;
      if (stopOn && out.includes(stopOn)) child.kill();
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, out }));
  });
}

const ledgerText = (root: string) => {
  const file = path.join(root, "logs", "ledger.ndjson");
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
};

// ─── The daemon stays up ─────────────────────────────────────────────────────

test("a page that hits a bad file answers 500 with a reference, logs once a minute, and the daemon keeps running", async () => {
  const root = makeServerRepoRoot();
  const daemon = await startTestDaemon(root, { writeEnabled: true });
  try {
    fs.rmSync(path.join(root, ".auernyx", "receipts"), { recursive: true, force: true });
    fs.writeFileSync(path.join(root, ".auernyx", "receipts"), "not a folder");
    const first = await httpRequest(daemon.port, "GET", "/receipts");
    const second = await httpRequest(daemon.port, "GET", "/receipts");
    assert.equal(first.status, 500);
    assert.match(first.bodyText, /internal_error ref=[0-9a-f-]{36}/);
    assert.ok(!first.bodyText.includes(root), "no local paths in the answer");
    assert.equal(second.bodyText, first.bodyText, "the same error keeps the reference that is in the log");
    assert.equal(ledgerText(root).split("\n").filter((l) => l.includes('"daemon.error"')).length, 1);

    fs.rmSync(path.join(root, "logs", "ledger.ndjson"));
    fs.mkdirSync(path.join(root, "logs", "ledger.ndjson"));
    assert.equal((await httpRequest(daemon.port, "GET", "/ledger")).status, 500);
    assert.equal((await httpRequest(daemon.port, "GET", "/")).status, 200);
  } finally {
    daemon.close();
  }
});

test("a daemon on ::1 answers its own front page", async (t) => {
  const hasIpv6 = await new Promise<boolean>((resolve) => {
    const s = net.createServer().once("error", () => resolve(false)).listen(0, "::1", () => s.close(() => resolve(true)));
  });
  if (!hasIpv6) return t.skip("no ::1 on this machine");
  const port = await new Promise<number>((resolve) => {
    const s = net.createServer().listen(0, "::1", () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
  const child = spawn(process.execPath, [SERVER, "--root", makeServerRepoRoot()], {
    env: { ...process.env, AUERNYX_HOST: "::1", AUERNYX_PORT: String(port) }, stdio: ["ignore", "pipe", "ignore"],
  });
  try {
    await new Promise((resolve) => child.stdout.once("data", resolve));
    const status = await new Promise((resolve, reject) => {
      http.get({ host: "::1", port, path: "/" }, (res) => resolve(res.resume().statusCode)).on("error", reject);
    });
    assert.equal(status, 200);
  } finally {
    child.kill();
  }
});

for (const body of ["null", "[]", "5"]) {
  test(`a request body of ${body} is the caller's mistake: 400`, async () => {
    const daemon = await startTestDaemon(makeServerRepoRoot());
    try {
      for (const route of ["/run", "/plan", "/step"]) {
        const res = await httpRequest(daemon.port, "POST", route, { headers: { "content-type": "application/json" }, body });
        assert.equal(res.status, 400, route);
        assert.equal((res.json as any).error, "body_must_be_a_json_object");
      }
    } finally {
      daemon.close();
    }
  });
}

test("replies that can carry error text need the secret", async () => {
  const daemon = await startTestDaemon(makeServerRepoRoot());
  try {
    assert.equal((await httpRequest(daemon.port, "GET", "/ledger", { noSecret: true })).status, 401);
    for (const route of ["/run", "/plan", "/step"]) {
      const res = await httpRequest(daemon.port, "POST", route, { noSecret: true, headers: { "content-type": "application/json" }, body: "{}" });
      assert.equal(res.status, 401, route);
      assert.deepEqual(res.json, { ok: false, error: "unauthorized" });
    }
  } finally {
    daemon.close();
  }
});

// ─── Evidence ────────────────────────────────────────────────────────────────

test("a pipe given as evidence doesn't hang the daemon and isn't evidence", { skip: noPipes }, async () => {
  const root = makeServerRepoRoot();
  const pipe = path.join(root, "pipe");
  execFileSync("mkfifo", [pipe]);
  // In its own process: before the fix this blocks whoever reads it, tests included.
  const probe = `try { require(${JSON.stringify(path.join(__dirname, "..", "core", "evidence.js"))}).evidenceFromFileHash(${JSON.stringify(pipe)}); } catch (e) { console.log(e.message); }`;
  const out = execFileSync(process.execPath, ["-e", probe], { timeout: 10000, encoding: "utf8" });
  assert.equal(out.trim(), "evidence_not_a_regular_file");
});

test("evidence: a folder and a file over the limit are refused, an ordinary file is hashed", () => {
  const root = makeServerRepoRoot();
  const file = path.join(root, "a.txt");
  fs.writeFileSync(file, "abc");
  assert.equal(evidenceFromFileHash(file).hash, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  assert.throws(() => evidenceFromFileHash(root), /evidence_not_a_regular_file/);
  assert.equal(sha256FileHex(file, 3).length, 64);
  assert.throws(() => sha256FileHex(file, 2), /evidence_file_too_large/);
});

// ─── Settings ────────────────────────────────────────────────────────────────

for (const [name, value] of [["AUERNYX_RATE_MAX", "abc"], ["AUERNYX_RATE_MAX", "0"], ["AUERNYX_RATE_WINDOW_MS", "10s"], ["AUERNYX_MAX_BODY_BYTES", "64k"], ["AUERNYX_PORT", "99999"]]) {
  test(`${name}=${value} stops the daemon from starting and is named`, async () => {
    const root = makeServerRepoRoot();
    const { code, out } = await run(SERVER, root, ["--root", root], { AUERNYX_PORT: "0", [name]: value }, "listening on");
    assert.equal(code, 1, out);
    assert.match(out, new RegExp(`refusing to start: ${name} is "${value}"`));
  });
}

test("an empty AUERNYX_RATE_MAX counts as not set", async () => {
  const saved = process.env.AUERNYX_RATE_MAX;
  const daemon = await startTestDaemon(makeServerRepoRoot(), { rateMax: "" as any });
  try {
    assert.equal(process.env.AUERNYX_RATE_MAX, saved);
    for (let i = 0; i < 3; i++) assert.equal((await httpRequest(daemon.port, "GET", "/config")).status, 200);
  } finally {
    daemon.close();
  }
});

test("a daemon secret without quotes stops the daemon, is never printed, and local commands still work", async () => {
  const root = makeServerRepoRoot();
  fs.writeFileSync(path.join(root, "config", "auernyx.config.json"), JSON.stringify({ daemon: { secret: 12345678 } }));
  const daemon = await run(SERVER, root, ["--root", root], { AUERNYX_PORT: "0" }, "listening on");
  assert.equal(daemon.code, 1, daemon.out);
  assert.match(daemon.out, /refusing to start: daemon\.secret .* Put it in quotes/);
  assert.ok(!daemon.out.includes("12345678"));
  const cli = await run(CLI, root, ["scan", "--no-daemon"], {});
  assert.equal(cli.code, 0, cli.out);
});

test("vscode-policy.json lists exactly the settings no code reads as not_enforced", () => {
  const repo = path.join(__dirname, "..", "..");
  const file = JSON.parse(fs.readFileSync(path.join(repo, "config", "vscode-policy.json"), "utf8"));
  const code = fs.readFileSync(path.join(repo, "core", "runLifecycle.ts"), "utf8");
  const listed: string[] = file.not_enforced;
  for (const [group, value] of Object.entries(file)) {
    if (group === "version" || group === "not_enforced") continue;
    const settings = value && typeof value === "object" && !Array.isArray(value) ? Object.keys(value).map((k) => `${group}.${k}`) : [group];
    for (const setting of settings) {
      assert.equal(!listed.includes(group) && !listed.includes(setting), code.includes(`vscodePolicy.${setting}`), setting);
    }
  }
});

// ─── A running daemon follows the files ──────────────────────────────────────

test("a capability taken off the allowlist stops at once, without a restart", async () => {
  const root = makeServerRepoRoot(["scanRepo", "memoryCheck"]);
  const daemon = await startTestDaemon(root);
  const scan = () => httpPostJson(daemon.port, "/run", { intent: "scan", approval: validApproval });
  try {
    assert.equal((await scan()).status, 200);
    fs.writeFileSync(path.join(root, "config", "allowlist.json"), JSON.stringify({ allowedCapabilities: ["memoryCheck"] }));
    const after = await scan();
    assert.equal(after.status, 422);
    assert.match(after.bodyText, /Policy blocked capability: scanRepo/);
  } finally {
    daemon.close();
  }
});

test("writes turned on while the daemon runs: the runs from then on are in the ledger", async () => {
  const root = makeGitRepoRoot(["scanRepo"]);
  const saved = process.env.AUERNYX_WRITE_ENABLED;
  const daemon = await startTestDaemon(root);
  try {
    delete process.env.AUERNYX_WRITE_ENABLED; // the config decides
    await httpPostJson(daemon.port, "/run", { intent: "scan", approval: validApproval });
    assert.equal(ledgerText(root), "", "writes off: nothing is written");
    const file = path.join(root, "config", "auernyx.config.json");
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), writeEnabled: true }));
    const res = await httpPostJson(daemon.port, "/run", { intent: "scan", approval: validApproval });
    assert.equal(res.status, 200);
    assert.match(ledgerText(root), /"event":"lifecycle\.run"/);
  } finally {
    daemon.close();
    if (saved === undefined) delete process.env.AUERNYX_WRITE_ENABLED;
    else process.env.AUERNYX_WRITE_ENABLED = saved;
  }
});

// Writes come from the config file here, not from the environment.
async function withConfigDaemon(root: string, writeEnabled: boolean, fn: (port: number, setConfig: (on: boolean) => void) => Promise<void>) {
  const file = path.join(root, "config", "auernyx.config.json");
  const setConfig = (on: boolean) => fs.writeFileSync(file, JSON.stringify({ governance: { approverIdentity: "Test Approver" }, writeEnabled: on }));
  const saved = process.env.AUERNYX_WRITE_ENABLED;
  const daemon = await startTestDaemon(root, { writeEnabled });
  delete process.env.AUERNYX_WRITE_ENABLED;
  try {
    await fn(daemon.port, setConfig);
  } finally {
    daemon.close();
    if (saved === undefined) delete process.env.AUERNYX_WRITE_ENABLED;
    else process.env.AUERNYX_WRITE_ENABLED = saved;
  }
}

for (const [what, firstRequest] of [
  ["a ping", (port: number) => httpPostJson(port, "/run", { intent: "ping" })],
  ["a refused web page", (port: number) => httpRequest(port, "GET", "/", { headers: { origin: "https://evil.example" } })],
] as const) {
  test(`writes turned on while the daemon runs: ${what} logged first doesn't read as a deleted seal`, async () => {
    const root = makeGitRepoRoot(["scanRepo"]);
    await withConfigDaemon(root, false, async (port, setConfig) => {
      setConfig(true);
      await firstRequest(port);
      const scan = await httpPostJson(port, "/run", { intent: "scan", approval: validApproval });
      assert.equal(scan.status, 200);
      const judgment = await httpRequest(port, "GET", "/obsidian-judgment");
      assert.deepEqual(judgment.json, { active: false });
      assert.ok(fs.existsSync(path.join(root, ".auernyx", "provenance", "genesis.json")));
    });
  });
}

for (const what of ["deleted", "set to writes off"]) {
  test(`config ${what} while the daemon runs with writes on: its runs are still recorded`, async () => {
    const root = makeGitRepoRoot(["scanRepo"]);
    const file = path.join(root, "config", "auernyx.config.json");
    fs.writeFileSync(file, JSON.stringify({ governance: { approverIdentity: "Test Approver" }, writeEnabled: true }));
    await withConfigDaemon(root, true, async (port, setConfig) => {
      if (what === "deleted") fs.rmSync(file);
      else setConfig(false);
      const count = () => (ledgerText(root).match(/"event":"lifecycle\./g) ?? []).length;
      const before = count();
      await httpPostJson(port, "/run", { intent: "scan", approval: validApproval });
      assert.equal(count(), before + 1);
    });
  });
}

test("a second, different error on the same page still reaches the operator", async () => {
  const root = makeServerRepoRoot();
  const daemon = await startTestDaemon(root, { writeEnabled: true });
  const receipts = path.join(root, ".auernyx", "receipts");
  const stderr: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => void stderr.push(args.join(" "));
  try {
    fs.rmSync(receipts, { recursive: true, force: true });
    fs.writeFileSync(receipts, "not a folder");
    await httpRequest(daemon.port, "GET", "/receipts");
    fs.rmSync(receipts);
    fs.mkdirSync(path.join(receipts, "run1"), { recursive: true });
    const realFs = require("fs"); // the import above can't be changed
    const originalRead = realFs.readdirSync;
    realFs.readdirSync = (p: any, ...rest: any[]) => {
      if (String(p).endsWith("run1")) throw new Error("a different disk error");
      return (originalRead as any)(p, ...rest);
    };
    const bodies: string[] = [];
    try {
      for (let i = 0; i < 2; i++) bodies[i] = (await httpRequest(daemon.port, "GET", "/receipts/run1")).bodyText;
    } finally {
      realFs.readdirSync = originalRead;
    }
    const ref = /ref=([0-9a-f-]{36})/.exec(bodies[0])?.[1];
    assert.ok(ref, bodies[0]);
    assert.equal(bodies[1], bodies[0]);
    assert.equal(stderr.filter((l) => l.includes(ref) && l.includes("a different disk error")).length, 1);
    assert.equal(ledgerText(root).split("\n").filter((l) => l.includes('"daemon.error"')).length, 1);
  } finally {
    console.error = originalError;
    daemon.close();
  }
});

test("an empty AUERNYX_HOST counts as not set: this machine only", async () => {
  const root = makeServerRepoRoot();
  const { out } = await run(SERVER, root, ["--root", root], { AUERNYX_HOST: " ", AUERNYX_PORT: "0", AUERNYX_SECRET: "s" }, "listening on");
  assert.match(out, /listening on http:\/\/127\.0\.0\.1:/);
  const saved = process.env.AUERNYX_HOST;
  process.env.AUERNYX_HOST = "";
  try {
    fs.writeFileSync(path.join(root, "config", "auernyx.config.json"), JSON.stringify({ daemon: { host: "" } }));
    assert.equal(getDaemonAddress(root).host, "127.0.0.1");
  } finally {
    if (saved === undefined) delete process.env.AUERNYX_HOST;
    else process.env.AUERNYX_HOST = saved;
  }
});

test("a name no capability has is reported by the capabilities list, not a crash", async () => {
  const daemon = await startTestDaemon(makeServerRepoRoot(["scanRepo", "scanRepoo", "constructor"]));
  try {
    const res = await httpPostJson(daemon.port, "/run", { intent: "capabilities" });
    assert.equal(res.status, 200);
    assert.deepEqual((res.json as any).result.capabilities.map((c: any) => c.name), ["scanRepo"]);
    assert.deepEqual((res.json as any).result.unknownInAllowlist, ["scanRepoo", "constructor"]);
  } finally {
    daemon.close();
  }
});

test("a daemon run by another user counts as running", { skip: process.getuid === undefined || process.getuid() === 0 }, () => {
  const me = process.getuid!();
  assert.equal(lockHolderAlive(1, 0), true, "their process, their lock");
  assert.equal(lockHolderAlive(1, me), false, "our lock: our daemon is gone and its number was reused");
  assert.equal(lockHolderAlive(process.pid, me), true);
  assert.equal(lockHolderAlive(2 ** 30, 0), false, "no such process");
});

test("judgment.cleared is logged only when there was a judgment to clear", () => {
  const root = makeServerRepoRoot();
  const dir = path.join(root, ".auernyx", "provenance");
  fs.mkdirSync(dir, { recursive: true });
  const count = () => {
    const log = path.join(dir, "audit.ndjson");
    return fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("judgment.cleared").length - 1 : 0;
  };
  clearJudgment(root);
  assert.equal(count(), 0);
  fs.writeFileSync(path.join(dir, "judgment.json"), "{}");
  clearJudgment(root);
  assert.equal(count(), 1);
});

// ─── Calls to other servers ──────────────────────────────────────────────────

test("a worker that stops halfway through its answer is given up on", async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.write('{"half":');
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/`;
    await assert.rejects(postToWorker("Kennr", url, {}, 200), /Kennr worker did not answer within 0\.2 s\. It may still have done the work/);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("every Kennr and Skadi call has a time limit", async () => {
  const mock = mockFetchSequence(Array.from({ length: 4 }, () => ({ ok: true, status: 200, body: {} })));
  const ctx = { repoRoot: "/fake", sessionId: "s" } as any;
  try {
    await kennrDesignExtract(ctx, { url: "https://example.com" });
    await kennrDesignDnaSynthesize(ctx, { extraction_ids: ["a", "b"] });
    await kennrDesignDiff(ctx, { dna_a_id: "a", dna_b_id: "b" });
    await skadiLeadScan(ctx, { market: 0 });
    assert.equal(mock.calls.length, 4);
    for (const call of mock.calls) assert.ok(call.init?.signal instanceof AbortSignal, call.url);
  } finally {
    mock.restore();
  }
});

test("saved advisories are looked up again after 15 minutes", async () => {
  const name = "mk2-cache-age-test";
  const packument = { ok: true, status: 200, body: { name, versions: { "1.0.1": {} }, time: { "1.0.1": "2020-01-01T00:00:00Z" } } };
  const clean = { ok: true, status: 200, body: {} };
  const bad = { ok: true, status: 200, body: { [name]: [{ ghsa_id: "GHSA-new", severity: "high", title: "t" }] } };
  const mock = mockFetchSequence([packument, clean, clean, packument, clean, bad]);
  const realNow = Date.now;
  const analyze = () => analyzeDependency({} as any, { packageName: name, oldVersion: "1.0.0", newVersion: "1.0.1", ecosystem: "npm" });
  try {
    assert.equal((await analyze()).recommendation, "approve");
    await analyze();
    assert.equal(mock.calls.length, 3, "within 15 minutes nothing is fetched again");
    Date.now = () => realNow() + 15 * 60_000;
    assert.equal((await analyze()).recommendation, "reject");
  } finally {
    Date.now = realNow;
    mock.restore();
  }
});

// ─── Typed APPLY in the CLI ──────────────────────────────────────────────────

const applyFlags = ["--reason", "test", "--identity", "Test Approver", "--apply"];

for (const via of ["locally", "through the daemon"]) {
  test(`${via}: high-risk commands and propose apply need APPLY typed; ordinary writes and enter-failed-closed don't`, async () => {
    const root = makeGitRepoRoot(["baselinePre", "governanceUnlock", "proposeFixes"]);
    const daemon = via === "locally" ? undefined : await startTestDaemon(root, { writeEnabled: true });
    const env = { AUERNYX_WRITE_ENABLED: "1", AUERNYX_HOST: "127.0.0.1", AUERNYX_PORT: String(daemon?.port ?? 1) };
    const cli = (...args: string[]) => run(CLI, root, [...args, ...(daemon ? [] : ["--no-daemon"])], env);
    try {
      for (const command of [["governance", "unlock"], ["propose", "apply", "enable-riskTolerance-controlled"]]) {
        const refused = await cli(...command, ...applyFlags);
        assert.equal(refused.code, 4, refused.out);
        assert.match(refused.out, /needs APPLY typed.*--confirm APPLY\. Nothing ran/);
        assert.equal((await cli(...command, ...applyFlags, "--confirm", "apply")).code, 4);
      }
      assert.equal(getKintsugiPolicy(root).riskTolerance, "WITHIN_TOLERANCE");

      const typed = await cli("propose", "apply", "enable-riskTolerance-controlled", ...applyFlags, "--confirm", "APPLY");
      assert.equal(typed.code, 0, typed.out);
      assert.equal(getKintsugiPolicy(root).riskTolerance, "CONTROLLED");
      const ordinary = await cli("baseline", "pre", ...applyFlags);
      assert.equal(ordinary.code, 0, ordinary.out);
      // baseline pre left its snapshot in the working tree.
      const tighten = await cli("propose", "apply", "enter-failed-closed", ...applyFlags, "--allow-dirty");
      assert.equal(tighten.code, 0, tighten.out);
      assert.equal(getKintsugiPolicy(root).riskTolerance, "FAILED_CLOSED");
    } finally {
      daemon?.close();
    }
  });
}
