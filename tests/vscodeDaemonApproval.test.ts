import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "fs";
import * as http from "http";
import * as path from "path";
import { execFileSync } from "child_process";
import { appendInfraction, infractionStorePath } from "../core/feneris";
import { getKintsugiPolicy } from "../core/kintsugi/memory";
import { runVsCode } from "./helpers/fakeVsCode";
import { httpRequest, makeGitRepoRoot, startTestDaemon, TestDaemon } from "./helpers/testDaemon";
import { ensureGenesisRecord } from "../core/provenance";
import { seedPolicy } from "./helpers/kintsugiPolicy";

// With a daemon running, every normal VS Code command ended as REFUSED
// (step_approval_required): the extension never sent an approval. Without one,
// writes were refused too: no identity, no rollback acknowledgement.

process.setMaxListeners(200);

const CAPS = ["scanRepo", "memoryCheck", "baselinePre", "fenerisPrep", "governanceSelfTest", "governanceUnlock", "skjoldrFirewallExportBaseline", "rollbackKnownGood", "skjoldrFirewallRestoreBaseline", "searchDocPreview", "searchDocApply", "mondayInfractionReview", "skadiLeadScan", "docker", "skjoldrFirewallAdviseInboundRuleSets"];
const APPLY = "auernyx.askApply";
const ASK = "auernyx.ask";
const TYPED = ["baseline pre", "a reason", "Test Approver"];

function makeRepo(): string {
  const root = makeGitRepoRoot(CAPS);
  ensureGenesisRecord(root, { writeEnabled: true }); // a record before the seal reads as a deleted seal
  seedPolicy(root, { riskTolerance: "CONTROLLED" });
  return root;
}

function receipts(root: string) {
  const base = path.join(root, ".auernyx", "receipts");
  if (!fs.existsSync(base)) return [];
  return fs.readdirSync(base).map((id) => {
    const dir = path.join(base, id);
    const ndjson = path.join(dir, "approvals.ndjson");
    return {
      dir,
      final: JSON.parse(fs.readFileSync(path.join(dir, "final.json"), "utf8")),
      approvals: fs.existsSync(ndjson) ? fs.readFileSync(ndjson, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [],
    };
  });
}
// One secret for every daemon and client, as when AUERNYX_SECRET is set for the
// whole machine. Without it each repo has its own and refuses the others.
async function withSharedSecret<T>(fn: () => Promise<T>): Promise<T> {
  const saved = process.env.AUERNYX_SECRET;
  process.env.AUERNYX_SECRET = "shared";
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env.AUERNYX_SECRET;
    else process.env.AUERNYX_SECRET = saved;
  }
}
const ran = (root: string) => receipts(root).filter((r) => r.approvals.length > 0);

// daemonRoot null = no daemon (nothing listens on port 1).
async function vscode(root: string, daemonRoot: string | null, args: { pick?: string; user?: Parameters<typeof runVsCode>[3]; write?: boolean } = {}) {
  const write = args.write !== false;
  const daemon: TestDaemon | null = daemonRoot ? await startTestDaemon(daemonRoot, { writeEnabled: write, secret: process.env.AUERNYX_SECRET }) : null;
  const saved = { port: process.env.AUERNYX_PORT, write: process.env.AUERNYX_WRITE_ENABLED };
  process.env.AUERNYX_PORT = String(daemon?.port ?? 1);
  process.env.AUERNYX_WRITE_ENABLED = write ? "1" : "0";
  const restore = (k: string, v: string | undefined) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; };
  try {
    return await runVsCode(root, (run) => run(), args.pick, args.user);
  } finally {
    restore("AUERNYX_PORT", saved.port);
    restore("AUERNYX_WRITE_ENABLED", saved.write);
    daemon?.close();
  }
}

for (const via of ["daemon", "local"] as const) {
  const daemonFor = (root: string) => (via === "daemon" ? root : null);

  test(`${via}: Scan Repo runs without asking, and the receipt says it was auto-approved`, async () => {
    const root = makeRepo();
    const r = await vscode(root, daemonFor(root));
    assert.deepEqual([r.dialogs, r.approvals, r.prompts], [[], [], []]);
    assert.deepEqual(r.infos, ["Auernyx: Ran scanRepo."]);
    assert.equal(ran(root).length, 1);
    assert.equal(ran(root)[0].final.status, "OK");
    assert.equal(ran(root)[0].approvals[0].reason, "read-only auto-approved");
    assert.ok(r.log.includes(`Receipt: ${ran(root)[0].dir}`));
  });

  test(`${via}: a write shows what will run, asks for reason and identity, then applies once`, async () => {
    const root = makeRepo();
    const r = await vscode(root, daemonFor(root), { user: { command: APPLY, inputs: TYPED } });
    assert.deepEqual(r.dialogs, []);
    assert.equal(r.approvals.length, 1);
    for (const shown of ["This will make changes", "Command: baseline pre", `Repo: ${root}`, "step-1: baselinePre (CONTROLLED_WRITE)", "Risk: MEDIUM", "To undo: "]) {
      assert.ok(r.approvals[0].includes(shown), shown);
    }
    assert.match(r.prompts[2], /expected: Test Approver/);
    assert.deepEqual(r.infos, ["Auernyx: Ran baselinePre."]);
    assert.equal(ran(root).length, 1);
    assert.equal(ran(root)[0].final.decision_code, "OK_APPLIED");
    const { reason, identity, acknowledgedRollbackPointIds, allowDirty } = ran(root)[0].approvals[0];
    assert.deepEqual({ reason, identity, acknowledgedRollbackPointIds, allowDirty },
      { reason: "a reason", identity: "Test Approver", acknowledgedRollbackPointIds: ["rb-1"], allowDirty: undefined });
  });

  test(`${via}: a write that is not armed says nothing changed`, async () => {
    const root = makeRepo();
    const r = await vscode(root, daemonFor(root), { user: { command: ASK, inputs: TYPED } });
    assert.match(r.approvals[0], /Preview only/);
    assert.deepEqual(r.infos, ["Auernyx: Preview only, nothing changed (baselinePre)."]);
    assert.equal(ran(root).length, 0);
  });

  test(`${via}: no Approve, no reason or no identity means nothing runs`, async () => {
    for (const user of [
      { command: APPLY, inputs: TYPED, onApprove: () => undefined },
      { command: APPLY, inputs: TYPED.slice(0, 1) },
      { command: APPLY, inputs: TYPED.slice(0, 2) },
    ]) {
      const root = makeRepo();
      const r = await vscode(root, daemonFor(root), { user });
      assert.match(r.dialogs[0], /User did not approve/);
      assert.equal(ran(root).length, 0);
    }
  });

  test(`${via}: a refusal shows its reason, advice that fits, and its receipt`, async () => {
    const wrongName = makeRepo();
    const dirty = makeRepo();
    fs.writeFileSync(path.join(dirty, "new.txt"), "x");
    for (const [root, inputs, expected] of [
      [wrongName, [...TYPED.slice(0, 2), "Someone Else"], /no_authority[\s\S]*approver identity exactly/],
      [dirty, TYPED, /preflight_git_dirty[\s\S]*Commit or stash/],
    ] as const) {
      const r = await vscode(root, daemonFor(root), { pick: "Open Receipt", user: { command: APPLY, inputs: [...inputs] } });
      assert.deepEqual(r.titles, ["REFUSED"]);
      assert.match(r.dialogs[0], expected);
      assert.match(r.opened[0], /final\.json$/);
      assert.equal(receipts(root).filter((x) => x.final.decision_code === "OK_APPLIED").length, 0);
    }
  });

  test(`${via}: a command that hits an error says FAILED, not REFUSED`, async () => {
    const root = makeRepo();
    const r = await vscode(root, daemonFor(root), { user: { command: ASK, inputs: ["skjoldr advise inbound"] } });
    assert.deepEqual(r.titles, ["FAILED"]);
    assert.match(r.dialogs[0], /COMMAND_FAILED[\s\S]*add-on is disabled[\s\S]*The command hit an error/);
  });

  test(`${via}: each refusal code gets its own advice, and Judgment offers a scan`, async () => {
    const locked = makeRepo();
    fs.mkdirSync(path.join(locked, "logs"), { recursive: true });
    fs.writeFileSync(path.join(locked, "logs", "governance.lock.json"), JSON.stringify({ locked: true, reason: "test" }));
    const judged = makeRepo();
    fs.appendFileSync(path.join(judged, "config", "allowlist.json"), "\n");
    execFileSync("git", ["commit", "-qam", "edit"], { cwd: judged });
    for (const [root, scan, expected] of [
      [locked, false, /REFUSE_SYSTEM_LOCKED[\s\S]*governance unlock/],
      [judged, true, /REFUSE_JUDGMENT_ACTIVE[\s\S]*Monitor-only/],
    ] as const) {
      const r = await vscode(root, daemonFor(root), { user: { command: APPLY, inputs: TYPED } });
      assert.match(r.dialogs[0], expected);
      assert.equal(r.buttons[0].includes("Run Scan (Monitor)"), scan);
    }
  });

  test(`${via}: Feneris prep still asks, because it can write to the infraction log`, async () => {
    for (const [command, onApprove, count] of [["auernyx.fenerisPrep", () => undefined, 0], ["auernyx.fenerisPrepApply", undefined, 1]] as const) {
      const root = makeRepo();
      const r = await vscode(root, daemonFor(root), { user: { command, inputs: ["a reason"], onApprove } });
      assert.match(r.approvals[0], /may add entries to the Feneris infraction log/);
      assert.equal(ran(root).length, count);
      assert.deepEqual(r.infos, count ? ["Auernyx: Ran fenerisPrep."] : []);
    }
  });

  test(`${via}: a step that ran but reported a failure is not shown as a success`, async () => {
    // The audit ledger is damaged: memory reports it in its own output, unlock refuses.
    const makeLockedRepo = async () => {
      const root = makeRepo();
      await vscode(root, null); // seals the repo; a bad ledger with no seal trips Judgment
      fs.rmSync(path.join(root, ".auernyx", "receipts"), { recursive: true });
      fs.writeFileSync(path.join(root, "logs", "governance.lock.json"), JSON.stringify({ locked: true, reason: "test" }));
      fs.writeFileSync(path.join(root, "logs", "ledger.ndjson"), '{"not":"a ledger entry"}\n');
      return root;
    };
    const unlock = (root: string, typed: string) =>
      vscode(root, daemonFor(root), { user: { command: APPLY, inputs: ["governance unlock", ...TYPED.slice(1), typed] } });

    const untyped = await makeLockedRepo();
    assert.match((await unlock(untyped, "apply")).dialogs[0], /User did not approve/);
    assert.equal(ran(untyped).length, 0);

    const damaged = await makeLockedRepo();
    const memory = await vscode(damaged, daemonFor(damaged), { user: { command: ASK, inputs: ["memory"] } });
    const found = JSON.parse(fs.readFileSync(path.join(ran(damaged)[0].dir, "outputs.json"), "utf8")).outputs[0].output;
    assert.equal(found.ok, false);
    assert.ok(found.mk2.warnings.length > 0 && memory.dialogs[0].includes(found.mk2.warnings[0]), memory.dialogs[0]);

    const root = await makeLockedRepo();
    const r = await unlock(root, "APPLY");
    assert.deepEqual([r.titles, r.infos], [["REFUSED"], []]);
    assert.match(r.dialogs[0], /AUDIT_INVARIANT_VIOLATION[^]*Next valid state: Put logs\/ledger\.ndjson back from a backup/);

    // Lost Kintsugi records are in unlock's own output, with how to accept them.
    const lost = await makeLockedRepo();
    fs.rmSync(path.join(lost, "logs", "ledger.ndjson"));
    fs.mkdirSync(path.join(lost, ".auernyx", "kintsugi", "ledger", "records"), { recursive: true });
    fs.writeFileSync(path.join(lost, ".auernyx", "kintsugi", "ledger", "records", "x.json"), "{oops");
    const l = await unlock(lost, "APPLY");
    const outputs = ran(lost).map((x) => JSON.parse(fs.readFileSync(path.join(x.dir, "outputs.json"), "utf8")).outputs[0]?.output);
    assert.equal(outputs[0]?.error, "KINTSUGI_RECORDS_LOST", JSON.stringify([outputs, l.dialogs]));
    assert.deepEqual([l.titles, l.infos], [["CHECK THE RECEIPT"], []]);
    assert.ok(l.dialogs[0].includes(outputs[0].error));
  });

  test(`${via}: an infraction review shows its list and says no decisions were recorded`, async () => {
    for (const open of [0, 1]) {
      const root = makeRepo();
      if (open) {
        appendInfraction(root, {
          infraction_id: "inf-1", rule_id: "rule-1", severity: "error", status: "open", scope: "repo", evidence: [{ ref: "ref-1" }],
          timestamps: { detected_at: "2026-12-24T00:00:00Z" },
          feneris_assessment: { score: { scope: 1, severity: 2, sensitivity: 3, blast_radius: 4 }, rationale: "found something", origin_point: "test" },
        } as any);
      }
      const r = await vscode(root, daemonFor(root), { user: { command: APPLY, inputs: ["infraction review", ...TYPED.slice(1)] } });
      assert.deepEqual([r.dialogs, r.infos], [[], [open
        ? "Auernyx: 1 open infraction(s) listed in the Auernyx panel. No decisions were recorded."
        : "Auernyx: No open infractions."]]);
      assert.equal(r.log.includes("Infraction: inf-1") && r.log.includes("found something"), open === 1);
      assert.equal(ran(root).length, 1);
    }
  });

  test(`${via}: a damaged infraction log is not reported as "no open infractions"`, async () => {
    const root = makeRepo();
    const log = infractionStorePath(root);
    fs.mkdirSync(path.dirname(log), { recursive: true });
    fs.writeFileSync(log, '{"infraction_id":"inf-1","status":"open"}\n{"infraction_id":"inf');
    const r = await vscode(root, daemonFor(root), { user: { command: APPLY, inputs: ["infraction review", ...TYPED.slice(1)] } });
    assert.deepEqual([r.titles, r.infos], [["CHECK THE RECEIPT"], []]);
    assert.match(r.dialogs[0], /damaged at line 2[\s\S]*Infractions may be open/);
  });

  test(`${via}: Docker and Skadi are refused before asking, because they aren't connected`, async () => {
    const realFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => { calls++; return new Response("{}"); }) as typeof fetch;
    try {
      for (const [intent, reason] of [["docker", /not_connected[\s\S]*Docker isn't connected[\s\S]*Nothing ran/], ["skadi", /not_connected[\s\S]*Skadi isn't connected[\s\S]*admin token[\s\S]*Nothing ran/]] as const) {
        for (const command of [ASK, APPLY]) {
          const root = makeRepo();
          const r = await vscode(root, daemonFor(root), { user: { command, inputs: [intent, ...TYPED.slice(1), "APPLY"] } });
          assert.match(r.dialogs[0], reason);
          assert.deepEqual([r.titles, r.approvals], [["REFUSED"], []]);
          assert.equal(ran(root).length, 0);
        }
      }
      assert.equal(calls, 0);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test(`${via}: a failed governance self-test says the repo is now locked, and why`, async () => {
    const root = makeRepo();
    const selfTest = (daemonRoot: string | null) => vscode(root, daemonRoot, { user: { command: APPLY, inputs: ["governance self-test", ...TYPED.slice(1)] } });
    assert.deepEqual((await selfTest(null)).infos, ["Auernyx: Ran governanceSelfTest."]);
    // The passing run left a Kintsugi record; change it so the next run fails.
    const records = path.join(root, ".auernyx", "kintsugi", "ledger", "records");
    const record = path.join(records, fs.readdirSync(records).filter((f) => f.endsWith(".json")).sort()[0]);
    fs.writeFileSync(record, JSON.stringify({ ...JSON.parse(fs.readFileSync(record, "utf8")), requested_action: "TAMPERED" }));
    const r = await selfTest(daemonFor(root));
    const lock = JSON.parse(fs.readFileSync(path.join(root, "logs", "governance.lock.json"), "utf8"));
    assert.equal(lock.locked, true);
    assert.deepEqual([r.titles, r.infos], [["CHECK THE RECEIPT"], []]);
    assert.ok(r.dialogs[0].includes(`The repo is now locked: ${lock.reason}`), r.dialogs[0]);
  });

  test(`${via}: a self-test that passes on a locked repo says it is still locked`, async () => {
    const root = makeRepo();
    fs.mkdirSync(path.join(root, "logs"), { recursive: true });
    fs.writeFileSync(path.join(root, "logs", "governance.lock.json"), JSON.stringify({ locked: true, reason: "An earlier reason." }));
    const r = await vscode(root, daemonFor(root), { user: { command: APPLY, inputs: ["governance self-test", ...TYPED.slice(1)] } });
    assert.deepEqual([r.dialogs, r.infos], [[], ["Auernyx: Ran governanceSelfTest. The self-test passed, but the repo is still locked: An earlier reason. To clear it, run governance unlock with the CLI."]]);
  });

  test(`${via}: a typo is unroutable, not refused`, async () => {
    for (const command of [ASK, APPLY]) {
      const root = makeRepo();
      const r = await vscode(root, daemonFor(root), { user: { command, inputs: ["bogus"] } });
      assert.deepEqual([r.dialogs, r.approvals, r.infos], [[], [], ['Auernyx: Unroutable intent: "bogus"']]);
      assert.equal(ran(root).length, 0);
    }
  });

  test(`${via}: a command whose details VS Code can't pass on is refused before asking`, async () => {
    for (const [command, intent] of [
      [APPLY, "rollback restore KGS-1"],
      [APPLY, "skjoldr restore baseline --snapshot x.json"],
      [APPLY, "search doc apply"],
      [ASK, "search doc preview"],
    ]) {
      const root = makeRepo();
      const r = await vscode(root, daemonFor(root), { user: { command, inputs: [intent, ...TYPED.slice(1)] } });
      assert.match(r.dialogs[0], /needs_details[\s\S]*Nothing ran/);
      assert.deepEqual(r.approvals, []);
      assert.equal(ran(root).length, 0);
    }
  });
}

test("a daemon for another repo runs nothing; only a read-only command may run locally, if picked", () => withSharedSecret(async () => {
  for (const [pick, count] of [["Dismiss", 0], ["Run locally", 1]] as const) {
    const [root, other] = [makeRepo(), makeRepo()];
    const r = await vscode(root, other, { pick });
    assert.deepEqual(r.titles, ["DAEMON IS FOR ANOTHER REPO"]);
    assert.ok(r.dialogs[0].includes(root) && r.dialogs[0].includes(other));
    assert.equal(ran(other).length, 0);
    assert.equal(ran(root).length, count);
  }
  const [root, other] = [makeRepo(), makeRepo()];
  const r = await vscode(root, other, { pick: "Run locally", user: { command: APPLY, inputs: TYPED } });
  assert.deepEqual([r.titles, r.approvals, r.buttons], [["REFUSED"], [], [["Dismiss"]]]);
  assert.equal(ran(other).length + ran(root).length, 0);
}));

test("a daemon too old to name its repo is said to need a restart, and runs nothing", async () => {
  for (const [command, pick, count] of [[ASK, "Dismiss", 0], [ASK, "Run locally", 1], [APPLY, "Run locally", 0]] as const) {
    const root = makeRepo();
    const daemon = await startTestDaemon(root, { writeEnabled: true });
    const sent: string[] = [];
    // Older daemons (before #235) answered /plan without repoRoot.
    const old = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", async () => {
        sent.push(req.url!);
        const reply = await httpRequest(daemon.port, req.method!, req.url!, { headers: { "content-type": "application/json" }, body: Buffer.concat(chunks).toString("utf8") });
        const json = reply.json as any;
        delete json?.result?.repoRoot;
        res.writeHead(reply.status, { "content-type": "application/json" }).end(JSON.stringify(json));
      });
    });
    await new Promise<void>((resolve) => old.listen(0, "127.0.0.1", resolve));
    const saved = process.env.AUERNYX_PORT;
    process.env.AUERNYX_PORT = String((old.address() as { port: number }).port);
    try {
      const r = await runVsCode(root, (run) => run(), pick, { command, inputs: command === APPLY ? TYPED : ["scan"] });
      assert.deepEqual([r.titles, r.approvals], [[command === APPLY ? "REFUSED" : "DAEMON NEEDS A RESTART"], []]);
      assert.match(r.dialogs[0], /older version[\s\S]*Restart[\s\S]*Nothing ran/);
      assert.doesNotMatch(r.dialogs[0], /another repo|unknown repo/);
      assert.deepEqual(sent, ["/plan"]);
      assert.equal(ran(root).length, count);
    } finally {
      old.close();
      daemon.close();
      if (saved === undefined) delete process.env.AUERNYX_PORT;
      else process.env.AUERNYX_PORT = saved;
    }
  }
});

test("a repo opened through a symlink is still the same repo", async () => {
  const root = makeRepo();
  const link = `${root}-link`;
  fs.symlinkSync(root, link);
  const r = await vscode(link, root);
  assert.deepEqual(r.infos, ["Auernyx: Ran scanRepo."]);
});

test("another repo's daemon refuses the secret; only a read-only command may run locally, if picked", async () => {
  for (const [pick, count] of [["Dismiss", 0], ["Run locally", 1]] as const) {
    const [root, other] = [makeRepo(), makeRepo()];
    const r = await vscode(root, other, { pick });
    assert.deepEqual(r.titles, ["DAEMON DID NOT ACCEPT THE SECRET"]);
    assert.match(r.dialogs[0], /Nothing ran[\s\S]*another repo/);
    assert.equal(ran(other).length, 0);
    assert.equal(ran(root).length, count);
  }
  const [root, other] = [makeRepo(), makeRepo()];
  const r = await vscode(root, other, { pick: "Run locally", user: { command: APPLY, inputs: TYPED } });
  assert.deepEqual([r.titles, r.approvals, r.buttons], [["REFUSED"], [], [["Dismiss"]]]);
  assert.equal(ran(other).length + ran(root).length, 0);
});

test("a daemon that stops, or is swapped for another repo's, while the person approves runs nothing anywhere", () => withSharedSecret(async () => {
  for (const swap of [false, true]) {
    const [root, other] = [makeRepo(), makeRepo()];
    const first = await startTestDaemon(root, { writeEnabled: true, secret: "shared" });
    let second: TestDaemon | undefined;
    const saved = process.env.AUERNYX_PORT;
    process.env.AUERNYX_PORT = String(first.port);
    try {
      const r = await runVsCode(root, (run) => run(), "Run locally", {
        command: APPLY,
        inputs: TYPED,
        onApprove: async () => {
          if (swap) {
            second = await startTestDaemon(other, { writeEnabled: true, secret: "shared" });
            process.env.AUERNYX_PORT = String(second.port);
          } else {
            first.server.closeAllConnections();
            await new Promise((resolve) => first.server.close(resolve));
          }
          return "Approve";
        },
      });
      assert.match(r.dialogs[0], swap ? /daemon_changed[\s\S]*Nothing ran/ : /daemon_gone[\s\S]*Nothing ran/);
      assert.deepEqual(r.buttons, [["Dismiss"]]);
      assert.equal(ran(root).length + ran(other).length, 0);
    } finally {
      second?.close();
      first.close();
      if (saved === undefined) delete process.env.AUERNYX_PORT;
      else process.env.AUERNYX_PORT = saved;
    }
  }
}));

test("a daemon with receipts turned off still names its repo", async () => {
  const root = makeRepo();
  fs.writeFileSync(path.join(root, "config", "auernyx.config.json"), JSON.stringify({ receiptsEnabled: false }));
  const r = await vscode(root, root);
  assert.deepEqual([r.dialogs, r.infos], [[], ["Auernyx: Ran scanRepo."]]);
});

test("a read-only daemon, too low a risk tolerance and a missing approver each get advice that fits", async () => {
  // The daemon reads the write setting per request, so turn it off once the repo is sealed.
  const sealed = makeRepo();
  const daemon = await startTestDaemon(sealed, { writeEnabled: true });
  const saved = process.env.AUERNYX_PORT;
  process.env.AUERNYX_PORT = String(daemon.port);
  try {
    const r = await runVsCode(sealed, (run) => { process.env.AUERNYX_WRITE_ENABLED = "0"; return run(); }, "Dismiss", { command: APPLY, inputs: TYPED });
    assert.match(r.dialogs[0], /daemon was started without writes enabled[\s\S]*Restart the daemon/);
  } finally {
    daemon.close();
    if (saved === undefined) delete process.env.AUERNYX_PORT;
    else process.env.AUERNYX_PORT = saved;
  }

  const lowRisk = makeGitRepoRoot(CAPS); // default policy: WITHIN_TOLERANCE
  const r = await vscode(lowRisk, null, { user: { command: APPLY, inputs: ["skjoldr export baseline", ...TYPED.slice(1), "APPLY"] } });
  assert.match(r.dialogs[0], /risk_tolerance_insufficient[\s\S]*enable-riskTolerance-controlled/);

  const noApprover = makeGitRepoRoot(CAPS); // not sealed yet, so the config may still change
  fs.writeFileSync(path.join(noApprover, "config", "auernyx.config.json"), "{}");
  execFileSync("git", ["commit", "-qam", "no approver"], { cwd: noApprover });
  const n = await vscode(noApprover, null, { user: { command: APPLY, inputs: TYPED.slice(0, 2) } });
  assert.match(n.dialogs[0], /approverIdentity not configured[\s\S]*Set governance\.approverIdentity/);
});
