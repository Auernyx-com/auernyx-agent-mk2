import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawn, spawnSync } from "child_process";

// tools/run-tests.mjs gives each test run its own temp folder and deletes it.
// These run the real script on one tiny test file that leaves a file behind.

const runner = path.resolve(__dirname, "..", "..", "tools", "run-tests.mjs");

function setUp(body: string, base = fs.mkdtempSync(path.join(os.tmpdir(), "mk2-runner-test-"))) {
  const tempParent = path.join(base, "tmp");
  const usedDirFile = path.join(base, "used-dir.txt");
  const testFile = path.join(base, "sample.test.js");
  fs.mkdirSync(tempParent);
  fs.writeFileSync(
    testFile,
    `const fs = require("fs"), os = require("os"), path = require("path");
require("node:test")("sample", () => {
  fs.writeFileSync(${JSON.stringify(usedDirFile)}, os.tmpdir());
  fs.writeFileSync(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "left-")), "file.txt"), "x");
  ${body}
});
`
  );
  const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: tempParent, TEMP: tempParent, TMP: tempParent };
  // Set by the outer test run; with it the inner run reports to the outer one.
  delete env.NODE_TEST_CONTEXT;
  return { base, tempParent, usedDirFile, testFile, env };
}

function runWith(body: string): { status: number | null; leftovers: string[]; usedDir: string } {
  const s = setUp(body);
  const result = spawnSync(process.execPath, [runner, s.testFile], { env: s.env, encoding: "utf8" });
  return {
    status: result.status,
    leftovers: fs.readdirSync(s.tempParent),
    usedDir: fs.readFileSync(s.usedDirFile, "utf8"),
  };
}

test("a passing run exits 0 and leaves nothing in the temp folder", () => {
  const r = runWith("");
  assert.match(path.basename(r.usedDir), /^mk2-run-/);
  assert.equal(r.status, 0);
  assert.deepEqual(r.leftovers, []);
});

test("a failing run still fails, and still leaves nothing behind", () => {
  const r = runWith(`throw new Error("on purpose");`);
  assert.match(path.basename(r.usedDir), /^mk2-run-/);
  assert.equal(r.status, 1);
  assert.deepEqual(r.leftovers, []);
});

test("no test looks at this PC's own key file, and neither does a program it starts", () => {
  const core = JSON.stringify(path.resolve(__dirname, "..", "core", "signedApproval.js"));
  const looksAt = `new (require(${core}).SignedApprovals)().approversFile`;
  const r = runWith(`
  const child = require("child_process").execFileSync(process.execPath, ["-p", ${JSON.stringify(looksAt)}], { encoding: "utf8" }).trim();
  for (const file of [${looksAt}, child]) if (!file.startsWith(os.tmpdir())) throw new Error(file);`);
  assert.equal(r.status, 0);
});

// A copy of the runner in its own small repo, so its default file list is ours.
test("a checkout folder with [ ] in its name works, and flags keep the default files", () => {
  const repo = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mk2-runner-test-")), "mk2 [1]");
  fs.mkdirSync(path.join(repo, "tools"), { recursive: true });
  fs.mkdirSync(path.join(repo, "dist", "tests"), { recursive: true });
  for (const file of ["run-tests.mjs", "no-approvers-file.cjs"]) {
    fs.copyFileSync(path.join(path.dirname(runner), file), path.join(repo, "tools", file));
  }
  fs.writeFileSync(
    path.join(repo, "dist", "tests", "sample.test.js"),
    `const t = require("node:test"); t("wanted", () => {}); t("other", () => { throw new Error("must be filtered out"); });`
  );
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [path.join(repo, "tools", "run-tests.mjs"), ...args], { env, encoding: "utf8" });

  const filtered = run("--test-name-pattern=wanted", "--test-reporter=tap");
  assert.equal(filtered.status, 0, filtered.stdout + filtered.stderr);
  assert.match(filtered.stdout, /ok \d+ - wanted/);
  assert.equal(run().status, 1, "without the flag the failing test runs too");
});

for (const signal of ["SIGHUP", "SIGTERM", "SIGINT"] as const) {
  test(`${signal} stops the run, fails it, and leaves nothing behind`, { skip: process.platform === "win32" }, async () => {
    const s = setUp(`return new Promise((resolve) => setTimeout(resolve, 60000));`);
    const child = spawn(process.execPath, [runner, s.testFile], { env: s.env, stdio: "ignore" });
    const closed = new Promise<number | null>((resolve) => child.on("close", resolve));
    const deadline = Date.now() + 20000;
    while (!fs.existsSync(s.usedDirFile) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    assert.ok(fs.existsSync(s.usedDirFile), "the sample test never started");
    child.kill(signal);
    const code = await closed;
    assert.notEqual(code, null, "the runner itself must survive the signal to clean up");
    assert.notEqual(code, 0);
    assert.deepEqual(fs.readdirSync(s.tempParent), []);
  });
}
