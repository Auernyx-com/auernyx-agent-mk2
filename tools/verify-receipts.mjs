// Re-check every governance receipt's fingerprint (receipt_hash_sha256), and that
// no receipt is missing.
//
// Usage: npm run compile && npm run verify:receipts [-- <receipts dir>]
// Default dir: .auernyx/receipts (each run writes <runId>/governance.json).
//
// Fail-closed: exits 1 on anything that isn't VALID or on the list of old
// receipts, and when there is nothing to verify. Missing receipts are found two
// ways: a run folder without governance.json, and a run named in the audit ledger
// (<repo>/logs/ledger.ndjson) without a folder.
//
// Receipts from before receipt_hash_version 2 (2026-11-10) can't be re-derived.
// They pass only if config/legacy-receipts.json names them with the SHA-256 of
// their governance.json: { "receipts": { "<runId>": "<sha256>" } }

import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { verifyReceiptHash } = require(path.join(process.cwd(), "dist", "core", "receiptHash.js"));

const dir = path.resolve(process.argv[2] ?? path.join(".auernyx", "receipts"));
const repoRoot = path.resolve(dir, "..", "..");
const sha256 = (data) => createHash("sha256").update(data).digest("hex");

const legacyPath = path.join(repoRoot, "config", "legacy-receipts.json");
const legacy = fs.existsSync(legacyPath) ? JSON.parse(fs.readFileSync(legacyPath, "utf8")).receipts ?? {} : {};

function check(runDir) {
    const file = path.join(runDir, "governance.json");
    if (!fs.existsSync(file)) return { status: "MISSING", reason: "no governance.json (the run was cut off, or the file was deleted)" };
    let raw;
    let result;
    try {
        raw = fs.readFileSync(file);
        result = verifyReceiptHash(JSON.parse(raw.toString("utf8")));
    } catch (e) {
        return { status: "UNREADABLE", reason: e.message };
    }
    if (result.status === "LEGACY_UNVERSIONED") {
        return legacy[path.basename(runDir)] === sha256(raw)
            ? { status: "LEGACY_LISTED" }
            : { status: "LEGACY_UNVERSIONED", reason: "no receipt_hash_version, and not on the list of old receipts" };
    }
    // Covers the fields the fingerprint leaves out. Not there after a corrected record.
    const side = `${file}.sha256`;
    if (result.status === "VALID" && fs.existsSync(side) && fs.readFileSync(side, "utf8").trim() !== sha256(raw)) {
        return { status: "MISMATCH", reason: "the file does not match governance.json.sha256" };
    }
    return result;
}

const results = new Map();
if (fs.existsSync(dir)) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.isDirectory()) results.set(e.name, check(path.join(dir, e.name)));
    }
}

const ledgerPath = path.join(repoRoot, "logs", "ledger.ndjson");
if (fs.existsSync(ledgerPath)) {
    for (const line of fs.readFileSync(ledgerPath, "utf8").split("\n")) {
        let entry;
        try {
            entry = JSON.parse(line);
        } catch {
            continue; // the memory check reports a damaged ledger
        }
        const runId = entry?.data?.receipt?.runId;
        if (typeof runId === "string" && !results.has(runId)) {
            results.set(runId, { status: "MISSING", reason: "the audit ledger names this run, but its receipt is gone" });
        }
    }
}

const counts = {};
let bad = 0;
for (const [runId, result] of [...results].sort(([a], [b]) => (a < b ? -1 : 1))) {
    counts[result.status] = (counts[result.status] ?? 0) + 1;
    if (result.status === "VALID" || result.status === "LEGACY_LISTED") continue;
    bad++;
    const detail = result.reason ?? (result.status === "MISMATCH" ? `expected=${result.expected} actual=${result.actual}` : `version=${result.version}`);
    console.log(`${result.status.padEnd(18)} ${runId} ${detail}`);
}

console.log(`\n${results.size} receipt(s): ` + Object.entries(counts).map(([k, n]) => `${k}=${n}`).join(" "));
if (!results.size) {
    console.error(`No receipts in ${dir}: nothing was verified.`);
    process.exit(1);
}
if (bad) {
    console.error(`${bad} receipt(s) failed verification.`);
    process.exit(1);
}
