import assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { execFileSync, spawn } from "child_process";
import { approvalKeyAccept } from "../../capabilities/approvalKeyAccept";
import { governanceUnlock } from "../../capabilities/governanceUnlock";
import { mondayInfractionReview } from "../../capabilities/mondayInfractionReview";
import { proposeFixes } from "../../capabilities/proposeFixes";
import { provenanceReseal } from "../../capabilities/provenanceReseal";
import { Ledger } from "../../core/ledger";
import { planForIntent, type Plan } from "../../core/planner";
import { createPolicy } from "../../core/policy";
import { ensureGenesisRecord } from "../../core/provenance";
import { createRouter } from "../../core/router";
import { runLifecycle } from "../../core/runLifecycle";
import { approvalText, SignedApprovals, stepToSign } from "../../core/signedApproval";
import { appendKeyRecord, logKeyRecord, planKeyAccept, type KeyChange, type KeyChangeReason } from "../../core/signingRecords";
import { makeSigning, sign, UID } from "./signing";
import { makeGitRepoRoot, type TestDaemon } from "./testDaemon";

// A sealed repo with a trusted key, and what it takes to sign and run a command in it.

process.env.AUERNYX_WRITE_ENABLED = "1";

export const APPROVER = "Test Approver";
export const ELEVATE = { apply: true, suggestionId: "enable-riskTolerance-controlled" };
const CAPS = { governanceUnlock, proposeFixes, provenanceReseal, approvalKeyAccept, mondayInfractionReview };

export type Signing = ReturnType<typeof makeSigning>;

// accept: false leaves the key file in place, but not accepted yet.
export function setUp(options: { now?: () => number; accept?: boolean; keyName?: string; validAfter?: string } = {}) {
  const keys = makeSigning(options.keyName, options.validAfter);
  const root = makeGitRepoRoot(Object.keys(CAPS));
  ensureGenesisRecord(root, { writeEnabled: true });
  const signing = new SignedApprovals({ approversFile: keys.approversFile, trustedUid: UID, now: options.now });
  const s = { keys, root, signing, router: createRouter(createPolicy(root), CAPS as any, signing) };
  if (options.accept !== false) acceptNow(s);
  return s;
}

// Accepts the key in the key file without a run: for tests that are about something else.
export function acceptNow(s: Setup, key = s.keys.key, why?: KeyChangeReason) {
  const { plan, number, keyChange } = numberFor(s, "signing accept-key", { apply: true, ...(why ? { why } : {}) });
  const approval = signFor(s.root, plan, number, key, undefined, undefined, keyChange);
  const step = stepToSign(plan)!;
  const signed = s.signing.check({ repoRoot: s.root, capability: step.tool.name, planId: plan.planId, stepId: step.id }, step.input, approval)!;
  const accept = planKeyAccept(s.root, signed.key, why, s.signing.now());
  assert.equal(accept.state, "ready");
  const record = appendKeyRecord(s.root, accept as any, { ...signed, keyChange: signed.keyChange! }, { why: why ?? "start", reason: "test", approvedBy: APPROVER });
  assert.equal(logKeyRecord({ sessionId: "test", ledger: new Ledger(s.root) }, record), true);
  return record;
}
export type Setup = ReturnType<typeof setUp>;

export const approvalFor = (reason = "test") => ({
  approvedBy: "human" as const, at: new Date().toISOString(), reason, identity: APPROVER,
  apply: true, confirm: "APPLY" as const, stepId: "step-1", acknowledgedRollbackPointIds: ["rb-1"],
});

export function signFor(root: string, plan: Plan, number: string, key: string, approval: any = approvalFor(), namespace?: string, keyChange?: KeyChange) {
  const step = stepToSign(plan)!;
  const text = approvalText({ repoRoot: root, capability: step.tool.name, planId: plan.planId, stepId: step.id }, approval, number, keyChange);
  return { ...approval, signature: { number, value: sign(text, key, namespace), ...(keyChange ? { keyChange } : {}) } };
}

export function numberFor(s: Setup, intent: string, input: unknown): { plan: Plan; number: string; keyChange?: KeyChange } {
  const plan = planForIntent(s.router, intent, input);
  const answer = s.signing.forPlan(plan, s.root);
  assert.equal(answer?.state, "on", JSON.stringify(answer));
  return { plan, ...(answer as { number: string; keyChange?: KeyChange }) };
}

export const run = (s: Setup, intent: string, input: unknown, approval: any) => runLifecycle({
  router: s.router, ctx: { repoRoot: s.root, sessionId: "test", ledger: new Ledger(s.root) }, intent, input, stepApprovals: [approval],
});


// A daemon keeps its lock until its process ends, so a restart inside a test has to
// drop it. Other test files run in other processes, with their own locks.
export function stop(daemon: TestDaemon) {
  daemon.close();
  for (const name of fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("auernyx-mk2-daemon-"))) {
    const lock = path.join(os.tmpdir(), name);
    let holder = "";
    try { holder = fs.readFileSync(lock, "utf8"); } catch { /* another test's lock, gone meanwhile */ }
    if (holder.startsWith(`${process.pid} `)) fs.rmSync(lock);
  }
}

export const asDaemon = (k: Signing) => new SignedApprovals({ approversFile: k.approversFile, trustedUid: UID });

export const PASSPHRASE = "throw away";
const DIST = path.join(__dirname, "..", "..");
// Runs a command in a terminal of its own and types the passphrase when asked.
const IN_TERMINAL = `
import os, pty, sys
pid, fd = pty.fork()
if pid == 0: os.execvp(sys.argv[2], sys.argv[2:])
seen, typed = b"", False
while True:
    try: chunk = os.read(fd, 4096)
    except OSError: break
    if not chunk: break
    seen += chunk
    if not typed and b"Enter passphrase" in seen:
        typed = True
        os.write(fd, sys.argv[1].encode() + b"\\n")
sys.stdout.buffer.write(seen)
sys.exit(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]))
`;

// The CLI has no way to name another key file, so a test loads one in before it starts.
export function cli(s: Setup, options: { port?: number; passphrase?: string; terminal?: boolean; words?: string[]; identity?: string; apply?: boolean } = {}) {
  const preload = path.join(s.keys.dir, "preload.js");
  fs.writeFileSync(preload, `
    const m = require(${JSON.stringify(path.join(DIST, "core", "signedApproval.js"))});
    const Real = m.SignedApprovals;
    m.SignedApprovals = class extends Real { constructor() { super({ approversFile: ${JSON.stringify(s.keys.approversFile)}, trustedUid: ${UID} }); } };
  `);
  const args = [process.execPath, "-r", preload, path.join(DIST, "clients", "cli", "auernyx.js"),
    ...(options.words ?? ["propose", "apply", ELEVATE.suggestionId]), "--reason", "test \u202e reason", ...(options.identity === "" ? [] : ["--identity", options.identity ?? APPROVER]), ...(options.apply === false ? [] : ["--apply", "--confirm", "APPLY"]),
    ...(options.port ? [] : ["--local"])];
  // DISPLAY: on a desktop ssh-keygen would rather open a window than ask in the terminal.
  const env: NodeJS.ProcessEnv = { ...process.env, DISPLAY: ":99", HOME: s.keys.dir, AUERNYX_WRITE_ENABLED: "1" };
  if (options.port) Object.assign(env, { AUERNYX_HOST: "127.0.0.1", AUERNYX_PORT: String(options.port) });
  const [command, ...rest] = options.terminal === false ? args : ["python3", "-c", IN_TERMINAL, options.passphrase ?? PASSPHRASE, ...args];
  return new Promise<{ code: number | null; out: string }>((resolve, reject) => {
    // detached: without IN_TERMINAL there is no terminal at all, also when the tests run in one
    const child = spawn(command, rest, { cwd: s.root, env, timeout: 30_000, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout!.on("data", (c) => (out += c));
    child.stderr!.on("data", (c) => (out += c));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, out }));
  });
}

export function setUpCli(options: { accept?: boolean; validAfter?: string } = {}): Setup {
  const s = setUp({ ...options, keyName: path.join(".config", "auernyx", "approver_key") });
  // Added after the key was accepted, so that needed no terminal.
  execFileSync("/usr/bin/ssh-keygen", ["-q", "-p", "-P", "", "-N", PASSPHRASE, "-f", s.keys.key]);
  return s;
}

