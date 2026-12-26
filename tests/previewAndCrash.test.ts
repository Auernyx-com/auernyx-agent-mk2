import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { scanRepo } from "../capabilities/scanRepo";
import { skjoldrFirewallRestoreBaseline } from "../capabilities/skjoldrFirewallRestoreBaseline";
import { tryRunViaDaemon } from "../core/daemonClient";
import { makeMfr, recordFailure } from "../core/kintsugi/memory";
import { createPolicy } from "../core/policy";
import { ensureGenesisRecord } from "../core/provenance";
import { verifyReceiptHash } from "../core/receiptHash";
import { createRouter } from "../core/router";
import { runLifecycle } from "../core/runLifecycle";
import { createCore } from "../core/server";
import { makeGitRepoRoot, startTestDaemon } from "./helpers/testDaemon";

const CAPS = ["memoryCheck", "scanRepo", "baselinePre", "searchDocPreview", "searchDocApply"];
const approval = { approvedBy: "human" as const, at: new Date().toISOString(), reason: "test", identity: "Test Approver" };
const ARMED = { apply: true, confirm: "APPLY", allowDirty: true, acknowledgedRollbackPointIds: ["rb-1"] };
const GOOD = { docPath: "docs/a.md" };
const BAD = { docPath: "../a.md" };

function setup(t: any): string {
  const saved = process.env.AUERNYX_WRITE_ENABLED;
  process.env.AUERNYX_WRITE_ENABLED = "1";
  t.after(() => {
    if (saved === undefined) delete process.env.AUERNYX_WRITE_ENABLED;
    else process.env.AUERNYX_WRITE_ENABLED = saved;
  });
  const root = makeGitRepoRoot(CAPS);
  ensureGenesisRecord(root, { writeEnabled: true });
  return root;
}

const readReceipt = (dir: string, file: string) => JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
const searchDoc = (root: string) => path.join(root, "docs", "SEARCH.md");

async function search(root: string, intent: string, input: unknown, step1?: object, step2?: object) {
  const stepApprovals = [step1 && { ...approval, ...step1, stepId: "step-1" }, step2 && { ...approval, ...step2, stepId: "step-2" }].filter(Boolean) as any[];
  const core = createCore(root);
  return await runLifecycle({ router: core.router, ctx: { repoRoot: root, sessionId: "t" }, intent, input, stepApprovals }) as any;
}

for (const [name, intent, step2] of [
  ["search doc preview", "search doc preview", {}],
  ["search doc apply, not armed", "search doc apply", {}],
  ["only step 2 armed", "search doc apply", ARMED],
] as Array<[string, string, object]>) {
  test(`${name}: the preview step runs, the write doesn't`, async (t) => {
    const root = setup(t);
    const r = await search(root, intent, GOOD, {}, step2);
    assert.equal(r.ok, true);
    assert.equal(r.capability, "searchDocPreview");
    assert.deepEqual(r.result.map((o: any) => o.stepId), ["step-1"]);
    assert.deepEqual(r.result[0].output.diff.added, ["- docs/a.md"]);
    assert.equal(fs.existsSync(searchDoc(root)), false);
    const final = readReceipt(r.receipt.dirPath, "final.json");
    assert.deepEqual([final.decision_code, final.steps], ["OK_PREVIEW_ONLY", ["step-1"]]);
    assert.match(fs.readFileSync(path.join(r.receipt.dirPath, "events.ndjson"), "utf8"), /"notRun":\["step-2"\]/);
    assert.equal(verifyReceiptHash(readReceipt(r.receipt.dirPath, "governance.json")).status, "VALID");
  });
}

test("a preview with a bad path fails, and one without an approval is refused", async (t) => {
  const root = setup(t);
  assert.deepEqual((await search(root, "search doc preview", BAD, {}, {})).refusal, { code: "COMMAND_FAILED", reason: "invalid_doc_path" });
  const none = await search(root, "search doc preview", GOOD);
  assert.deepEqual([none.ok, none.refusal.code, none.missingStepIds], [false, "REFUSE_WRITE_GATE_MISSING", ["step-1"]]);
});

test("an armed run still runs both steps, and still needs both approvals", async (t) => {
  const root = setup(t);
  const partial = await search(root, "search doc apply", GOOD, ARMED);
  assert.deepEqual([partial.ok, partial.missingStepIds], [false, ["step-2"]]);
  assert.equal(fs.existsSync(searchDoc(root)), false);
  const both = await search(root, "search doc apply", GOOD, ARMED, ARMED);
  assert.deepEqual([both.ok, both.capability, both.result.length], [true, "searchDocApply", 2]);
  assert.equal(fs.existsSync(searchDoc(root)), true);
});

test("through the daemon, the answer to a preview is the preview", async (t) => {
  const root = setup(t);
  const daemon = await startTestDaemon(root, { writeEnabled: true });
  const savedPort = process.env.AUERNYX_PORT;
  process.env.AUERNYX_PORT = String(daemon.port);
  t.after(() => {
    if (savedPort === undefined) delete process.env.AUERNYX_PORT;
    else process.env.AUERNYX_PORT = savedPort;
    daemon.close();
  });
  for (const intent of ["search doc preview", "search doc apply"]) {
    const r = await tryRunViaDaemon({ repoRoot: root }, intent, GOOD, approval) as any;
    assert.deepEqual([r.ok, r.capability], [true, "searchDocPreview"]);
    assert.deepEqual(r.result.outputs[0].output.diff.added, ["- docs/a.md"]);
  }
  assert.equal(fs.existsSync(searchDoc(root)), false);
  const bad = await tryRunViaDaemon({ repoRoot: root }, "search doc preview", BAD, approval) as any;
  assert.deepEqual([bad.ok, bad.error, bad.reason], [false, "COMMAND_FAILED", "invalid_doc_path"]);
});

async function runOne(root: string, intent: string, capabilities: Record<string, unknown>, input?: unknown) {
  const r = await runLifecycle({
    router: createRouter(createPolicy(root), capabilities as any), ctx: { repoRoot: root, sessionId: "t" }, intent, input,
    stepApprovals: [{ ...approval, ...ARMED, stepId: "step-1" } as any],
  });
  const dir = r.receipt!.dirPath;
  return { r, dir, final: readReceipt(dir, "final.json") };
}

const receiptDir = (root: string) => {
  const base = path.join(root, ".auernyx", "receipts");
  return path.join(base, fs.readdirSync(base)[0]);
};

test("a crash is COMMAND_FAILED, and still not ok", async (t) => {
  const root = setup(t);
  const { r, dir, final } = await runOne(root, "baseline pre", { baselinePre: async () => { throw new Error("something broke"); } });
  assert.equal(r.ok, false);
  assert.deepEqual(r.refusal, { code: "COMMAND_FAILED", reason: "something broke" });
  assert.deepEqual(r.writesStarted, ["step-1"]);
  assert.deepEqual([final.ok, final.status, final.decision_code], [false, "FAILED", "COMMAND_FAILED"]);
  const governance = readReceipt(dir, "governance.json");
  assert.equal(governance.decision_code, "COMMAND_FAILED");
  assert.equal(verifyReceiptHash(governance).status, "VALID");
});

test("a crash with a broken receipt is an audit problem, and says both", async (t) => {
  // The last one breaks after governance.json was written.
  for (const file of ["outputs.json", "events.ndjson.sha256"]) {
    const root = setup(t);
    const { r, dir, final } = await runOne(root, "memory", { memoryCheck: async () => {
      fs.mkdirSync(path.join(receiptDir(root), file));
      throw new Error("something broke");
    } });
    assert.equal(r.refusal!.code, "REFUSE_AUDIT_WEAKENING");
    assert.ok(r.refusal!.reason.startsWith(`something broke; receipt_incomplete:${file}:`), r.refusal!.reason);
    assert.equal(final.status, "REFUSED");
    const governance = path.join(dir, "governance.json");
    if (file !== "outputs.json" || fs.existsSync(governance)) {
      const record = readReceipt(dir, "governance.json");
      assert.equal(record.decision_code, "REFUSE_AUDIT_WEAKENING");
      assert.equal(verifyReceiptHash(record).status, "VALID");
    }
  }
});

const record = (root: string) => recordFailure(root, {
  ...makeMfr({
    system: "t", failure_type: "logic", trigger: "t", inputs_snapshot: "s", pre_state: "a", post_state: "b",
    recovery_action: "none", authorized_by: "t",
  }),
  severity: "LOW", normalized_error_code: "T",
});

test("a guard that stops a command, or an unsaved audit record, stays a refusal", async (t) => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "mk2-outside-"));
  const pinned = path.join(outside, "baseline.json");
  fs.writeFileSync(pinned, "changed");
  const cases: Array<[string, (root: string) => Promise<any>, RegExp]> = [
    ["scan outside the repo", (root) => runOne(root, "scan", { scanRepo }, { targetDir: outside }), /^scan_root_not_allowed$/],
    ["a changed firewall baseline", (root) => {
      const cfg = path.join(root, "config", "auernyx.config.json");
      fs.writeFileSync(cfg, JSON.stringify({ ...JSON.parse(fs.readFileSync(cfg, "utf8")), addons: { skjoldrFirewall: { enabled: true, command: process.execPath, json: true } } }));
      return runOne(root, "scan", { scanRepo: (ctx: any) => skjoldrFirewallRestoreBaseline(ctx, { baselineSnapshotPath: pinned, baselineSnapshotHash: "0".repeat(64) }) });
    }, /^Baseline verification failed: hash mismatch/],
    ["records folder blocked", (root) => {
      const kintsugi = path.join(root, ".auernyx", "kintsugi", "ledger");
      return runOne(root, "scan", { scanRepo: () => {
        fs.rmSync(kintsugi, { recursive: true, force: true });
        fs.writeFileSync(kintsugi, "not a folder");
        return record(root);
      } });
    }, /ENOTDIR|EEXIST/],
  ];
  for (const [name, go, reason] of cases) {
    const { r, final } = await go(setup(t));
    assert.equal(r.refusal.code, "REFUSE_AUDIT_WEAKENING", `${name}: ${r.refusal.reason}`);
    assert.match(r.refusal.reason, reason);
    assert.equal(final.status, "REFUSED");
  }
});

test("a single approval covers the preview, never the write", async (t) => {
  const root = setup(t);
  const go = (a: object) => {
    const core = createCore(root);
    return runLifecycle({ router: core.router, ctx: { repoRoot: root, sessionId: "t" }, intent: "search doc apply", input: GOOD, approval: { ...approval, ...a } as any });
  };
  const preview = await go({}) as any;
  assert.deepEqual([preview.ok, preview.result.length, preview.capability], [true, 1, "searchDocPreview"]);
  assert.equal((await go(ARMED)).ok, false);
  assert.equal(fs.existsSync(searchDoc(root)), false);
});

test("the Kotlin verifier has the same codes", () => {
  const read = (p: string) => fs.readFileSync(path.join(process.cwd(), p), "utf8");
  const ts = read("core/runLifecycle.ts").match(/type DecisionCode[\s\S]*?"COMMAND_FAILED";/)![0];
  const kt = read("branches/kotlin-consumer/src/main/kotlin/ygg/DecisionCodes.kt");
  const codes = (text: string) => [...new Set(text.match(/"[A-Z_]+"/g))].sort();
  assert.deepEqual(codes(kt), codes(ts));
});
