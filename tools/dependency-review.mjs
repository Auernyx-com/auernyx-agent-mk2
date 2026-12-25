// Checks the npm packages a pull request changes, one by one, with the
// analyzeDependency capability (through the CLI, like every other run).
//
// Usage: node tools/dependency-review.mjs <base commit> <head commit> <report.md>
// Needs `npm run compile` first. Exit 0 only if every changed package was
// really checked and none was rejected. Finding nothing to check is a failure.

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

const [base, head, reportFile] = process.argv.slice(2);
if (!base || !head || !reportFile) {
  console.error("Usage: node tools/dependency-review.mjs <base commit> <head commit> <report.md>");
  process.exit(1);
}

function readJson(commit, file) {
  const r = spawnSync("git", ["show", `${commit}:${file}`], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git can't read ${file} at ${commit}: ${(r.stderr || r.error?.message || "").trim()}`);
  return JSON.parse(r.stdout);
}

function directNames(pkg) {
  return ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"].flatMap((k) => Object.keys(pkg[k] ?? {}));
}

// Where a package sits in the lock file -> its version.
function lockVersions(lock) {
  if (!lock.packages) throw new Error("package-lock.json has no \"packages\" list");
  return new Map(Object.entries(lock.packages).filter(([where, p]) => where && p.version).map(([where, p]) => [where, p.version]));
}

function changedPackages() {
  const before = lockVersions(readJson(base, "package-lock.json"));
  const after = lockVersions(readJson(head, "package-lock.json"));
  const oldNames = new Set(directNames(readJson(base, "package.json")));
  const newNames = new Set(directNames(readJson(head, "package.json")));

  const direct = [];
  for (const name of newNames) {
    const from = oldNames.has(name) ? before.get(`node_modules/${name}`) : undefined;
    const to = after.get(`node_modules/${name}`);
    if (from !== to || !to) direct.push({ name, from, to });
  }
  const indirect = new Map();
  for (const [where, to] of after) {
    const name = where.split("node_modules/").pop();
    const from = before.get(where);
    if (from !== to && !direct.some((d) => where === `node_modules/${d.name}`)) indirect.set(`${name} ${from} ${to}`, { name, from, to });
  }
  // A security update can change only the lock file: then those are what to check.
  return direct.length > 0 ? { check: direct, unchecked: indirect.size } : { check: [...indirect.values()], unchecked: 0 };
}

function analyze({ name, from, to }) {
  if (!to) return { problem: "not in the head package-lock.json" };
  if (!from) return { problem: "new package, nothing to compare it with: check it by hand" };
  const cli = path.join("dist", "clients", "cli", "auernyx.js");
  const r = spawnSync(process.execPath, [cli, "analyze", "dependency", "--no-daemon", "--package", name, "--from", from, "--to", to],
    { encoding: "utf8", timeout: 120000 });
  let answer;
  try {
    answer = JSON.parse(r.stdout).result[0].output;
  } catch {
    return { problem: `the check gave no answer (exit code ${r.status}): ${(r.stderr || r.error?.message || "").trim().split("\n")[0]}` };
  }
  const reasons = Array.isArray(answer.evidence) ? answer.evidence : [];
  if (r.status !== 0 || answer.ok !== true) return { problem: reasons[0] ?? `the check failed (exit code ${r.status})` };
  if (answer.packageName !== name || answer.newVersion !== to) return { problem: "the check answered for another package" };
  return { risk: answer.riskLevel, recommendation: answer.recommendation, reasons };
}

// Text from the registry goes into a comment: no tables broken, nobody notified.
const cell = (s) => String(s).replace(/[\r\n]+/g, " ").replace(/[|`<>\[\]]/g, " ").replace(/@/g, "@\u200b").trim();

const lines = ["## Auernyx dependency check", ""];
let failed = false;
try {
  const { check, unchecked } = changedPackages();
  if (check.length === 0) throw new Error("no changed npm package was found in this pull request, so nothing was checked");
  lines.push("| Package | From | To | Risk | Recommendation | Why |", "|---|---|---|---|---|---|");
  for (const p of check) {
    const r = analyze(p);
    if (r.problem || r.recommendation === "reject") failed = true;
    const result = r.problem ? ["unknown", "**CHECK FAILED**", cell(r.problem)] : [cell(r.risk), `**${cell(r.recommendation)}**`, r.reasons.map(cell).join("<br>")];
    lines.push(`| ${[cell(p.name), cell(p.from ?? "-"), cell(p.to ?? "-"), ...result].join(" | ")} |`);
  }
  if (unchecked > 0) lines.push("", `NOTE: ${unchecked} package(s) that these bring along also changed in package-lock.json. They were not checked.`);
} catch (err) {
  failed = true;
  lines.push(`**CHECK FAILED:** ${cell(err.message)}`);
}
lines.push("", failed ? "Result: **FAILED**. Don't merge on this check alone." : "Result: every changed package above was checked. A person still decides.");

fs.writeFileSync(reportFile, lines.join("\n") + "\n");
console.log(lines.join("\n"));
process.exitCode = failed ? 1 : 0;
