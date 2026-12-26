import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "fs";
import * as path from "path";
import { spawn } from "child_process";
import { ensureGenesisRecord } from "../core/provenance";
import { makeGitRepoRoot, startTestDaemon } from "./helpers/testDaemon";

const CLI = path.join(__dirname, "..", "clients", "cli", "auernyx.js");
const APPROVED = ["--reason", "test", "--identity", "Test Approver"];
const NEEDS_PATH = "search doc needs one file path. Put quotes around a path with spaces. Nothing ran.\n";

function cli(root: string, args: string[], port?: number) {
  return new Promise<{ code: number | null; out: string; err: string }>((resolve, reject) => {
    const env = { ...process.env };
    for (const k of Object.keys(env)) if (k.startsWith("AUERNYX_")) delete env[k];
    const child = spawn(process.execPath, [CLI, ...args, ...(port ? [] : ["--no-daemon"])], {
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

for (const via of ["local", "daemon"]) {
  // The test daemon runs in this process, so it was not started in its repo.
  const withRepo = (name: string, body: (root: string, run: (...args: string[]) => ReturnType<typeof cli>) => Promise<void>) =>
    test(`CLI (${via}): ${name}`, async () => {
      const root = fs.realpathSync(makeGitRepoRoot(["scanRepo", "searchDocPreview", "searchDocApply"]));
      ensureGenesisRecord(root, { writeEnabled: true });
      const daemon = via === "daemon" ? await startTestDaemon(root, { writeEnabled: true }) : null;
      try {
        await body(root, (...args) => cli(root, args, daemon?.port));
      } finally {
        daemon?.close();
      }
    });
  const index = (root: string) => path.join(root, "docs", "SEARCH.md");

  withRepo("scan reads a relative folder from the repo", async (root, run) => {
    fs.mkdirSync(path.join(root, "docs"));
    for (const [folder, expected] of [[".", root], ["docs", path.join(root, "docs")]]) {
      const r = await run("scan", folder);
      assert.equal(r.code, 0, r.err);
      assert.ok(r.out.includes(`"root": ${JSON.stringify(expected)}`), r.out);
    }
    assert.match((await run("scan", "..")).err, /scan_root_not_allowed/);
  });

  withRepo("search doc preview sends the path and never writes", async (root, run) => {
    for (const args of [["doc", "preview", "docs/a.md"], ["docs", "docs/a.md"], ["doc", "preview", "docs/a.md", ...APPROVED, "--apply"]]) {
      const r = await run("search", ...args);
      assert.equal(r.code, 0, r.err);
      assert.match(r.out, /"targetDocPath": "docs\/a\.md"/);
      assert.equal(fs.existsSync(index(root)), false);
    }
  });

  withRepo("search doc apply writes only with a reason, an identity and --apply", async (root, run) => {
    const apply = ["search", "doc", "apply", "docs/my file.md"];
    assert.equal((await run(...apply)).code, 4);
    assert.equal((await run(...apply, "--apply", "--reason", "test")).code, 4);
    const preview = await run(...apply, ...APPROVED);
    assert.equal(preview.code, 0, preview.err);
    assert.equal(fs.existsSync(index(root)), false);

    const r = await run(...apply, ...APPROVED, "--apply");
    assert.equal(r.code, 0, r.err);
    assert.equal(fs.readFileSync(index(root), "utf8"), "# Search Index\n\n- docs/my file.md\n");
  });

  withRepo("search doc apply writes one entry per file, and keeps its title", async (root, run) => {
    fs.mkdirSync(path.join(root, "docs"));
    const before = "# Search Index\n\n- docs/a.md | Doc A\n";
    fs.writeFileSync(index(root), before);
    for (const typed of ["docs/a.md", "./docs/a.md", path.join(root, "docs", "a.md")]) {
      const r = await run("search", "doc", "apply", typed, ...APPROVED, "--apply", "--allow-dirty");
      assert.equal(r.code, 0, r.err);
      assert.equal(fs.readFileSync(index(root), "utf8"), before, typed);
    }
    // The repo reached through a link, for a file that exists and one in a folder that doesn't yet.
    const link = `${root}-link`;
    fs.symlinkSync(root, link);
    for (const typed of ["docs/a.md", "new/b.md"]) {
      const r = await run("search", "doc", "preview", path.join(link, typed));
      assert.equal(r.code, 0, r.err);
      assert.ok(r.out.includes(`"targetDocPath": "${typed}"`), r.out);
    }
    for (const outside of ["../a.md", path.join(path.dirname(root), "a.md"), "."]) {
      const r = await run("search", "doc", "apply", outside, ...APPROVED, "--apply", "--allow-dirty");
      assert.equal(r.code, 3, outside);
      assert.match(r.err, /invalid_doc_path/);
    }
    assert.equal(fs.readFileSync(index(root), "utf8"), before);
  });

  withRepo("a file named apply.md does not pick the write command", async (root, run) => {
    const r = await run("search", "doc", "apply.md", ...APPROVED, "--apply");
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /"targetDocPath": "apply\.md"/);
    assert.equal(fs.existsSync(index(root)), false);
  });

  withRepo("search doc without exactly one path says so and runs nothing", async (root, run) => {
    for (const args of [["preview"], ["apply"], [], ["preview", " "], ["preview", "docs/a.md", "Title"], ["apply", "docs/a.md", "Title"]]) {
      assert.deepEqual(await run("search", "doc", ...args, ...APPROVED, "--apply"), { code: 1, out: "", err: NEEDS_PATH }, args.join(" "));
    }
    assert.equal(fs.existsSync(index(root)), false);
  });
}
