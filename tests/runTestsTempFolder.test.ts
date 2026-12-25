import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawnSync } from "child_process";

// tools/run-tests.mjs gives each test run its own temp folder and deletes it.
// These run the real script on one tiny test file that leaves a file behind.

const runner = path.resolve(__dirname, "..", "..", "tools", "run-tests.mjs");

function runWith(body: string): { status: number | null; leftovers: string[]; usedDir: string } {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "mk2-runner-test-"));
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
  const result = spawnSync(process.execPath, [runner, testFile], { env, encoding: "utf8" });
  return {
    status: result.status,
    leftovers: fs.readdirSync(tempParent),
    usedDir: fs.readFileSync(usedDirFile, "utf8"),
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
