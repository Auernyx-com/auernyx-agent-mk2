import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";

// The public Worker (worker.js) is an ES module in a CommonJS package, so each
// run copies it into its own folder and calls it there with fake bindings.
const repo = path.resolve(__dirname, "..", "..");

type Answer = { status: number; cors: string | null; body: Record<string, unknown> };

function askStatus(env: string): Answer {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "worker-status-"));
  try {
    for (const file of ["worker.js", "feneris-trap.js"]) fs.copyFileSync(path.join(repo, file), path.join(dir, file));
    fs.writeFileSync(path.join(dir, "package.json"), '{"type":"module"}');
    fs.writeFileSync(
      path.join(dir, "ask.js"),
      `import worker from "./worker.js";
const AI = {};
const AVRS_DATA = { list: async () => ({ objects: [{}, {}] }) };
const res = await worker.fetch(new Request("https://worker.test/api/status"), ${env}, { waitUntil() {} });
console.log(JSON.stringify({ status: res.status, cors: res.headers.get("Access-Control-Allow-Origin"), body: await res.json() }));
`
    );
    const run = spawnSync(process.execPath, ["ask.js"], { cwd: dir, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    return JSON.parse(run.stdout) as Answer;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("public status answers 200 when both bindings are there", () => {
  const answer = askStatus("{ AI, AVRS_DATA }");
  assert.equal(answer.status, 200);
  assert.equal(answer.body.system_state, "WITHIN_TOLERANCE");
  assert.equal(answer.body.interactions_today, 2);
});

for (const [missing, env, interactions] of [
  ["AI", "{ AVRS_DATA }", 2],
  ["AVRS_DATA", "{ AI }", null],
  ["both", "{}", null],
] as const) {
  test(`public status answers 503 FAILED_CLOSED when bindings are missing: ${missing}`, () => {
    const answer = askStatus(env);
    assert.equal(answer.status, 503);
    assert.equal(answer.body.system_state, "FAILED_CLOSED");
    assert.equal(answer.body.interactions_today, interactions);
    assert.equal(answer.cors, "*", "the page can only read the 503 with this header");
  });
}
