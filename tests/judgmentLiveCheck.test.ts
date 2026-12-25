import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "fs";
import * as path from "path";
import { execFileSync } from "child_process";
import { httpRequest, makeGitRepoRoot, startTestDaemon } from "./helpers/testDaemon";
import { runLifecycle } from "../core/runLifecycle";
import { createRouter } from "../core/router";
import { createPolicy } from "../core/policy";
import { activateJudgment, ensureGenesisRecord, isJudgmentActive, judgmentInForce, verifyProvenance } from "../core/provenance";
import { mondaySystemStatus } from "../capabilities/mondaySystemStatus";

process.setMaxListeners(200);

// Judgment used to be only a marker file: when the seal no longer matched and
// that file could not be written, the failure was swallowed and writes ran.
// The seal itself now decides; the marker is a record of it.

const CONFIG = ["config", "auernyx.config.json"];

function sealedRepo(): string {
  const repoRoot = makeGitRepoRoot(["baselinePre", "memoryCheck"]);
  assert.equal(ensureGenesisRecord(repoRoot, { writeEnabled: true }).created, true);
  assert.equal(verifyProvenance(repoRoot).ok, true);
  return repoRoot;
}

function editConfigAndCommit(repoRoot: string) {
  const file = path.join(repoRoot, ...CONFIG);
  const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
  fs.writeFileSync(file, JSON.stringify({ ...cfg, note: "edited after sealing" }));
  execFileSync("git", ["commit", "-qam", "edit config"], { cwd: repoRoot });
}

// A folder where the marker file belongs: it can't be written or read.
function blockMarker(repoRoot: string) {
  fs.mkdirSync(path.join(repoRoot, ".auernyx", "provenance", "judgment.json"), { recursive: true });
}

function routerFor(repoRoot: string, onRun: () => void) {
  const fns = new Proxy({}, { get: () => async () => { onRun(); return { ok: true }; } }) as any;
  return createRouter(createPolicy(repoRoot), fns);
}

async function runBaselinePre(repoRoot: string) {
  const saved = process.env.AUERNYX_WRITE_ENABLED;
  process.env.AUERNYX_WRITE_ENABLED = "1";
  let ran = 0;
  try {
    const approval = {
      approvedBy: "human", at: new Date().toISOString(), reason: "test",
      identity: "Test Approver", apply: true, confirm: "APPLY", acknowledgedRollbackPointIds: ["rb-1"],
    } as any;
    const result = await runLifecycle({
      router: routerFor(repoRoot, () => ran++),
      ctx: { repoRoot, sessionId: "t", ledger: { append: () => undefined } as any },
      intent: "baseline pre",
      approval,
      stepApprovals: [{ ...approval, stepId: "step-1" }] as any,
    });
    return { result, ran };
  } finally {
    if (saved === undefined) delete process.env.AUERNYX_WRITE_ENABLED;
    else process.env.AUERNYX_WRITE_ENABLED = saved;
  }
}

test("control: baseline pre runs on a sealed install whose config still matches", async () => {
  const { result, ran } = await runBaselinePre(sealedRepo());
  assert.equal(result.ok, true, JSON.stringify(result.refusal));
  assert.equal(ran, 1);
});

test("a config that no longer matches the seal refuses writes even when judgment.json can't be written", async () => {
  const repoRoot = sealedRepo();
  editConfigAndCommit(repoRoot);
  blockMarker(repoRoot);
  const { result, ran } = await runBaselinePre(repoRoot);
  assert.equal(ran, 0, "the write must not run");
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.refusal), /obsidian_judgment/);
});

test("the failed marker write is recorded in the receipt", async () => {
  const repoRoot = sealedRepo();
  editConfigAndCommit(repoRoot);
  blockMarker(repoRoot);
  const { result } = await runBaselinePre(repoRoot);
  const dir = result.receipt!.dirPath;
  const all = fs.readdirSync(dir).filter((f) => fs.statSync(path.join(dir, f)).isFile())
    .map((f) => fs.readFileSync(path.join(dir, f), "utf8")).join("\n");
  assert.match(all, /judgment\.write_failed/);
});

test("an install that could not be sealed at all refuses writes too", async () => {
  const repoRoot = makeGitRepoRoot(["baselinePre", "memoryCheck"]);
  // A file where the folder belongs: neither genesis nor the marker can be written.
  fs.mkdirSync(path.join(repoRoot, ".auernyx"), { recursive: true });
  fs.writeFileSync(path.join(repoRoot, ".auernyx", "provenance"), "not a folder");
  const { result, ran } = await runBaselinePre(repoRoot);
  assert.equal(ran, 0);
  assert.equal(result.ok, false);
});

test("activateJudgment says whether the marker was written", () => {
  const repoRoot = sealedRepo();
  editConfigAndCommit(repoRoot);
  const prov = verifyProvenance(repoRoot);
  assert.equal(prov.ok, false);
  assert.equal((activateJudgment(repoRoot, prov as any) as any).written, true);
  fs.rmSync(path.join(repoRoot, ".auernyx", "provenance", "judgment.json"));
  blockMarker(repoRoot);
  const failed = activateJudgment(repoRoot, prov as any) as any;
  assert.equal(failed.written, false);
  assert.ok(failed.error);
});

test("/health and /obsidian-judgment report it even when judgment.json can't be written", async () => {
  const repoRoot = sealedRepo();
  editConfigAndCommit(repoRoot);
  blockMarker(repoRoot);
  const daemon = await startTestDaemon(repoRoot);
  try {
    const health = await httpRequest(daemon.port, "GET", "/health");
    assert.equal((health.json as any).tree.root, "OUT_OF_TOLERANCE");
    const j = await httpRequest(daemon.port, "GET", "/obsidian-judgment");
    assert.equal((j.json as any).active, true);
  } finally {
    daemon.close();
  }
});

test("status reports agree with the router on an install that could not be sealed", async () => {
  const repoRoot = makeGitRepoRoot(["baselinePre", "memoryCheck"]);
  assert.equal(isJudgmentActive(repoRoot), false, "a fresh, never-run install is not under Judgment");
  fs.mkdirSync(path.join(repoRoot, ".auernyx"), { recursive: true });
  fs.writeFileSync(path.join(repoRoot, ".auernyx", "provenance"), "not a folder");
  assert.equal(isJudgmentActive(repoRoot), true);
  const status = (await mondaySystemStatus({ repoRoot, sessionId: "t" } as any)) as any;
  assert.ok(status.alerts.includes("OBSIDIAN_JUDGMENT"));
});

test("an active marker with its failure missing still refuses writes, and can still be shown", async () => {
  const repoRoot = sealedRepo();
  fs.writeFileSync(path.join(repoRoot, ".auernyx", "provenance", "judgment.json"), '{"active":true}');
  assert.ok(judgmentInForce(repoRoot));
  const status = (await mondaySystemStatus({ repoRoot, sessionId: "t" } as any)) as any;
  assert.ok(status.alerts.includes("OBSIDIAN_JUDGMENT"));
});
