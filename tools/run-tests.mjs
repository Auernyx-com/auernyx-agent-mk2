// Runs the compiled test suite inside its own temp folder and deletes that
// folder afterwards, pass or fail. Most tests make throwaway repos in the
// system temp folder and never remove them: about 17,000 files per full run,
// enough to fill /tmp after some 50 runs and break other programs.
//
// Usage: node tools/run-tests.mjs [test files...]   (default: every dist/tests/*.test.js)

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const testDir = path.join(repoRoot, "dist", "tests");

let files = process.argv.slice(2);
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

// TMPDIR is read on Linux and macOS, TEMP and TMP on Windows.
const child = spawn(process.execPath, ["--test", ...files], {
  stdio: "inherit",
  env: { ...process.env, TMPDIR: tempDir, TEMP: tempDir, TMP: tempDir },
});

// Pass a stop request on and wait for the tests to end, so the folder still goes.
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => child.kill(signal));
}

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
