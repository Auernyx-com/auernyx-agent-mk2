import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "fs";
import * as path from "path";
import { spawn } from "child_process";
import { infractionStorePath, readOpenInfractions } from "../core/feneris";
import { GovernanceRefusalError, type RefusalReason } from "../core/governanceRefusal";
import { guardedWriteFile } from "../core/guardedFs";
import { getTrulyOpenInfractions, readDispositions, recordHilDisposition } from "../core/monday";
import { createPolicy } from "../core/policy";
import { ensureGenesisRecord } from "../core/provenance";
import { verifyReceiptHash } from "../core/receiptHash";
import { createRouter } from "../core/router";
import { runLifecycle } from "../core/runLifecycle";
import { seedPolicy } from "./helpers/kintsugiPolicy";
import { httpRequest, makeGitRepoRoot, startTestDaemon } from "./helpers/testDaemon";

const CAPS = ["memoryCheck", "baselinePre", "searchDocPreview", "searchDocApply"];

function makeRepo(allowed = CAPS): string {
  const root = makeGitRepoRoot(allowed);
  ensureGenesisRecord(root, { writeEnabled: true });
  return root;
}

type Options = { identity?: string; intent?: string; apply?: boolean; capability?: (root: string) => unknown };

async function run(root: string, { identity = "Test Approver", intent = "baseline pre", apply = true, capability }: Options = {}) {
  const ran: string[] = [];
  const capabilities = Object.fromEntries(CAPS.map((name) => [name, async () => { ran.push(name); return capability?.(root) ?? {}; }]));
  const result = await runLifecycle({
    router: createRouter(createPolicy(root), capabilities as any),
    ctx: { repoRoot: root, sessionId: "test" },
    intent,
    stepApprovals: [{
      approvedBy: "human", at: new Date().toISOString(), reason: "test", stepId: "step-1", allowDirty: true,
      ...(identity ? { identity } : {}), ...(apply ? { apply: true, confirm: "APPLY" } : {}), acknowledgedRollbackPointIds: ["rb-1"],
    } as any],
  });
  const governance = JSON.parse(fs.readFileSync(path.join(result.receipt!.dirPath, "governance.json"), "utf8"));
  return { result, ran, governance };
}

function withWrites(t: any, value = "1") {
  const saved = process.env.AUERNYX_WRITE_ENABLED;
  process.env.AUERNYX_WRITE_ENABLED = value;
  t.after(() => {
    if (saved === undefined) delete process.env.AUERNYX_WRITE_ENABLED;
    else process.env.AUERNYX_WRITE_ENABLED = saved;
  });
}

const rules = (root: string) => readOpenInfractions(root).map((i) => i.rule_id);

function lock(root: string) {
  fs.mkdirSync(path.join(root, "logs"), { recursive: true });
  fs.writeFileSync(path.join(root, "logs", "governance.lock.json"), JSON.stringify({ locked: true, reason: "test lock" }));
}

const refuse = (refusalReason: RefusalReason) => () => {
  throw new GovernanceRefusalError({ system: "t", requestedAction: "a", refusalReason, policyRefs: [], riskLevel: "LOW", whatWouldBeRequired: "w", notes: "why" });
};

const GATES: Array<{ name: string; allowed?: string[]; setup?: (root: string) => void; options?: Options; code: string; reason: RegExp; rule?: string }> = [
  { name: "governance lock", setup: lock, code: "REFUSE_SYSTEM_LOCKED", reason: /^governance_locked: test lock$/ },
  { name: "FAILED_CLOSED", setup: (r) => { seedPolicy(r, { riskTolerance: "FAILED_CLOSED" }); }, code: "REFUSE_SYSTEM_LOCKED", reason: /^kintsugi_failed_closed/ },
  { name: "Judgment", setup: (r) => fs.appendFileSync(path.join(r, "config", "allowlist.json"), "\n"), code: "REFUSE_JUDGMENT_ACTIVE", reason: /^obsidian_judgment_active$/ },
  { name: "wrong identity", options: { identity: "Someone Else" }, code: "REFUSE_NO_AUTHORITY", reason: /^no_authority$/, rule: "FENERIS.REFUSAL.WRONG_IDENTITY" },
  { name: "forgotten identity", options: { identity: "" }, code: "REFUSE_NO_AUTHORITY", reason: /^no_authority$/ },
  { name: "not on the allowlist", allowed: ["memoryCheck"], code: "REFUSE_NOT_ALLOWLISTED", reason: /^Policy blocked capability: baselinePre$/, rule: "FENERIS.REFUSAL.NOT_ALLOWLISTED" },
];

for (const { name, allowed, setup, options, code, reason, rule } of GATES) {
  test(`${name}: refused before it runs, with its own code`, async (t) => {
    withWrites(t);
    const root = makeRepo(allowed);
    setup?.(root);
    const { result, ran, governance } = await run(root, options);
    assert.equal(result.ok, false);
    assert.deepEqual(ran, []);
    assert.equal(result.refusal!.code, code);
    assert.match(result.refusal!.reason, reason);
    assert.equal(governance.decision_code, code);
    assert.equal(governance.protected_path_violation, false);
    assert.equal(verifyReceiptHash(governance).status, "VALID");
    assert.deepEqual(rules(root), rule ? [rule] : []);
  });
}

test("a missing APPLY and an identity that isn't set up open no infraction", async (t) => {
  withWrites(t);
  const root = makeRepo();
  await run(root, { apply: false });
  assert.deepEqual(rules(root), []);

  const unset = makeGitRepoRoot(CAPS);
  fs.writeFileSync(path.join(unset, "config", "auernyx.config.json"), "{}");
  ensureGenesisRecord(unset, { writeEnabled: true });
  const { result } = await run(unset);
  assert.equal(result.refusal!.code, "REFUSE_NO_AUTHORITY");
  assert.deepEqual(rules(unset), []);
});

for (const [reason, code, rule] of [
  ["BRANCH_NOT_CONNECTED", "REFUSE_BY_COMMAND", undefined],
  ["POLICY_CONFLICT", "REFUSE_BY_COMMAND", undefined],
  ["PRECONDITIONS_NOT_MET", "REFUSE_BY_COMMAND", undefined],
  ["HIL_REQUIRED", "REFUSE_BY_COMMAND", undefined],
  ["RISK_EXCEEDS_THRESHOLD", "REFUSE_BY_COMMAND", undefined],
  ["LOOSENING_REQUIRES_CONTROLLED_APPROVAL", "REFUSE_BY_COMMAND", undefined],
  ["NO_AUTHORITY", "REFUSE_NO_AUTHORITY", undefined],
  ["AUDIT_INVARIANT_VIOLATION", "REFUSE_AUDIT_WEAKENING", "FENERIS.REFUSAL.AUDIT_INVARIANT"],
] as Array<[RefusalReason, string, string | undefined]>) {
  test(`a command that refuses with ${reason} gets ${code}, not a protected path`, async (t) => {
    withWrites(t);
    const root = makeRepo();
    const { result, governance } = await run(root, { capability: refuse(reason) });
    assert.deepEqual(result.refusal, { code, reason: `${reason}: why` });
    assert.equal(governance.protected_path_violation, false);
    assert.deepEqual(rules(root), rule ? [rule] : []);
  });
}

test("a real protected path keeps REFUSE_PROTECTED_PATH and opens an error infraction", async (t) => {
  withWrites(t);
  const root = makeRepo();
  const { result, governance } = await run(root, { capability: (r) => guardedWriteFile(r, path.join(r, ".git", "x"), "x", "t", "a") });
  assert.equal(result.refusal!.code, "REFUSE_PROTECTED_PATH");
  assert.equal(governance.protected_path_violation, true);
  assert.equal(fs.existsSync(path.join(root, ".git", "x")), false);
  const [infraction] = readOpenInfractions(root);
  assert.equal(infraction.rule_id, "FENERIS.REFUSAL.PROTECTED_PATH");
  assert.equal(infraction.severity, "error");
});

test("the infraction points to the receipt by its hash", async (t) => {
  withWrites(t);
  const root = makeRepo();
  const { result } = await run(root, { identity: "Someone Else" });
  const [infraction] = readOpenInfractions(root);
  const bytes = fs.readFileSync(path.join(result.receipt!.dirPath, "governance.json"));
  assert.deepEqual(infraction.detected_by, { actor_id: "feneris", method: "refusal" });
  assert.equal(infraction.evidence[0].ref, `receipt:${result.receipt!.runId}/governance.json`);
  assert.equal(infraction.evidence[0].sha256, require("crypto").createHash("sha256").update(bytes).digest("hex"));
});

test("a repeat adds nothing while the first is open; another command, or a repeat after review, does", async (t) => {
  withWrites(t);
  const root = makeRepo(["memoryCheck"]);
  await run(root);
  await run(root);
  assert.equal(readOpenInfractions(root).length, 1);

  await run(root, { intent: "search doc" });
  assert.equal(readOpenInfractions(root).length, 2);

  const [first] = readOpenInfractions(root);
  recordHilDisposition(root, { infraction_id: first.infraction_id, decision: "false_positive", rationale: "typo", assessed_by: "Test Approver" } as any);
  await run(root);
  assert.equal(readOpenInfractions(root).length, 3);
});

test("a damaged infraction log gets no new lines, and the reply says so", async (t) => {
  withWrites(t);
  t.mock.method(console, "error", () => {});
  const root = makeRepo();
  fs.mkdirSync(path.dirname(infractionStorePath(root)), { recursive: true });
  fs.writeFileSync(infractionStorePath(root), '{"half');
  const { result } = await run(root, { identity: "Someone Else" });
  assert.equal(result.refusal!.code, "REFUSE_NO_AUTHORITY");
  assert.match(result.ledgerProblem!, /infraction log is damaged at line 1/);
  assert.equal(fs.readFileSync(infractionStorePath(root), "utf8"), '{"half');
});

for (const [name, text] of [["damaged", "{oops"], ["empty", '{"allowedCapabilities":[]}'], ["missing", null]] as const) {
  test(`a ${name} allowlist refuses everything, without an infraction per command`, async (t) => {
    withWrites(t);
    const root = makeRepo();
    const file = path.join(root, "config", "allowlist.json");
    if (text === null) fs.rmSync(file); else fs.writeFileSync(file, text);
    for (const intent of ["memory", "baseline pre"]) {
      const { result, ran } = await run(root, { intent });
      assert.equal(result.refusal!.code, "REFUSE_NOT_ALLOWLISTED");
      assert.deepEqual(ran, []);
    }
    assert.deepEqual(rules(root), []);
  });
}

test("a review command that is not on the allowlist opens no infraction about itself", async (t) => {
  withWrites(t);
  const root = makeRepo();
  const { result } = await run(root, { intent: "infraction review" });
  assert.equal(result.refusal!.code, "REFUSE_NOT_ALLOWLISTED");
  assert.deepEqual(rules(root), []);
});

for (const via of ["local", "daemon"]) {
  test(`CLI (${via}): infraction review records a decision, only with the right approver and a known decision`, async () => {
    const root = makeRepo([...CAPS, "mondayInfractionReview"]);
    const daemon = via === "daemon" ? await startTestDaemon(root, { writeEnabled: true }) : null;
    const cli = (...args: string[]) => new Promise<number | null>((resolve) => {
      const child = spawn(process.execPath, [path.join(__dirname, "..", "clients", "cli", "auernyx.js"), ...args, "--reason", "typed it wrong", "--apply", ...(daemon ? [] : ["--no-daemon"])],
        { cwd: root, stdio: "ignore", env: { ...process.env, AUERNYX_WRITE_ENABLED: "1", ...(daemon ? { AUERNYX_PORT: String(daemon.port) } : {}) } });
      child.on("close", resolve);
    });
    try {
      assert.equal(await cli("baseline", "pre", "--identity", "Someone Else"), 3);
      const [{ infraction_id: id }] = readOpenInfractions(root);
      const me = ["--identity", "Test Approver"];
      assert.equal(await cli("infraction", "review", "--id", id, ...me), 1);
      assert.equal(await cli("infraction", "review", "--id", id, "--decision", "fine", ...me), 1);
      assert.equal(await cli("infraction", "review", "--id", id, "--decision", "closed", "--identity", "Someone Else"), 3);
      assert.equal(await cli("infraction", "review", "--id", "no-such-id", "--decision", "closed", ...me), 6);
      assert.equal(getTrulyOpenInfractions(root).some((i) => i.infraction_id === id), true);

      for (const open of getTrulyOpenInfractions(root)) {
        assert.equal(await cli("infraction", "review", "--id", open.infraction_id, "--decision", "false_positive", ...me), 0);
      }
      assert.deepEqual(getTrulyOpenInfractions(root), []);
      assert.equal(await cli("infraction", "review", "--id", id, "--decision", "closed", ...me), 6);
      assert.equal(readDispositions(root)[0].rationale, "typed it wrong");
    } finally {
      daemon?.close();
    }
  });
}

test("with writes off nothing goes in the infraction log, and it is still refused", async (t) => {
  withWrites(t, "0");
  const root = makeRepo(["memoryCheck"]);
  const { result } = await run(root);
  assert.equal(result.refusal!.code, "REFUSE_NOT_ALLOWLISTED");
  assert.equal(fs.existsSync(infractionStorePath(root)), false);
});

test("an infraction that can't be saved is said out loud, and the refusal stands", async (t) => {
  withWrites(t);
  const root = makeRepo();
  fs.writeFileSync(path.join(root, ".auernyx", "feneris"), "not a folder");
  t.mock.method(console, "error", () => {});
  const { result, ran } = await run(root, { identity: "Someone Else" });
  assert.equal(result.ok, false);
  assert.equal(result.refusal!.code, "REFUSE_NO_AUTHORITY");
  assert.deepEqual(ran, []);
  assert.match(result.ledgerProblem!, /not in the Feneris infraction log/);
});

test("the daemon sends the code, and /health is 503 until a human reviews the infraction", async () => {
  const root = makeRepo();
  const daemon = await startTestDaemon(root, { writeEnabled: true });
  try {
    const health = async () => ((await httpRequest(daemon.port, "GET", "/health")).json as any).tree.leaf;
    assert.equal(await health(), "WITHIN_TOLERANCE");
    const r = await httpRequest(daemon.port, "POST", "/step", {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ intent: "baseline pre", stepId: "step-1", approval: { approvedBy: "human", at: new Date().toISOString(), reason: "t", identity: "Someone Else", apply: true, confirm: "APPLY", acknowledgedRollbackPointIds: ["rb-1"] } }),
    });
    assert.equal((r.json as any).error, "REFUSE_NO_AUTHORITY");
    assert.equal(await health(), "OUT_OF_TOLERANCE");
    const [{ infraction_id }] = readOpenInfractions(root);
    recordHilDisposition(root, { infraction_id, decision: "false_positive", rationale: "typo", assessed_by: "Test Approver" } as any);
    assert.equal(await health(), "WITHIN_TOLERANCE");
  } finally {
    daemon.close();
  }
});
