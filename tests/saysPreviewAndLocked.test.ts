import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "fs";
import * as path from "path";
import * as vm from "vm";
import { spawn } from "child_process";
import { readGovernanceLock, writeGovernanceLock } from "../core/governanceLock";
import { reportedFailure } from "../core/reportedFailure";
import { ensureGenesisRecord } from "../core/provenance";
import { httpRequest, makeGitRepoRoot, startTestDaemon, validApproval } from "./helpers/testDaemon";

const CLI = path.join(__dirname, "..", "clients", "cli", "auernyx.js");
const SELF_TEST = "governance self-test";

function makeRepo(): string {
  const root = makeGitRepoRoot(["baselinePre", "governanceSelfTest", "scanRepo"]);
  ensureGenesisRecord(root, { writeEnabled: true });
  return root;
}

// Runs the page's own script against a real daemon, with just enough of a browser around it.
async function openPage(port: number) {
  const html = (await httpRequest(port, "GET", "/ui")).bodyText;
  const elements = new Map<string, any>();
  const el = (id: string) => {
    if (!elements.has(id)) {
      const handlers: Record<string, () => Promise<void>> = {};
      elements.set(id, { value: "", textContent: "", style: {}, handlers, appendChild() {}, addEventListener: (name: string, fn: () => Promise<void>) => { handlers[name] = fn; } });
    }
    return elements.get(id);
  };
  const steps: any[] = [];
  vm.runInNewContext(html.split("<script>")[1].split("</script>")[0], {
    document: { getElementById: el, createElement: () => ({}), addEventListener() {}, hidden: false },
    localStorage: { getItem: () => null, setItem() {} },
    fetch: async (url: string, o: any = {}) => {
      if (url === "/step") steps.push(JSON.parse(o.body));
      const r = await httpRequest(port, o.method ?? "GET", url, { headers: o.headers, body: o.body });
      return { status: r.status, json: async () => r.json, text: async () => r.bodyText };
    },
  });
  el("approvalReason").value = "test";
  el("approvalIdentity").value = "Test Approver";
  return {
    html, steps,
    click: async (button: string, intent: string, input = ""): Promise<string> => {
      el("intent").value = intent;
      el("inputJson").value = input;
      await el(button).handlers.click();
      return el("out").textContent;
    },
  };
}

test("/ui says it only previews, and has no Confirm box", async () => {
  const daemon = await startTestDaemon(makeRepo());
  try {
    const { html } = await openPage(daemon.port);
    assert.ok(html.includes("This page only previews changes. Read-only commands, such as scan, do run. To make a change, use the CLI with <code>--apply</code>."));
    assert.doesNotMatch(html, /AUERNYX_WRITE_ENABLED|approvalConfirm/);
  } finally {
    daemon.close();
  }
});

test("/ui: with writes on, every run button still only previews, and says so", async () => {
  const root = makeRepo();
  const daemon = await startTestDaemon(root, { writeEnabled: true });
  try {
    const page = await openPage(daemon.port);
    for (const button of ["run", "approveExecStep1", "execStep"]) {
      const shown = await page.click(button, "baseline pre", '{"apply":true,"confirm":"APPLY"}');
      assert.ok(shown.startsWith("Preview only: baselinePre did not run.\n\n{"), `${button}: ${shown.slice(0, 200)}`);
    }
    assert.equal(page.steps.length, 3);
    for (const { approval } of page.steps) assert.deepEqual([approval.apply, approval.confirm], [undefined, undefined]);
    assert.equal(fs.existsSync(path.join(root, "artifacts", "known_good", "snapshots")), false);
  } finally {
    daemon.close();
  }
});

test("/ui: a read-only command runs, without the preview line", async () => {
  const daemon = await startTestDaemon(makeRepo(), { writeEnabled: true });
  try {
    const shown = JSON.parse(await (await openPage(daemon.port)).click("run", "scan"));
    assert.equal(shown.step.json.result.outputs.length, 1);
  } finally {
    daemon.close();
  }
});

function cli(root: string, port?: number) {
  return new Promise<{ code: number | null; out: string; err: string }>((resolve, reject) => {
    const env = { ...process.env };
    for (const k of Object.keys(env)) if (k.startsWith("AUERNYX_")) delete env[k];
    const args = [CLI, "governance", "self-test", "--reason", "test", "--identity", "Test Approver", "--apply", ...(port ? [] : ["--no-daemon"])];
    const child = spawn(process.execPath, args, {
      cwd: root, timeout: 30000, stdio: ["ignore", "pipe", "pipe"],
      env: { ...env, AUERNYX_WRITE_ENABLED: "1", ...(port ? { AUERNYX_HOST: "127.0.0.1", AUERNYX_PORT: String(port) } : {}) },
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (err += c));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, out, err }));
  });
}

function breakRecord(root: string): void {
  const dir = path.join(root, ".auernyx", "kintsugi", "ledger", "records");
  const file = path.join(dir, fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort()[0]);
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), requested_action: "TAMPERED" }));
}

for (const via of ["local", "daemon"]) {
  test(`self-test (${via}): the CLI says if the repo is now locked, was already, or still is`, async () => {
    const root = makeRepo();
    const daemon = via === "daemon" ? await startTestDaemon(root, { writeEnabled: true }) : null;
    try {
      const healthy = await cli(root, daemon?.port);
      assert.deepEqual([healthy.code, healthy.err], [0, ""]);

      writeGovernanceLock(root, { locked: true, reason: "an earlier reason" });
      const passed = await cli(root, daemon?.port);
      assert.deepEqual([passed.code, passed.err], [0, "The self-test passed, but the repo is still locked: an earlier reason. To clear it, run governance unlock with the CLI.\n"]);
      assert.equal(readGovernanceLock(root).locked, true);

      writeGovernanceLock(root, { locked: false });
      breakRecord(root);
      const failed = await cli(root, daemon?.port);
      const reason = readGovernanceLock(root).reason;
      assert.equal(failed.code, 6);
      assert.ok(failed.err.includes(`The self-test failed. The repo is now locked: ${reason}`), failed.err);

      const again = await cli(root, daemon?.port);
      assert.equal(again.code, 6);
      assert.ok(again.err.includes(`The self-test failed. The repo was already locked and stays locked: ${reason}`), again.err);
    } finally {
      daemon?.close();
    }
  });
}

test("self-test: the daemon API's answer has the message", async () => {
  const root = makeRepo();
  const daemon = await startTestDaemon(root, { writeEnabled: true });
  try {
    writeGovernanceLock(root, { locked: true, reason: "An earlier reason." });
    const approval = { ...validApproval, identity: "Test Approver", apply: true, confirm: "APPLY", acknowledgedRollbackPointIds: ["rb-1"] };
    const r = await httpRequest(daemon.port, "POST", "/step", {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ intent: SELF_TEST, stepId: "step-1", approval }),
    });
    assert.equal(r.status, 200);
    assert.equal((r.json as any).result.outputs[0].output.message, "The self-test passed, but the repo is still locked: An earlier reason. To clear it, run governance unlock with the CLI.");
  } finally {
    daemon.close();
  }
});

test("a failed self-test from an older daemon, without a message, still says the repo is locked", () => {
  assert.equal(
    reportedFailure({ outputs: [{ stepId: "step-1", output: { ok: false, lock: { locked: true, reason: "why" } } }] }),
    "step-1 ran but reported a failure: The repo is now locked: why"
  );
});
