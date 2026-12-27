import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "fs";
import fsModule from "fs";
import * as path from "path";
import { readGovernanceLock } from "../core/governanceLock";
import { Ledger } from "../core/ledger";
import { ensureGenesisRecord } from "../core/provenance";
import { approvalFor, ELEVATE, numberFor, run, setUp, signFor, stop } from "./helpers/signedRun";
import { httpPostJson, httpRequest, makeGitRepoRoot, startTestDaemon } from "./helpers/testDaemon";

// The lock comes on with the next ledger entry, which is written after a command. The first
// command after lines were cut off must be refused as well.

const ledger = (root: string) => path.join(root, "logs", "ledger.ndjson");
const read = (root: string) => fs.readFileSync(ledger(root), "utf8");
const cut = (root: string) => fs.writeFileSync(ledger(root), read(root).trimEnd().split("\n").slice(0, -1).join("\n") + "\n");
const policy = (root: string) => {
  const file = path.join(root, ".auernyx", "kintsugi", "policy", "active.policy.json");
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")).riskTolerance : undefined;
};

async function withDaemon(options: { sealed?: boolean; writeEnabled?: boolean }, body: (root: string, send: (intent: string, input?: unknown) => Promise<{ status: number; bodyText: string }>, port: number) => Promise<void>) {
  const root = makeGitRepoRoot(["scanRepo", "memoryCheck", "proposeFixes", "governanceUnlock"]);
  if (options.sealed !== false) ensureGenesisRecord(root, { writeEnabled: true });
  // More than one line, so a cut never empties the ledger: that has its own check.
  if (options.sealed !== false) for (let i = 0; i < 3; i++) new Ledger(root).append("s", "earlier", { i });
  const daemon = await startTestDaemon(root, { writeEnabled: options.writeEnabled ?? true });
  try {
    await body(root, (intent, input) => httpPostJson(daemon.port, "/run", { intent, input, stepApprovals: [approvalFor()] }), daemon.port);
  } finally {
    stop(daemon);
  }
}

test("a running daemon refuses the first command after a cut, and unlock is the way out", () => withDaemon({}, async (root, send) => {
  const before = policy(root);
  cut(root);
  assert.equal(readGovernanceLock(root).locked, false);
  const first = await send("propose fixes", ELEVATE);
  assert.equal(first.status, 422, first.bodyText);
  assert.match(first.bodyText, /REFUSE_SYSTEM_LOCKED.*end of the ledger is missing.*governanceUnlock/);
  assert.equal(policy(root), before, "nothing ran");
  assert.equal(readGovernanceLock(root).locked, true, "the refusal's entry turns the lock on");
  assert.match(read(root), /"event":"ledger.restarted"/);

  assert.equal((await send("governance unlock")).status, 200);
  const again = await send("propose fixes", ELEVATE);
  assert.equal(again.status, 200, again.bodyText);
  assert.equal(policy(root), "CONTROLLED");
}));

for (const intent of ["governance unlock", "memory"]) {
  test(`${intent} still runs as the first command after a cut`, () => withDaemon({}, async (root, send) => {
    cut(root);
    const answer = await send(intent);
    assert.equal(answer.status, 200, answer.bodyText);
    assert.equal(readGovernanceLock(root).locked, intent === "memory");
  }));
}

test("a signed command is refused as the first one after a cut", { skip: process.platform !== "linux" }, async () => {
  const s = setUp();
  const { plan, number } = numberFor(s, "propose fixes", ELEVATE);
  const approval = signFor(s.root, plan, number, s.keys.key);
  const before = policy(s.root);
  cut(s.root);
  const result = await run(s, "propose fixes", ELEVATE, approval);
  assert.equal(result.ok, false);
  assert.equal(policy(s.root), before, "nothing ran");
  assert.doesNotMatch(read(s.root), /"event":"approval.signed"/);
  assert.equal(readGovernanceLock(s.root).locked, true);
});

test("with writes off a cut refuses every other command, and /health says so", () => withDaemon({ writeEnabled: false }, async (root, send, port) => {
  assert.equal((await send("scan")).status, 200);
  assert.equal((await httpRequest(port, "GET", "/health")).status, 200);
  cut(root);
  for (let i = 0; i < 2; i++) assert.equal((await send("scan")).status, 422);
  const { trunk } = ((await httpRequest(port, "GET", "/health/detail")).json as any).tree;
  assert.deepEqual([trunk.tolerance, trunk.locked], ["OUT_OF_TOLERANCE", true]);
  assert.match(trunk.reason, /end of the ledger is missing/);
  assert.equal((await send("memory")).status, 200);
}));

test("half a line left by a crash doesn't stop the next command", () => withDaemon({}, async (root, send) => {
  fs.appendFileSync(ledger(root), '{"ts":"2026-12-');
  const answer = await send("scan");
  assert.equal(answer.status, 200, answer.bodyText);
  assert.equal(readGovernanceLock(root).locked, false);
}));

test("a tip that can't be read for a moment doesn't stop a command", (t) => withDaemon({}, async (root, send) => {
  t.mock.method(console, "warn", () => undefined);
  const real = fsModule.readFileSync;
  t.mock.method(fsModule, "readFileSync", ((file: any, ...rest: any[]) => {
    if (file === path.join(root, ".auernyx", "ledger-tip.json")) throw Object.assign(new Error("busy"), { code: "EBUSY" });
    return (real as any)(file, ...rest);
  }) as typeof real);
  assert.equal((await send("scan")).status, 200);
  assert.equal(readGovernanceLock(root).locked, false);
}));

test("an install that was never sealed has no lock, so a cut stops nothing", () => withDaemon({ sealed: false, writeEnabled: false }, async (root, send) => {
  const tip = path.join(root, ".auernyx", "ledger-tip.json");
  fs.mkdirSync(path.dirname(tip), { recursive: true });
  fs.writeFileSync(tip, JSON.stringify({ lastHash: "a".repeat(64) }));
  assert.equal((await send("scan")).status, 200);
}));
