import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "fs";
import * as path from "path";
import { runLifecycle } from "../core/runLifecycle";
import { createRouter } from "../core/router";
import { createPolicy } from "../core/policy";
import { verifyReceiptHash } from "../core/receiptHash";
import { Ledger } from "../core/ledger";
import { makeGitRepoRoot } from "./helpers/testDaemon";

// "Receipts are mandatory": a run must never act, or report success, without
// its receipt. Failures are made by putting a file where a folder belongs or
// a folder where a file belongs, so they also fail when tests run as root.

const approval = {
  approvedBy: "human" as const,
  at: new Date().toISOString(),
  reason: "test",
  identity: "Test Approver",
  apply: true,
  confirm: "APPLY",
  acknowledgedRollbackPointIds: ["rb-1"],
};
const bothSteps = [
  { ...approval, stepId: "step-1" },
  { ...approval, stepId: "step-2" },
] as any;

function setup(during: { preview?: (runDir: string) => void; apply?: (runDir: string) => void } = {}) {
  const repoRoot = makeGitRepoRoot(["scanRepo", "searchDocPreview", "searchDocApply"]);
  const config = path.join(repoRoot, "config", "auernyx.config.json");
  fs.writeFileSync(config, JSON.stringify({ governance: { approverIdentity: "Test Approver" }, writeEnabled: true }));
  const ran: string[] = [];
  const receipts = path.join(repoRoot, ".auernyx", "receipts");
  const runDir = () => path.join(receipts, fs.readdirSync(receipts)[0]);
  const router = createRouter(createPolicy(repoRoot), {
    scanRepo: async () => { ran.push("scanRepo"); return { ok: true }; },
    searchDocPreview: async () => { ran.push("searchDocPreview"); during.preview?.(runDir()); return { mode: "preview" }; },
    searchDocApply: async () => { ran.push("searchDocApply"); during.apply?.(runDir()); return { mode: "applied" }; },
  } as any);
  const ledger = new Ledger(repoRoot, { writeEnabled: true });
  const run = (intent: string, stepApprovals: any[] = []) =>
    runLifecycle({
      router,
      ctx: { repoRoot, sessionId: "test-session", ledger },
      intent,
      // The config edit above is uncommitted on purpose; it isn't under test.
      stepApprovals: stepApprovals.map((a) => ({ ...a, allowDirty: true })),
    });
  const ledgerEvents = () =>
    fs.readFileSync(path.join(repoRoot, "logs", "ledger.ndjson"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  return { repoRoot, receipts, runDir, ran, run, ledgerEvents };
}

function blockReceiptFolder(repoRoot: string) {
  fs.mkdirSync(path.join(repoRoot, ".auernyx"), { recursive: true });
  fs.writeFileSync(path.join(repoRoot, ".auernyx", "receipts"), "not a folder");
}

const block = (name: string) => (runDir: string) => fs.mkdirSync(path.join(runDir, name));

test("control: the same write run succeeds with a full receipt when the disk is healthy", async () => {
  const s = setup();
  const r = await s.run("search doc apply", bothSteps);
  assert.equal(r.ok, true);
  assert.equal(r.receiptFailure, undefined);
  assert.deepEqual(s.ran, ["searchDocPreview", "searchDocApply"]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.runDir(), "final.json"), "utf8")).ok, true);
});

for (const [label, intent, approvals] of [
  ["read-only run", "scan repo", [bothSteps[0]]],
  ["write run", "search doc apply", bothSteps],
  ["unarmed preview", "search doc apply", []],
  ["illegitimate request", "get me their password", []],
] as const) {
  test(`no receipt folder: ${label} is refused before any step runs`, async () => {
    const s = setup();
    blockReceiptFolder(s.repoRoot);
    const r = await s.run(intent, approvals as any);

    assert.equal(r.ok, false);
    assert.equal(r.refusal?.code, "REFUSE_AUDIT_WEAKENING");
    assert.match(r.refusal!.reason, /^receipt_unavailable:\w+; no steps run$/);
    assert.deepEqual(s.ran, []);
    assert.equal(r.receipt, undefined);
    // Refused before the provenance check wrote anything.
    assert.equal(fs.existsSync(path.join(s.repoRoot, ".auernyx", "provenance")), false);

    const entry = s.ledgerEvents().find((e) => e.event === "lifecycle.receipt_failed");
    assert.equal(entry?.data.refusal.code, "REFUSE_AUDIT_WEAKENING");
  });
}

test("a receipt that breaks during step 1 stops step 2 from running", async () => {
  const s = setup({ preview: (dir) => { fs.rmSync(path.join(dir, "toolcalls.ndjson")); block("toolcalls.ndjson")(dir); } });
  const r = await s.run("search doc apply", bothSteps);

  assert.deepEqual(s.ran, ["searchDocPreview"]);
  assert.equal(r.ok, false);
  assert.equal(r.refusal?.code, "REFUSE_AUDIT_WEAKENING");
  assert.equal(r.refusal?.reason, "receipt_incomplete:toolcalls.ndjson:EISDIR; steps already run: step-1; changes not undone");
  assert.equal((r.result as any[]).length, 1);
});

test("a write that fails after the last step reports a refusal, the steps run and their outputs", async () => {
  const s = setup({ apply: block("outputs.json") });
  const r = await s.run("search doc apply", bothSteps);

  assert.equal(r.ok, false);
  assert.equal(r.refusal?.code, "REFUSE_AUDIT_WEAKENING");
  assert.equal(r.refusal?.reason, "receipt_incomplete:outputs.json:EISDIR; steps already run: step-1,step-2; changes not undone");
  assert.equal((r.result as any[]).length, 2);
  // The receipt on disk must not say OK either.
  const final = JSON.parse(fs.readFileSync(path.join(s.runDir(), "final.json"), "utf8"));
  assert.equal(final.ok, false);
  assert.deepEqual(final.refusal, r.refusal);
  const governance = JSON.parse(fs.readFileSync(path.join(s.runDir(), "governance.json"), "utf8"));
  assert.equal(governance.decision_code, "REFUSE_AUDIT_WEAKENING");
  assert.equal(governance.message, r.refusal?.reason);
  assert.equal(verifyReceiptHash(governance).status, "VALID");
});

test("a failure in finalize() itself, after final.json said OK, is still a refusal", async () => {
  const s = setup({ apply: block("events.ndjson.sha256") });
  const r = await s.run("search doc apply", bothSteps);
  assert.equal(r.ok, false);
  assert.match(r.refusal!.reason, /^receipt_incomplete:events\.ndjson\.sha256:EISDIR;/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.runDir(), "final.json"), "utf8")).ok, false);
});

test("a step that fails on its own keeps its own refusal, with the receipt failure added", async () => {
  const s = setup({ apply: (dir) => { block("outputs.json")(dir); throw new Error("write_disabled"); } });
  const r = await s.run("search doc apply", bothSteps);
  assert.equal(r.refusal?.code, "REFUSE_WRITE_GATE_MISSING");
  assert.equal(
    r.refusal?.reason,
    "write_disabled; receipt_incomplete:outputs.json:EISDIR; steps already run: step-1; step failed partway: step-2; changes not undone"
  );
});
