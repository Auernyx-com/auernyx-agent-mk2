import assert from "node:assert/strict";
import test from "node:test";
import { createPolicy } from "../core/policy";
import { createRouter } from "../core/router";
import { runLifecycle } from "../core/runLifecycle";
import { makeGitRepoRoot } from "./helpers/testDaemon";

// The step evidence and rollback reference checks in core/runLifecycle.ts.
// The planner never makes a plan that breaks them, so these tests change a real
// plan before it is run. require() gives the same module object runLifecycle uses.
const planner = require("../core/planner") as typeof import("../core/planner");

async function runApplyStep(t: any, changePlan: (plan: any) => void) {
  const repoRoot = makeGitRepoRoot(["searchDocPreview", "searchDocApply"]);
  const saved = process.env.AUERNYX_WRITE_ENABLED;
  process.env.AUERNYX_WRITE_ENABLED = "1";
  t.after(() => {
    if (saved === undefined) delete process.env.AUERNYX_WRITE_ENABLED;
    else process.env.AUERNYX_WRITE_ENABLED = saved;
  });

  const original = planner.planForIntent;
  t.mock.method(planner, "planForIntent", (...args: Parameters<typeof original>) => {
    const plan = original(...args);
    changePlan(plan);
    return plan;
  });

  const ran: string[] = [];
  const router = createRouter(createPolicy(repoRoot), {
    searchDocPreview: async () => { ran.push("searchDocPreview"); return {}; },
    searchDocApply: async () => { ran.push("searchDocApply"); return {}; },
  } as any);

  const result = (await runLifecycle({
    router,
    ctx: { repoRoot, sessionId: "test-session" } as any,
    intent: "search doc apply",
    input: { action: "add", docPath: "docs/x.md", title: "X" },
    executeStepId: "step-2",
    stepApprovals: [
      {
        approvedBy: "human",
        at: new Date().toISOString(),
        reason: "test",
        identity: "Test Approver",
        stepId: "step-2",
        apply: true,
        confirm: "APPLY",
        acknowledgedRollbackPointIds: ["rb-1", "rb-missing"],
      },
    ],
  })) as any;
  return { result, ran };
}

test("the unchanged plan runs, so the refusals below come from the change", async (t) => {
  const { result, ran } = await runApplyStep(t, () => {});
  assert.equal(result.ok, true);
  assert.deepEqual(ran, ["searchDocApply"]);
});

for (const type of ["pasted_text", "file_hash", "external_ref"]) {
  test(`a step that needs ${type} evidence is refused when none was given`, async (t) => {
    const { result, ran } = await runApplyStep(t, (plan) => {
      plan.steps[1].requiredEvidence = [{ id: "ev-9", type, description: "needed" }];
    });
    assert.equal(result.ok, false);
    assert.equal(result.refusal.code, "REFUSE_WRITE_GATE_MISSING");
    assert.equal(result.refusal.reason, `step_evidence_required:step-2:ev-9:${type}:not_provided`);
    assert.deepEqual(ran, []);
  });
}

test("a plan that points to a rollback that doesn't exist is refused before any step", async (t) => {
  const { result, ran } = await runApplyStep(t, (plan) => {
    plan.steps[1].rollbackPointId = "rb-missing";
  });
  assert.equal(result.ok, false);
  assert.equal(result.refusal.code, "REFUSE_AUDIT_WEAKENING");
  assert.equal(result.refusal.reason, "dangling_rollback_ref:step-2:rb-missing");
  assert.deepEqual(ran, []);
});
