// Runs the compiled test suite inside its own temp folder and deletes that
// folder afterwards, pass or fail. Most tests make throwaway repos in the
// system temp folder and never remove them: about 17,000 files per full run,
// enough to fill /tmp after some 50 runs and break other programs.
//
// Usage: node tools/run-tests.mjs [node test flags] [test files...]
//   Default files: every dist/tests/*.test.js. Write a flag's value with "=",
//   as in: npm test -- --test-name-pattern=ledger

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const testDir = path.join(repoRoot, "dist", "tests");

const args = process.argv.slice(2);
const flags = args.filter((arg) => arg.startsWith("-"));
let files = args.filter((arg) => !arg.startsWith("-")).map((file) => path.resolve(file));
if (files.length === 0 && fs.existsSync(testDir)) {
  files = fs
    .readdirSync(testDir)
    .filter((name) => name.endsWith(".test.js"))
    .sort()
    .map((name) => path.join(testDir, name));
}
// No tests found must never look like a pass.
if (files.length === 0) {
  console.error(`No compiled tests in ${testDir}. Run "npm test", which compiles them first.`);
  process.exit(1);
}

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "mk2-run-"));

function cleanUp() {
  try {
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (err) {
    console.error(`Could not delete the test temp folder ${tempDir}: ${err.message}`);
  }
}

// node --test reads file names as patterns, so a checkout folder like "mk2[1]"
// would match nothing. Names relative to the repo leave that folder out.
const names = files.map((file) => path.relative(repoRoot, file).split(path.sep).join("/"));

// NODE_OPTIONS also reaches the CLIs and daemons that tests start. In quotes, for a
// checkout folder with a space, and with "/", because a backslash is an escape there.
const preload = path.join(repoRoot, "tools", "no-approvers-file.cjs").split(path.sep).join("/");
const nodeOptions = `${process.env.NODE_OPTIONS ?? ""} --require "${preload}"`.trim();

// TMPDIR is read on Linux and macOS, TEMP and TMP on Windows.
const child = spawn(process.execPath, ["--test", ...flags, ...names], {
  cwd: repoRoot,
  stdio: "inherit",
  env: { ...process.env, TMPDIR: tempDir, TEMP: tempDir, TMP: tempDir, NODE_OPTIONS: nodeOptions },
});

// Pass a stop request on and wait for the tests to end, so the folder still goes.
// SIGHUP is a closed terminal. node --test stops its own test processes on
// SIGTERM but not on SIGHUP, so it gets SIGTERM for both.
process.on("SIGINT", () => child.kill("SIGINT"));
process.on("SIGTERM", () => child.kill("SIGTERM"));
process.on("SIGHUP", () => child.kill("SIGTERM"));

child.on("error", (err) => {
  console.error(`Could not start the tests: ${err.message}`);
  cleanUp();
  process.exit(1);
});

child.on("close", (code) => {
  cleanUp();
  // code is null when a signal ended the tests: that is not a pass either.
  process.exit(code ?? 1);
});
