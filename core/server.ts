import { capabilityRequiresApproval, createPolicy, getCapabilityMeta, isKnownCapability, loadAllowlist } from "./policy";
import { createState } from "./state";
import { Ledger } from "./ledger";
import { createRouter, Router } from "./router";
import { SignedApprovals, SIGNING_OFF_WARNING } from "./signedApproval";
import type { KeyLimit } from "./signingRecords";
import { loadConfig } from "./config";
import { ApprovalRequiredError, isValidApproval } from "./approvals";

import * as http from "http";
import { isAuernyxRepo, notAuernyxRepo } from "./sealState";
import * as os from "os";
import * as crypto from "crypto";

import { scanRepo } from "../capabilities/scanRepo";
import { searchDocPreview } from "../capabilities/searchDocPreview";
import { searchDocApply } from "../capabilities/searchDocApply";
import { fenerisPrep } from "../capabilities/fenerisPrep";
import { baselinePre } from "../capabilities/baselinePre";
import { baselinePost } from "../capabilities/baselinePost";
import { docker } from "../capabilities/docker";
import { memoryCheck } from "../capabilities/memoryCheck";
import { proposeFixes } from "../capabilities/proposeFixes";
import { governanceSelfTest } from "../capabilities/governanceSelfTest";
import { governanceUnlock } from "../capabilities/governanceUnlock";
import { provenanceReseal } from "../capabilities/provenanceReseal";
import { approvalKeyAccept } from "../capabilities/approvalKeyAccept";
import { rollbackKnownGood } from "../capabilities/rollbackKnownGood";
import { skjoldrFirewallStatus } from "../capabilities/skjoldrFirewallStatus";
import { skjoldrFirewallApplyProfile } from "../capabilities/skjoldrFirewallApplyProfile";
import { skjoldrFirewallApplyRulesetFile } from "../capabilities/skjoldrFirewallApplyRulesetFile";
import { skjoldrFirewallExportBaseline } from "../capabilities/skjoldrFirewallExportBaseline";
import { skjoldrFirewallRestoreBaseline } from "../capabilities/skjoldrFirewallRestoreBaseline";
import { skjoldrFirewallAdviseInboundRuleSets } from "../capabilities/skjoldrFirewallAdviseInboundRuleSets";
import { analyzeDependency } from "../capabilities/analyzeDependency";
import { mondayInfractionReview } from "../capabilities/mondayInfractionReview";
import { mondaySystemStatus } from "../capabilities/mondaySystemStatus";
import { mondayTier2Review } from "../capabilities/mondayTier2Review";
import { mondayOnboarding } from "../capabilities/mondayOnboarding";
import { wyerdTraderTradingCycle } from "../capabilities/wyerdTraderTradingCycle";
import { kennrDesignExtract } from "../capabilities/kennrDesignExtract";
import { kennrDesignDnaSynthesize } from "../capabilities/kennrDesignDnaSynthesize";
import { kennrDesignDiff } from "../capabilities/kennrDesignDiff";
import { skadiLeadScan } from "../capabilities/skadiLeadScan";
import { fenerisSecurityStatus } from "../capabilities/fenerisSecurityStatus";

import * as fs from "fs";
import * as path from "path";
import { getKintsugiPolicy, isRiskToleranceFailClosed, policyHash, readKintsugiPolicy, verifyKintsugiIntegrity } from "./kintsugi/memory";
import { runLifecycle } from "./runLifecycle";
import { checkProvenanceAudit, ensureGenesisRecord, verifyProvenance, activateJudgment, clearJudgment, appendProvenanceAudit, judgmentInForce, recordSealedCopyIfMissing } from "./provenance";
import { configuredDaemonSecret, loadOrCreateDaemonSecret } from "./daemonSecret";
import { checkRequestSource } from "./requestSource";
import { readGovernanceLock } from "./governanceLock";
import { lockedByMissingEntries } from "./ledgerTip";
import { infractionLogProblem } from "./feneris";
import { dispositionLogProblem, getTrulyOpenInfractions } from "./monday";
import { getModuleHealthStatus, moduleRegistryProblem, type ModuleState } from "./moduleRegistry";

export function daemonLockPathForRepo(repoRoot: string): string {
    const normalized = path.resolve(repoRoot).toLowerCase();
    const hash = crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 16);
    return path.join(os.tmpdir(), `auernyx-mk2-daemon-${hash}.lock`);
}

function tryReadPid(lockPath: string): number | undefined {
    try {
        const raw = fs.readFileSync(lockPath, "utf8").trim();
        const pid = Number(raw.split(/\s+/)[0]);
        return Number.isFinite(pid) && pid > 0 ? pid : undefined;
    } catch {
        return undefined;
    }
}

// Is the daemon that wrote this lock still running? EPERM means the process
// exists but belongs to someone else. That is the daemon if the lock file is
// theirs too. If the lock is ours, our daemon is gone and its number was reused.
export function lockHolderAlive(pid: number, lockOwner: number | undefined): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (e) {
        return (e as NodeJS.ErrnoException).code === "EPERM" && (process.getuid === undefined || lockOwner !== process.getuid());
    }
}

function acquireSingleInstanceLock(repoRoot: string): { lockPath: string; release: () => void } {
    const lockPath = daemonLockPathForRepo(repoRoot);
    try {
        const fd = fs.openSync(lockPath, "wx");
        fs.writeFileSync(fd, `${process.pid} ${new Date().toISOString()}`);
        fs.closeSync(fd);
    } catch {
        const pid = tryReadPid(lockPath);
        if (typeof pid === "number" && lockHolderAlive(pid, fs.statSync(lockPath, { throwIfNoEntry: false })?.uid)) {
            throw new Error("daemon_already_running");
        }
        // Stale lock: remove and retry once.
        try {
            fs.unlinkSync(lockPath);
        } catch {
            // ignore
        }
        const fd = fs.openSync(lockPath, "wx");
        fs.writeFileSync(fd, `${process.pid} ${new Date().toISOString()}`);
        fs.closeSync(fd);
    }

    let released = false;
    const release = () => {
        if (released) return;
        released = true;
        try {
            fs.unlinkSync(lockPath);
        } catch {
            // ignore
        }
    };

    return { lockPath, release };
}

export interface AuernyxCore {
    router: Router;
    ledger: Ledger;
    sessionId: string;
    signing: SignedApprovals;
}

export function createCore(repoRoot: string, signing = new SignedApprovals()): AuernyxCore {
    const state = createState();
    const policy = createPolicy(repoRoot);
    const cfg = loadConfig(repoRoot);
    // Writes can be turned on in the config while this runs; the ledger then
    // starts. It never stops: a deleted or edited config must not end the record.
    let recording = cfg.writeEnabled;
    const ledger = new Ledger(repoRoot, {
        writeEnabled: () => {
            if (recording) return true;
            try {
                if (!loadConfig(repoRoot).writeEnabled) return false;
            } catch {
                return false; // Nothing runs on an unreadable config, and the caller is told why.
            }
            // Seal first: a ledger without a seal reads as a deleted seal.
            ensureGenesisRecord(repoRoot, { writeEnabled: true });
            return (recording = true);
        },
    });

    // Startup provenance verification (behavior first).
    ensureGenesisRecord(repoRoot, { writeEnabled: cfg.writeEnabled });
    const prov = verifyProvenance(repoRoot);
    if (!prov.ok) {
        const marker = activateJudgment(repoRoot, prov);
        if (!marker.written) {
            // eslint-disable-next-line no-console
            console.error(`[daemon] Judgment is on, but its marker file can't be written: ${marker.error}. Writes are still refused.`);
        }
        appendProvenanceAudit(repoRoot, { kind: "startup.provenance.fail", data: prov });
    } else {
        clearJudgment(repoRoot);
        appendProvenanceAudit(repoRoot, { kind: "startup.provenance.ok" });
        // A seal from before sealed copies gets its copy now (config proven by hash).
        recordSealedCopyIfMissing(repoRoot, { writeEnabled: cfg.writeEnabled });
    }

    const router = createRouter(policy, {
        scanRepo,
        searchDocPreview,
        searchDocApply,
        fenerisPrep,
        baselinePre,
        baselinePost,
        docker,

        memoryCheck,
        proposeFixes,
        governanceSelfTest,
        governanceUnlock,
        provenanceReseal,
        approvalKeyAccept,
        rollbackKnownGood,

        skjoldrFirewallStatus,
        skjoldrFirewallApplyProfile,
        skjoldrFirewallApplyRulesetFile,
        skjoldrFirewallExportBaseline,
        skjoldrFirewallRestoreBaseline,
        skjoldrFirewallAdviseInboundRuleSets,
        analyzeDependency,
        mondayInfractionReview,
        mondaySystemStatus,
        mondayTier2Review,
        mondayOnboarding,
        wyerdTraderTradingCycle,
        kennrDesignExtract,
        kennrDesignDnaSynthesize,
        kennrDesignDiff,
        skadiLeadScan,
        fenerisSecurityStatus,
    }, signing);

    ledger.append(state.sessionId, "core.start", { repoRoot, provenance: prov.ok ? "PASS" : "FAIL" });

    return {
        router,
        ledger,
        sessionId: state.sessionId,
        signing
    };
}

export interface DaemonRunRequest {
    intent: string;
    input?: unknown;
    approval?: unknown;
    stepApprovals?: unknown;
    evidence?: unknown;
}

export interface DaemonRunResponse {
    ok: boolean;
    capability?: string;
    result?: unknown;
    error?: string;
    hints?: unknown;
    // The run happened but its audit ledger entry could not be saved.
    ledgerProblem?: string;
}

function normalizeIntent(raw: string): string {
    return raw.trim().toLowerCase();
}

// Cache meta intents in a Set for O(1) lookup instead of O(n) comparisons
const META_INTENTS = new Set(["ping", "health", "help", "capabilities", "list", "status"]);

function isMetaIntent(text: string): boolean {
    return META_INTENTS.has(text);
}

function getMetaResult(repoRoot: string, sessionId: string, rawIntent: string): unknown {
    const text = normalizeIntent(rawIntent);
    if (text === "ping") {
        return { pong: true };
    }
    if (text === "health" || text === "status") {
        return { ok: true, sessionId };
    }
    // help/capabilities/list
    const allowlist = loadAllowlist(repoRoot);
    const capabilities = allowlist.allowedCapabilities.filter(isKnownCapability).map((name) => {
        const meta = getCapabilityMeta(name);
        return {
            name: meta.name,
            readOnly: meta.readOnly,
            tier: meta.tier,
            requiresApproval: capabilityRequiresApproval(meta.name)
        };
    });

    const unknown = allowlist.allowedCapabilities.filter((name) => !isKnownCapability(name));

    return {
        capabilities,
        // Names in config/allowlist.json that no capability has, such as a typo.
        ...(unknown.length ? { unknownInAllowlist: unknown } : {}),
        routingExamples: [
            "scan",
            "scan <path>",
            "feneris",
            "baseline pre",
            "baseline post",
            "memory",
            "governance self-test",
            "governance unlock",
            "rollback known good",
            "skjoldr status",
            "docker"
        ],
        notes: {
            approvals: "All capabilities require a human approval payload.",
            healthCheck: "Use GET /health for daemon liveness. POST /run with intent=health is also supported."
        }
    };
}

function readJson(req: http.IncomingMessage, maxBodyBytes: number): Promise<unknown> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let total = 0;
        const limit = Number.isFinite(maxBodyBytes) && maxBodyBytes > 0 ? maxBodyBytes : 64 * 1024;

        let errored = false;
        req.on("data", (c) => {
            if (errored) return;
            const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
            total += buf.length;
            if (total > limit) {
                errored = true;
                reject(new Error("payload_too_large"));
                return;
            }
            chunks.push(buf);
        });
        req.on("end", () => {
            if (errored) return;
            if (chunks.length === 0) return resolve({});
            const raw = (chunks.length === 1 ? chunks[0] : Buffer.concat(chunks)).toString("utf8").trim();
            if (!raw) return resolve({});
            try {
                resolve(JSON.parse(raw));
            } catch (e) {
                reject(e);
            }
        });
        req.on("error", (e) => {
            if (!errored) {
                errored = true;
                reject(e);
            }
        });
    });
}

// Reads and parses a request body, writing the appropriate error response
// itself on failure so callers just check `.ok`. Previously each of
// /run, /plan, /step called readJson() directly inside one broad try/catch
// shared with the rest of the handler's logic (approval checks, runLifecycle
// execution). Two real bugs came from that: a malformed JSON body (a client
// mistake) fell through to the generic catch-all and came back as a 500 with
// the raw JSON.parse error message, when a bad request should be a 400; and
// only /run's catch block special-cased payload_too_large into a 413 —
// /plan and /step had no such check, so the identical failure (a body over
// maxBodyBytes) returned 500 there instead. Verified directly: sent the same
// oversized body to all three routes, only /run returned 413. Narrowing the
// parse step to its own try/catch, used identically by all three handlers,
// fixes both inconsistencies at once.
async function readRequestBody(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    maxBodyBytes: number
): Promise<{ ok: true; body: unknown } | { ok: false }> {
    try {
        const body = await readJson(req, maxBodyBytes);
        if (body === null || typeof body !== "object" || Array.isArray(body)) {
            writeJson(res, 400, { ok: false, error: "body_must_be_a_json_object" } satisfies DaemonRunResponse);
            return { ok: false };
        }
        return { ok: true, body };
    } catch (err) {
        if (err instanceof Error && err.message === "payload_too_large") {
            writeJson(res, 413, { ok: false, error: "payload_too_large" } satisfies DaemonRunResponse);
        } else {
            writeJson(res, 400, { ok: false, error: "invalid_json" } satisfies DaemonRunResponse);
        }
        return { ok: false };
    }
}

// Compile regex once for better performance
const SAFE_SEGMENT_REGEX = /^[A-Za-z0-9._-]{1,128}$/;

function isSafeReceiptSegment(seg: string): boolean {
    // Reject special path segments explicitly.
    if (seg === "." || seg === "..") return false;
    // Conservative allowlist: keep it URL/path safe and filesystem friendly.
    return SAFE_SEGMENT_REGEX.test(seg);
}

function contentTypeForReceiptFile(name: string): string {
    const lower = name.toLowerCase();
    if (lower.endsWith(".json")) return "application/json; charset=utf-8";
    if (lower.endsWith(".ndjson")) return "application/x-ndjson; charset=utf-8";
    if (lower.endsWith(".sha256")) return "text/plain; charset=utf-8";
    return "application/octet-stream";
}

function uiHtml(): string {
        return `<!doctype html>
<html lang="en">
    <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>Auernyx Mk2</title>
        <style>
            :root { color-scheme: light dark; }
            body { font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; margin: 16px; }
            h1 { margin: 0 0 8px 0; font-size: 18px; }
            .row { display: grid; grid-template-columns: 140px 1fr; gap: 8px; align-items: center; margin: 8px 0; }
            input, textarea, button { font: inherit; }
            input, textarea { width: 100%; padding: 8px; }
            textarea { min-height: 120px; }
            .buttons { display: flex; gap: 8px; flex-wrap: wrap; margin: 12px 0; }
            .hint { font-size: 12px; opacity: 0.8; }
            pre { white-space: pre-wrap; word-break: break-word; padding: 12px; border: 1px solid rgba(127,127,127,0.35); }
            code { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; }
        </style>
    </head>
    <body>
        <div id="obs-overlay" style="display:none;position:fixed;inset:0;background:#000;z-index:99999;flex-direction:column;align-items:center;justify-content:center;gap:32px;">
            <img src="/obsidian-judgment-img" style="max-width:60vw;max-height:60vh;object-fit:contain;" />
            <div style="color:#fff;font-size:2rem;font-weight:bold;letter-spacing:0.08em;text-align:center;">you know what you did</div>
        </div>

        <h1>Auernyx Mk2 (Daemon UI)</h1>
        <div class="hint">This page only previews changes. Read-only commands, such as scan, do run. To make a change, use the CLI with <code>--apply</code>.</div>

        <div class="row">
            <label for="secret">Secret</label>
            <input id="secret" type="password" autocomplete="off" placeholder="Paste once: AUERNYX_SECRET, or what is in .auernyx/daemon.secret" />
        </div>

        <div class="row">
            <label for="intent">Intent</label>
            <input id="intent" placeholder="e.g. memory, scan, propose fixes" />
        </div>

        <div class="row">
            <label for="inputJson">Input JSON</label>
            <textarea id="inputJson" placeholder='Optional JSON, e.g. {"targetDir":"."}'></textarea>
        </div>

        <div class="row">
            <label for="approvalReason">Approval reason</label>
            <input id="approvalReason" placeholder="Required for all capabilities" />
        </div>

        <div class="row">
            <label for="approvalIdentity">Approver identity</label>
            <input id="approvalIdentity" placeholder="Optional (if configured)" />
        </div>

        <div class="buttons">
            <button id="run">Run</button>
            <button id="plan">Plan</button>
            <button id="capabilities">Capabilities</button>
            <button id="config">Config</button>
            <button id="ledger">Ledger (tail)</button>
        </div>

        <div class="hint">Plan/Step: Use Plan to generate a deterministic plan, then Execute Step with a per-step approval.</div>

        <div class="row">
            <label for="stepId">Step ID</label>
            <input id="stepId" placeholder="e.g. step-1" />
        </div>

        <div class="buttons">
            <button id="execStep">Execute Step</button>
            <button id="approveExecStep1">Approve &amp; Execute Step-1</button>
        </div>

        <div class="row">
            <label for="receiptLimit">Receipt limit</label>
            <input id="receiptLimit" placeholder="25" />
        </div>

        <div class="row">
            <label for="receiptRunId">Receipt runId</label>
            <input id="receiptRunId" placeholder="e.g. 1735600000000-abcdef123456" />
        </div>

        <div class="row">
            <label for="receiptFile">Receipt file</label>
            <input id="receiptFile" placeholder="e.g. plan.json, result.json, events.ndjson" />
        </div>

        <div class="buttons">
            <button id="receiptsList">Receipts (list)</button>
            <button id="receiptsFiles">Receipt files</button>
            <button id="receiptsFetch">Receipt file (fetch)</button>
        </div>

        <div class="hint">Run History: pick a receipt and load key artifacts.</div>

        <div class="row">
            <label for="historyRunId">History runId</label>
            <select id="historyRunId"></select>
        </div>

        <div class="buttons">
            <button id="historyRefresh">History (refresh)</button>
            <button id="historyLoadPlan">History: plan.json</button>
            <button id="historyLoadFinal">History: final.json</button>
            <button id="historyLoadOutputs">History: outputs.json</button>
        </div>

        <pre id="out">Ready.</pre>

        <script>
            const el = (id) => document.getElementById(id);
            const out = el('out');
            const secretEl = el('secret');
            const intentEl = el('intent');
            const inputEl = el('inputJson');
            const reasonEl = el('approvalReason');
            const identEl = el('approvalIdentity');
            const stepIdEl = el('stepId');
            const receiptLimitEl = el('receiptLimit');
            const receiptRunIdEl = el('receiptRunId');
            const receiptFileEl = el('receiptFile');
            const historyRunIdEl = el('historyRunId');

            secretEl.value = localStorage.getItem('auernyx.secret') || '';
            secretEl.addEventListener('input', () => localStorage.setItem('auernyx.secret', secretEl.value));

            receiptLimitEl.value = localStorage.getItem('auernyx.receiptLimit') || '25';
            receiptLimitEl.addEventListener('input', () => localStorage.setItem('auernyx.receiptLimit', receiptLimitEl.value));

            receiptRunIdEl.value = localStorage.getItem('auernyx.receiptRunId') || '';
            receiptRunIdEl.addEventListener('input', () => localStorage.setItem('auernyx.receiptRunId', receiptRunIdEl.value));

            receiptFileEl.value = localStorage.getItem('auernyx.receiptFile') || '';
            receiptFileEl.addEventListener('input', () => localStorage.setItem('auernyx.receiptFile', receiptFileEl.value));

            stepIdEl.value = localStorage.getItem('auernyx.stepId') || 'step-1';
            stepIdEl.addEventListener('input', () => localStorage.setItem('auernyx.stepId', stepIdEl.value));

            historyRunIdEl.addEventListener('change', () => localStorage.setItem('auernyx.historyRunId', historyRunIdEl.value));

            function setHistoryOptions(runIds) {
                while (historyRunIdEl.firstChild) historyRunIdEl.removeChild(historyRunIdEl.firstChild);
                for (const r of runIds) {
                    const opt = document.createElement('option');
                    opt.value = r;
                    opt.textContent = r;
                    historyRunIdEl.appendChild(opt);
                }

                const saved = localStorage.getItem('auernyx.historyRunId') || '';
                if (saved && runIds.includes(saved)) historyRunIdEl.value = saved;
                if (!historyRunIdEl.value && runIds.length) historyRunIdEl.value = runIds[0];
            }

            function setOut(obj, note = '') {
                out.textContent = note + (typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2));
            }

            // This page never sends the apply flag, so a step that is not read-only only previews.
            function previewNote(stepResp, stepId) {
                const json = stepResp.json;
                const plan = json && json.ok && json.result ? json.result.plan : null;
                const step = plan && Array.isArray(plan.steps) ? plan.steps.find((s) => s.id === stepId) : null;
                return step && step.type !== 'READ_ONLY' ? 'Preview only: ' + step.tool.name + ' did not run.\\n\\n' : '';
            }

            function buildApproval() {
                const reason = (reasonEl.value || '').trim();
                if (!reason) return null;

                const identity = (identEl.value || '').trim();

                return {
                    approvedBy: 'human',
                    at: new Date().toISOString(),
                    reason,
                    identity: identity || undefined
                };
            }

            function extractFirstStep(planRespJson) {
                const plan = planRespJson && planRespJson.result ? planRespJson.result.plan : null;
                const step0 = plan && Array.isArray(plan.steps) ? plan.steps[0] : null;
                const stepId = step0 && typeof step0.id === 'string' ? step0.id : null;
                return { stepId };
            }

            async function getConfig() {
                const resp = await getJson('/config');
                return resp;
            }

            async function ensureIdentityIfConfigured() {
                const cfgResp = await getConfig();
                const expected = cfgResp && cfgResp.json && cfgResp.json.result && cfgResp.json.result.governance
                    ? (cfgResp.json.result.governance.approverIdentity || '')
                    : '';
                const needsIdentity = typeof expected === 'string' && expected.trim().length > 0;
                if (!needsIdentity) return { ok: true };
                const provided = (identEl.value || '').trim();
                if (!provided) return { ok: false, error: 'Approver identity is required by governance config.' };
                return { ok: true };
            }

            function buildInput() {
                const raw = (inputEl.value || '').trim();
                if (!raw) return undefined;
                return JSON.parse(raw);
            }

            async function postRun(intent, input, approval) {
                const secret = (secretEl.value || '').trim();
                const headers = { 'content-type': 'application/json' };
                if (secret) headers['x-auernyx-secret'] = secret;
                const res = await fetch('/run', {
                    method: 'POST',
                    headers,
                    body: JSON.stringify({ intent, input, approval })
                });
                const json = await res.json().catch(() => ({ ok: false, error: 'bad_json_response' }));
                return { status: res.status, json };
            }

            async function postPlan(intent, input) {
                const secret = (secretEl.value || '').trim();
                const headers = { 'content-type': 'application/json' };
                if (secret) headers['x-auernyx-secret'] = secret;
                const res = await fetch('/plan', {
                    method: 'POST',
                    headers,
                    body: JSON.stringify({ intent, input })
                });
                const json = await res.json().catch(() => ({ ok: false, error: 'bad_json_response' }));
                return { status: res.status, json };
            }

            async function postStep(intent, input, stepId, approval) {
                const secret = (secretEl.value || '').trim();
                const headers = { 'content-type': 'application/json' };
                if (secret) headers['x-auernyx-secret'] = secret;
                const res = await fetch('/step', {
                    method: 'POST',
                    headers,
                    body: JSON.stringify({ intent, input, stepId, approval })
                });
                const json = await res.json().catch(() => ({ ok: false, error: 'bad_json_response' }));
                return { status: res.status, json };
            }

            async function getJson(url) {
                const secret = (secretEl.value || '').trim();
                const headers = {};
                if (secret) headers['x-auernyx-secret'] = secret;
                const res = await fetch(url, { headers });
                const json = await res.json().catch(() => ({ ok: false, error: 'bad_json_response' }));
                return { status: res.status, json };
            }

            async function getText(url) {
                const secret = (secretEl.value || '').trim();
                const headers = {};
                if (secret) headers['x-auernyx-secret'] = secret;
                const res = await fetch(url, { headers });
                const text = await res.text().catch(() => '');
                return { status: res.status, text };
            }

            async function refreshHistory() {
                const rawLimit = (receiptLimitEl.value || '').trim();
                const limit = rawLimit ? Number(rawLimit) : 25;
                const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(200, limit)) : 25;
                const resp = await getJson('/receipts?limit=' + safeLimit);
                const receipts = resp && resp.json ? resp.json.receipts : null;
                const runIds = Array.isArray(receipts)
                    ? receipts.map((r) => (r && typeof r.runId === 'string' ? r.runId : null)).filter(Boolean)
                    : [];
                setHistoryOptions(runIds);
                return resp;
            }

            async function loadHistoryFile(fileName) {
                const runId = (historyRunIdEl.value || '').trim();
                if (!runId) return setOut('No history runId selected.');
                const resp = await getText('/receipts/' + encodeURIComponent(runId) + '/' + encodeURIComponent(fileName));
                if (fileName.endsWith('.json')) {
                    try {
                        const parsed = JSON.parse(resp.text);
                        return setOut({ status: resp.status, runId, file: fileName, json: parsed });
                    } catch {
                        return setOut({ status: resp.status, runId, file: fileName, text: resp.text });
                    }
                }
                return setOut({ status: resp.status, runId, file: fileName, text: resp.text });
            }

            el('run').addEventListener('click', async () => {
                try {
                    const intent = (intentEl.value || '').trim();
                    if (!intent) return setOut('Missing intent.');
                    const input = buildInput();
                    const approval = buildApproval();
                    if (!approval) return setOut('Missing approval reason.');

                    const idCheck = await ensureIdentityIfConfigured();
                    if (!idCheck.ok) return setOut(idCheck.error);

                    const planResp = await postPlan(intent, input);
                    if (!planResp || !planResp.json || !planResp.json.ok) {
                        return setOut({ plan: planResp });
                    }

                    const extracted = extractFirstStep(planResp.json);
                    if (extracted.stepId) stepIdEl.value = extracted.stepId;
                    const stepId = (stepIdEl.value || '').trim() || 'step-1';
                    const stepResp = await postStep(intent, input, stepId, approval);
                    setOut({ plan: planResp, step: stepResp }, previewNote(stepResp, stepId));
                } catch (e) {
                    setOut(String(e && e.message ? e.message : e));
                }
            });

            el('plan').addEventListener('click', async () => {
                try {
                    const intent = (intentEl.value || '').trim();
                    if (!intent) return setOut('Missing intent.');
                    const input = buildInput();
                    const resp = await postPlan(intent, input);
                    if (resp && resp.json && resp.json.ok) {
                        const extracted = extractFirstStep(resp.json);
                        if (extracted.stepId) stepIdEl.value = extracted.stepId;
                    }
                    setOut(resp);
                } catch (e) {
                    setOut(String(e && e.message ? e.message : e));
                }
            });

            el('execStep').addEventListener('click', async () => {
                try {
                    const intent = (intentEl.value || '').trim();
                    if (!intent) return setOut('Missing intent.');
                    const stepId = (stepIdEl.value || '').trim();
                    if (!stepId) return setOut('Missing stepId.');
                    const input = buildInput();

                    const approval = buildApproval();
                    if (!approval) return setOut('Missing approval reason.');

                    const idCheck = await ensureIdentityIfConfigured();
                    if (!idCheck.ok) return setOut(idCheck.error);

                    const resp = await postStep(intent, input, stepId, approval);
                    setOut(resp, previewNote(resp, stepId));
                } catch (e) {
                    setOut(String(e && e.message ? e.message : e));
                }
            });

            el('approveExecStep1').addEventListener('click', async () => {
                try {
                    const intent = (intentEl.value || '').trim();
                    if (!intent) return setOut('Missing intent.');
                    const input = buildInput();

                    const approval = buildApproval();
                    if (!approval) return setOut('Missing approval reason.');

                    const idCheck = await ensureIdentityIfConfigured();
                    if (!idCheck.ok) return setOut(idCheck.error);

                    const planResp = await postPlan(intent, input);
                    if (!planResp || !planResp.json || !planResp.json.ok) {
                        return setOut({ plan: planResp });
                    }

                    const extracted = extractFirstStep(planResp.json);
                    const stepId = extracted.stepId || 'step-1';
                    stepIdEl.value = stepId;

                    const stepResp = await postStep(intent, input, stepId, approval);
                    setOut({ plan: planResp, step: stepResp }, previewNote(stepResp, stepId));
                } catch (e) {
                    setOut(String(e && e.message ? e.message : e));
                }
            });

            el('capabilities').addEventListener('click', async () => {
                const resp = await postRun('capabilities', undefined, buildApproval());
                setOut(resp);
            });

            el('config').addEventListener('click', async () => {
                const resp = await getJson('/config');
                setOut(resp);
            });

            el('ledger').addEventListener('click', async () => {
                const resp = await getJson('/ledger?tail=50');
                setOut(resp);
            });

            el('receiptsList').addEventListener('click', async () => {
                const rawLimit = (receiptLimitEl.value || '').trim();
                const limit = rawLimit ? Number(rawLimit) : 25;
                const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(200, limit)) : 25;
                const resp = await getJson('/receipts?limit=' + safeLimit);
                setOut(resp);
            });

            el('receiptsFiles').addEventListener('click', async () => {
                const runId = (receiptRunIdEl.value || '').trim();
                if (!runId) return setOut('Missing receipt runId.');
                const resp = await getJson('/receipts/' + encodeURIComponent(runId));
                setOut(resp);
            });

            el('receiptsFetch').addEventListener('click', async () => {
                const runId = (receiptRunIdEl.value || '').trim();
                const file = (receiptFileEl.value || '').trim();
                if (!runId) return setOut('Missing receipt runId.');
                if (!file) return setOut('Missing receipt file name.');
                const resp = await getText('/receipts/' + encodeURIComponent(runId) + '/' + encodeURIComponent(file));
                setOut(resp);
            });

            el('historyRefresh').addEventListener('click', async () => {
                const resp = await refreshHistory();
                setOut(resp);
            });

            el('historyLoadPlan').addEventListener('click', async () => loadHistoryFile('plan.json'));
            el('historyLoadFinal').addEventListener('click', async () => loadHistoryFile('final.json'));
            el('historyLoadOutputs').addEventListener('click', async () => loadHistoryFile('outputs.json'));

            // Best-effort initial history population.
            refreshHistory().catch(() => void 0);

            async function checkObsidianJudgment() {
                try {
                    const resp = await fetch('/obsidian-judgment');
                    const data = await resp.json();
                    const overlay = document.getElementById('obs-overlay');
                    if (overlay) overlay.style.display = data && data.active ? 'flex' : 'none';
                } catch {}
            }
            checkObsidianJudgment();
            document.addEventListener('visibilitychange', () => { if (!document.hidden) checkObsidianJudgment(); });
        </script>
    </body>
</html>`;
}

function writeJson(res: http.ServerResponse, status: number, body: unknown) {
    const data = JSON.stringify(body);
    res.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "content-length": Buffer.byteLength(data)
    });
    res.end(data);
}

// Unexpected failure in a request handler. The caller gets a reference id, not
// the raw message (it can hold local file paths). The full message goes to the
// ledger AND the daemon's own stderr under the same id: the ledger writes
// nothing when writes are disabled or its lock is busy, and a failure must
// never be hidden from the operator.
function writeInternalError(res: http.ServerResponse, core: AuernyxCore, route: string, err: unknown, errorId: string = crypto.randomUUID()) {
    const msg = err instanceof Error ? err.message : String(err);
    // eslint-disable-next-line no-console
    console.error(`[daemon] ${route} failed, ref=${errorId}: ${msg}`);
    try {
        const entry = core.ledger.append(core.sessionId, "daemon.error", { errorId, route, error: msg });
        if (entry.persisted === false) throw new Error("the entry was not saved");
    } catch (ledgerErr) {
        // Callers are already inside a catch block: throwing here would be an
        // unhandled rejection, which stops the daemon.
        // eslint-disable-next-line no-console
        console.error(`[daemon] ref=${errorId} NOT written to ledger: ${ledgerErr instanceof Error ? ledgerErr.message : String(ledgerErr)}`);
    }
    writeJson(res, 500, { ok: false, error: `internal_error ref=${errorId}` } satisfies DaemonRunResponse);
}

function getHeader(req: http.IncomingMessage, name: string): string | undefined {
    const header = req.headers[name.toLowerCase()];
    return Array.isArray(header) ? header[0] : header;
}

function requireSecret(req: http.IncomingMessage, res: http.ServerResponse, secret: string): boolean {
    const provided = getHeader(req, "x-auernyx-secret");
    const digest = (v: string) => crypto.createHash("sha256").update(v).digest();
    if (typeof provided !== "string" || !crypto.timingSafeEqual(digest(provided), digest(secret))) {
        writeJson(res, 401, { ok: false, error: "unauthorized" } satisfies DaemonRunResponse);
        return false;
    }
    return true;
}

function toInt(value: unknown, fallback: number): number {
    const n = typeof value === "string" ? Number(value) : typeof value === "number" ? value : NaN;
    return Number.isFinite(n) ? n : fallback;
}

function redact(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(redact);
    if (!value || typeof value !== "object") return value;

    const obj = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
        const key = k.toLowerCase();
        // secretEnabled (/config's own field, computed as secret.trim().length > 0)
        // is deliberately non-sensitive — it says whether a secret exists, never
        // what it is. The blanket "secret" substring match below swept it up
        // too, silently reporting "[REDACTED]" for the one field /config exists
        // to expose (is auth enabled). Verified directly before fixing: fetched
        // /config and got secretEnabled:"[REDACTED]" instead of a boolean.
        if (key === "secretenabled") {
            out[k] = v;
            continue;
        }
        // unfinishedLine: a piece of an entry as plain text, so the names in it can't be checked.
        if (key.includes("secret") || key === "unfinishedline" || key === "x-auernyx-secret" || key === "authorization") {
            out[k] = "[REDACTED]";
            continue;
        }
        out[k] = redact(v);
    }
    return out;
}

function readTailLines(filePath: string, maxLines: number): string[] {
    const linesWanted = Math.max(1, Math.min(maxLines, 1000));
    
    // Combine existsSync and statSync to avoid double filesystem access
    let stat: fs.Stats;
    try {
        stat = fs.statSync(filePath);
    } catch {
        return [];
    }
    
    const size = stat.size;
    if (size <= 0) return [];

    // Read the last chunk(s) of the file (avoid loading huge ledgers fully).
    const chunkSize = 1024 * 1024; // 1MB
    const readSize = Math.min(size, chunkSize);
    const fd = fs.openSync(filePath, "r");
    try {
        const buf = Buffer.alloc(readSize);
        fs.readSync(fd, buf, 0, readSize, Math.max(0, size - readSize));
        const text = buf.toString("utf8");

        // Use built-in string splitting for simpler and optimized line parsing.
        const allLines = text.split(/\r?\n/);
        const lines: string[] = [];
        for (const rawLine of allLines) {
            const line = rawLine.trim();
            if (line.length > 0) {
                lines.push(line);
            }
        }

        return lines.slice(-linesWanted);
    } finally {
        fs.closeSync(fd);
    }
}

type Tolerance = "WITHIN_TOLERANCE" | "OUT_OF_TOLERANCE";

interface ModuleHealthEntry {
    id: string;
    name: string;
    indicator_capability: string;
    reachable: boolean;
    state: ModuleState;
}

interface TreeHealth {
    root: Tolerance;
    trunk: Tolerance;
    branch: Tolerance;
    leaf: Tolerance;
    detail: {
        root: { judgment_active: boolean };
        trunk: { locked: boolean; reason?: string; risk_tolerance: unknown; policy_problem?: string; signing_key?: KeyLimit };
        branch: { critical_error_infractions: number | null; infraction_log_problem?: string; decision_log_problem?: string; provenance_log_problem?: string; kintsugi_ok: boolean; modules: ModuleHealthEntry[]; module_registry_problem?: string };
        leaf: { warn_info_infractions: number | null };
    };
}

async function computeTreeHealth(repoRoot: string, signing: SignedApprovals): Promise<TreeHealth> {
    const judgment = judgmentInForce(repoRoot);
    const lockFile = readGovernanceLock(repoRoot);
    const missingEntries = lockFile.locked ? undefined : lockedByMissingEntries(repoRoot); // the router refuses then too
    const lock = missingEntries ? { locked: true, reason: missingEntries } : lockFile;
    const openInfractions = getTrulyOpenInfractions(repoRoot); // reviewed ones no longer count
    // A damaged log reads as empty. Both counts are then unknown (null), not 0.
    const logProblem = infractionLogProblem(repoRoot);
    const decisionProblem = dispositionLogProblem(repoRoot);
    const provenanceLogProblem = checkProvenanceAudit(repoRoot).problem;
    const kintsugi = await verifyKintsugiIntegrity(repoRoot, { initializePolicy: false });

    // FAILED_CLOSED refuses the same commands as the lock, and a signing key that
    // is too old or has a problem refuses every write, so the trunk shows all three.
    const { policy, problem: policyProblem } = readKintsugiPolicy(repoRoot);
    const keyLimit = signing.keyLimit(repoRoot, true);
    const closed = lock.locked || isRiskToleranceFailClosed(policy.riskTolerance) || keyLimit?.locked;
    const registryProblem = moduleRegistryProblem(repoRoot);

    const allowlist = loadAllowlist(repoRoot);
    const allowedSet = new Set<string>(allowlist.allowedCapabilities);
    const moduleHealth = getModuleHealthStatus(repoRoot, allowedSet);
    const missingCount = moduleHealth.filter(m => m.state === "missing").length;

    const criticalErrorCount = openInfractions.filter(
        i => i.severity === "critical" || i.severity === "error"
    ).length;
    const warnInfoCount = openInfractions.filter(
        i => i.severity === "warn" || i.severity === "info"
    ).length;

    return {
        root:   judgment                  ? "OUT_OF_TOLERANCE" : "WITHIN_TOLERANCE",
        trunk:  closed                    ? "OUT_OF_TOLERANCE" : "WITHIN_TOLERANCE",
        branch: (logProblem || decisionProblem || provenanceLogProblem || registryProblem || criticalErrorCount > 0 || !kintsugi.ok || missingCount > 0) ? "OUT_OF_TOLERANCE" : "WITHIN_TOLERANCE",
        leaf:   (logProblem || warnInfoCount > 0) ? "OUT_OF_TOLERANCE" : "WITHIN_TOLERANCE",
        detail: {
            root:   { judgment_active: judgment !== null },
            trunk:  { locked: lock.locked, ...(lock.reason ? { reason: lock.reason } : {}), risk_tolerance: policy.riskTolerance ?? null, ...(policyProblem ? { policy_problem: policyProblem.detail } : {}), ...(keyLimit ? { signing_key: keyLimit } : {}) },
            branch: { critical_error_infractions: logProblem ? null : criticalErrorCount, ...(logProblem ? { infraction_log_problem: logProblem } : {}), ...(decisionProblem ? { decision_log_problem: decisionProblem } : {}), ...(provenanceLogProblem ? { provenance_log_problem: provenanceLogProblem } : {}), kintsugi_ok: kintsugi.ok, modules: moduleHealth, ...(registryProblem ? { module_registry_problem: registryProblem } : {}) },
            leaf:   { warn_info_infractions: logProblem ? null : warnInfoCount }
        }
    };
}

// Independent-audit finding (2026-09-08, round 10, medium): nothing stops an
// operator from setting AUERNYX_HOST to a non-loopback address (to expose
// the daemon on a LAN or the open internet) without ALSO setting
// AUERNYX_SECRET. Since 2026-12-25 the daemon always has a secret (it saves
// its own when none is set), but going off this machine still takes one the
// operator chose on purpose. What is at stake is everything it can do -- including every controlled operation
// this daemon gates behind an Approval object, since approverIdentity is a
// plain string match, not a real credential, and provides no protection on
// its own against a caller who can just supply a matching value. Fail
// closed, not fail open, matching this file's own governance-identity
// check's stated reasoning (see runInternal in router.ts) and
// acquireSingleInstanceLock's existing throw-at-startup pattern below.
export function assertSafeToBind(host: string, secretConfigured: boolean): void {
    const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost", "[::1]"]);
    if (LOOPBACK_HOSTS.has(host) || secretConfigured) return;
    throw new Error(
        `refusing to start: AUERNYX_HOST is ${JSON.stringify(host)} (not loopback) with no ` +
        `AUERNYX_SECRET/daemon.secret configured -- this would expose every capability, ` +
        `including controlled operations, to anyone who can reach ${host}. ` +
        `Set AUERNYX_SECRET (or config daemon.secret) before binding to a ` +
        `non-loopback host, or bind to 127.0.0.1 instead.`
    );
}

export function startDaemon(repoRoot: string, signing?: SignedApprovals) {
    if (!isAuernyxRepo(repoRoot)) throw new Error(`refusing to start. ${notAuernyxRepo(repoRoot)}`);
    const instance = acquireSingleInstanceLock(repoRoot);
    try {
        return startLockedDaemon(repoRoot, instance, signing);
    } catch (e) {
        // A start that fails must not leave its lock for the next one to trip on.
        instance.release();
        throw e;
    }
}

// A number from the environment. Empty counts as not set. A typo stops the start:
// as NaN it would turn the request limit off without a word.
function numberSetting(name: string, fallback: number, min = 1, max?: number): number {
    const raw = process.env[name]?.trim();
    if (!raw) return fallback;
    const n = Number(raw);
    if (Number.isInteger(n) && n >= min && (max === undefined || n <= max)) return n;
    throw new Error(`refusing to start: ${name} is ${JSON.stringify(raw)}, but it must be a whole number ${max === undefined ? `of ${min} or more` : `from ${min} to ${max}`}. Fix it or remove it.`);
}

// Pages that can fail without a body being read; anything else is "other".
const GET_ROUTES = ["/ui", "/health", "/obsidian-judgment", "/ledger", "/config", "/receipts"];

function startLockedDaemon(repoRoot: string, instance: { release: () => void }, signing?: SignedApprovals) {
    const cfg = loadConfig(repoRoot);
    const host = process.env.AUERNYX_HOST?.trim() || cfg.daemon.host;
    const port = numberSetting("AUERNYX_PORT", cfg.daemon.port, 0, 65535);
    assertSafeToBind(host, configuredDaemonSecret(repoRoot) !== null);
    const { secret, savedAt: secretSavedAt } = loadOrCreateDaemonSecret(repoRoot);
    const maxBodyBytes = numberSetting("AUERNYX_MAX_BODY_BYTES", cfg.daemon.maxBodyBytes ?? 65536);

    const windowMs = numberSetting("AUERNYX_RATE_WINDOW_MS", cfg.daemon.rateLimit?.windowMs ?? 10_000);
    const maxRequests = numberSetting("AUERNYX_RATE_MAX", cfg.daemon.rateLimit?.maxRequests ?? 30);
    const rateState = new Map<string, { start: number; count: number }>();

    function checkRateLimit(req: http.IncomingMessage, res: http.ServerResponse): boolean {
        const ip = req.socket.remoteAddress ?? "unknown";
        const now = Date.now();
        const state = rateState.get(ip);
        if (!state || now - state.start > windowMs) {
            rateState.set(ip, { start: now, count: 1 });
            return true;
        }

        state.count += 1;
        if (state.count > maxRequests) {
            writeJson(res, 429, { ok: false, error: "rate_limited" } satisfies DaemonRunResponse);
            return false;
        }
        return true;
    }

    const core = createCore(repoRoot, signing);
    core.ledger.append(core.sessionId, "daemon.start", { host, port, repoRoot });

    // Refusals go to the ledger, at most one entry per reason per minute: a web
    // page can send thousands, and must not be able to fill the ledger.
    const refusedState = new Map<string, { loggedAt: number; unlogged: number }>();
    function recordRefusedRequest(req: http.IncomingMessage, reason: string) {
        const now = Date.now();
        const state = refusedState.get(reason);
        if (state && now - state.loggedAt < 60_000) {
            state.unlogged += 1;
            return;
        }
        refusedState.set(reason, { loggedAt: now, unlogged: 0 });
        const short = (v: string | undefined) => v?.slice(0, 200);
        const data = {
            reason,
            method: req.method,
            origin: short(getHeader(req, "origin")),
            host: short(getHeader(req, "host")),
            notLoggedSinceLast: state?.unlogged ?? 0,
        };
        try {
            core.ledger.append(core.sessionId, "daemon.request_refused", data);
        } catch (e) {
            // eslint-disable-next-line no-console
            console.error(`[daemon] refused a request (${reason}), NOT written to ledger: ${e instanceof Error ? e.message : String(e)}`);
        }
    }

    // The last stop for an error nothing else handled: one bad file or setting
    // must not stop the daemon. Some pages need no secret, so a web page could
    // cause errors all day: at most one ledger entry per page per minute. Another
    // error on that page goes to stderr, once, so it is never hidden.
    const failedState = new Map<string, { loggedAt: number; refs: Map<string, string> }>();
    function answerFailure(req: http.IncomingMessage, res: http.ServerResponse, err: unknown) {
        if (res.headersSent) {
            // Too late for an error answer. Cut it off, so it can't pass as complete.
            // eslint-disable-next-line no-console
            console.error(`[daemon] an answer broke off: ${err instanceof Error ? err.message : String(err)}`);
            res.destroy();
            return;
        }
        const page = (req.url ?? "").split("?")[0];
        const route = page === "/" ? page : GET_ROUTES.find((r) => page.startsWith(r)) ?? "other";
        const message = err instanceof Error ? err.message : String(err);
        const last = failedState.get(route);
        const errorId = crypto.randomUUID();
        if (last && Date.now() - last.loggedAt < 60_000) {
            const ref = last.refs.get(message) ?? errorId;
            if (ref === errorId) {
                last.refs.set(message, errorId);
                // eslint-disable-next-line no-console
                console.error(`[daemon] ${route} failed, ref=${errorId}, NOT written to ledger (one entry a minute): ${message}`);
            }
            return writeJson(res, 500, { ok: false, error: `internal_error ref=${ref}` } satisfies DaemonRunResponse);
        }
        failedState.set(route, { loggedAt: Date.now(), refs: new Map([[message, errorId]]) });
        writeInternalError(res, core, route, err, errorId);
    }

    const server = http.createServer((req, res) => {
        handleRequest(req, res).catch((err) => answerFailure(req, res, err));
    });

    async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        if (!req.url || !req.method) {
            return writeJson(res, 400, { ok: false, error: "bad request" } satisfies DaemonRunResponse);
        }

        // Before any route: is this from a page or program that may talk to us at all?
        const refused = checkRequestSource(req, host);
        if (refused) {
            recordRefusedRequest(req, refused.error);
            return writeJson(res, refused.status, {
                ok: false,
                error: refused.error,
                ...(refused.error === "forbidden_host" ? { hints: { reason: "To allow this host name, add it to AUERNYX_ALLOWED_HOSTS and restart the daemon." } } : {}),
            } satisfies DaemonRunResponse);
        }

        // Was an exact `req.url === "/"` check, which only ever matches a
        // bare "/" with no query string at all — the page's own rendered
        // HTML tells a human to use "/?format=json" for JSON, but that exact
        // URL 404'd, since req.url for it is literally "/?format=json", not
        // "/". Verified directly before fixing. Matched to how every other
        // query-string-tolerant route here (/ledger, /config, /receipts)
        // already dispatches with startsWith rather than exact equality.
        if (req.method === "GET" && (req.url === "/" || req.url.startsWith("/?"))) {
                        const accept = String(req.headers["accept"] ?? "");
                        const userAgent = String(req.headers["user-agent"] ?? "");
                        const payload = {
                                ok: true,
                                service: "auernyx-mk2-daemon",
                                ui: "/ui",
                                health: "/health",
                        };

                        const url = new URL(req.url, "http://localhost");
                        const format = String(url.searchParams.get("format") ?? "").toLowerCase();
                        const wantsJson = format === "json" || accept.includes("application/json");
                        const looksLikeBrowser = accept.includes("text/html") || /Mozilla\//i.test(userAgent);

                        // Human-friendly default for browsers.
                        if (!wantsJson && looksLikeBrowser) {
                                const html = `<!doctype html>
<html lang="en">
    <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>Auernyx Mk2 Daemon</title>
        <style>
            :root { color-scheme: light dark; }
            body { font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; margin: 16px; }
            h1 { margin: 0 0 8px 0; font-size: 18px; }
            .hint { font-size: 12px; opacity: 0.8; }
            code { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; }
            a { text-decoration: none; }
            details { margin-top: 12px; }
            pre { white-space: pre-wrap; word-break: break-word; padding: 12px; border: 1px solid rgba(127,127,127,0.35); }
        </style>
    </head>
    <body>
        <h1>Auernyx Mk2 Daemon</h1>
        <div class="hint">This endpoint is headless. Use the UI link below for a human-friendly page.</div>
        <ul>
            <li><a href="/ui">Open UI</a></li>
            <li><a href="/health">Health</a></li>
        </ul>
        <div class="hint">For JSON, request <code>Accept: application/json</code> or use <code>/?format=json</code>.</div>

        <details>
            <summary>Reveal JSON (unsafe)</summary>
            <div class="hint">This may expose proprietary structure. Prefer receipts for auditing.</div>
            <pre>${JSON.stringify(payload, null, 2)}</pre>
        </details>
    </body>
</html>`;
                                res.writeHead(200, {
                                        "content-type": "text/html; charset=utf-8",
                                        "content-length": Buffer.byteLength(html)
                                });
                                res.end(html);
                                return;
                        }

                        return writeJson(res, 200, payload);
        }

        if (req.method === "GET" && req.url === "/ui") {
            const html = uiHtml();
            res.writeHead(200, {
                "content-type": "text/html; charset=utf-8",
                "content-length": Buffer.byteLength(html)
            });
            res.end(html);
            return;
        }

        if (req.method === "GET" && (req.url === "/health" || req.url === "/health/detail")) {
            if (req.url === "/health/detail" && (!checkRateLimit(req, res) || !requireSecret(req, res, secret))) return;
            const health = await computeTreeHealth(repoRoot, core.signing);
            const ok = health.root === "WITHIN_TOLERANCE"
                    && health.trunk === "WITHIN_TOLERANCE"
                    && health.branch === "WITHIN_TOLERANCE"
                    && health.leaf === "WITHIN_TOLERANCE";

            if (req.url === "/health/detail") {
                return writeJson(res, ok ? 200 : 503, {
                    ok,
                    tree: {
                        root:   { tolerance: health.root,   ...health.detail.root },
                        trunk:  { tolerance: health.trunk,  ...health.detail.trunk },
                        branch: { tolerance: health.branch, ...health.detail.branch },
                        leaf:   { tolerance: health.leaf,   ...health.detail.leaf }
                    }
                });
            }

            return writeJson(res, ok ? 200 : 503, {
                ok,
                tree: {
                    root:   health.root,
                    trunk:  health.trunk,
                    branch: health.branch,
                    leaf:   health.leaf
                }
            });
        }

        if (req.method === "GET" && req.url === "/obsidian-judgment") {
            return writeJson(res, 200, { active: judgmentInForce(repoRoot) !== null });
        }

        if (req.method === "GET" && req.url === "/obsidian-judgment-img") {
            const imgPath = path.join(repoRoot, "clients", "vscode", "obsedeansjudgement.png");
            try {
                const img = fs.readFileSync(imgPath);
                res.writeHead(200, { "content-type": "image/png", "content-length": img.length });
                res.end(img);
            } catch {
                res.writeHead(404);
                res.end();
            }
            return;
        }

        if (req.method === "GET" && req.url.startsWith("/ledger")) {
            if (!checkRateLimit(req, res)) return;
            if (!requireSecret(req, res, secret)) return;

            const url = new URL(req.url, "http://localhost");
            const tail = toInt(url.searchParams.get("tail"), 50);
            const ledgerPath = path.join(repoRoot, "logs", "ledger.ndjson");

            const lines = readTailLines(ledgerPath, tail);
            const entries: unknown[] = [];
            for (const line of lines) {
                try {
                    entries.push(redact(JSON.parse(line)));
                } catch {
                    // skip malformed line
                }
            }
            return writeJson(res, 200, { ok: true, count: entries.length, entries });
        }

        if (req.method === "GET" && req.url.startsWith("/config")) {
            if (!checkRateLimit(req, res)) return;
            if (!requireSecret(req, res, secret)) return;

            const allowlist = loadAllowlist(repoRoot);
            const kintsugiPolicy = getKintsugiPolicy(repoRoot);
            const kintsugi = {
                policy: kintsugiPolicy,
                policyHash: policyHash(kintsugiPolicy),
                integrity: await verifyKintsugiIntegrity(repoRoot, { initializePolicy: false }),
            };
            const effective = {
                repoRoot,
                daemon: {
                    host,
                    port,
                    secretEnabled: secret.trim().length > 0,
                    maxBodyBytes,
                    rateLimit: {
                        windowMs,
                        maxRequests
                    }
                },
                paths: {
                    scanAllowedRoots: cfg.paths.scanAllowedRoots
                },
                allowlist,
                kintsugi
            };

            return writeJson(res, 200, { ok: true, result: redact(effective) } satisfies DaemonRunResponse);
        }

        if (req.method === "GET" && req.url.startsWith("/receipts")) {
            if (!checkRateLimit(req, res)) return;
            if (!requireSecret(req, res, secret)) return;

            const url = new URL(req.url, "http://localhost");
            const segments = url.pathname.split("/").filter(Boolean);
            // segments[0] === "receipts"
            const baseDir = path.join(repoRoot, ".auernyx", "receipts");

            if (segments.length === 1) {
                const limit = toInt(url.searchParams.get("limit"), 25);
                const maxLimit = Math.max(1, Math.min(200, limit));
                if (!fs.existsSync(baseDir)) {
                    return writeJson(res, 200, { ok: true, count: 0, receipts: [] });
                }

                // Optimize: Use partial selection - only keep top N instead of sorting all
                const dirEntries = fs
                    .readdirSync(baseDir, { withFileTypes: true })
                    .filter((d) => d.isDirectory() && isSafeReceiptSegment(d.name));

                type ReceiptEntry = { runId: string; mtimeMs: number };
                const top: ReceiptEntry[] = [];

                for (const d of dirEntries) {
                    const dirPath = path.join(baseDir, d.name);
                    let mtimeMs = 0;
                    try {
                        mtimeMs = fs.statSync(dirPath).mtimeMs;
                    } catch {
                        // ignore stat errors; treat as very old (mtimeMs = 0)
                    }

                    const entry: ReceiptEntry = { runId: d.name, mtimeMs };

                    // Maintain 'top' sorted ascending by mtimeMs (oldest first)
                    if (top.length < maxLimit) {
                        // Insert in sorted position
                        let inserted = false;
                        for (let i = 0; i < top.length; i++) {
                            if (entry.mtimeMs < top[i].mtimeMs) {
                                top.splice(i, 0, entry);
                                inserted = true;
                                break;
                            }
                        }
                        if (!inserted) {
                            top.push(entry);
                        }
                    } else if (maxLimit > 0 && entry.mtimeMs > top[0].mtimeMs) {
                        // Replace the smallest and reinsert to keep ascending order
                        top.shift();
                        let inserted = false;
                        for (let i = 0; i < top.length; i++) {
                            if (entry.mtimeMs < top[i].mtimeMs) {
                                top.splice(i, 0, entry);
                                inserted = true;
                                break;
                            }
                        }
                        if (!inserted) {
                            top.push(entry);
                        }
                    }
                }

                // Now sort descending by mtimeMs (newest first), as in the original code
                const entries = top.sort((a, b) => b.mtimeMs - a.mtimeMs);

                return writeJson(res, 200, { ok: true, count: entries.length, receipts: entries });
            }

            const runId = segments[1] ?? "";
            if (!isSafeReceiptSegment(runId)) {
                return writeJson(res, 400, { ok: false, error: "invalid_receipt_id" } satisfies DaemonRunResponse);
            }

            const runDir = path.join(baseDir, runId);
            if (!fs.existsSync(runDir) || !fs.statSync(runDir).isDirectory()) {
                return writeJson(res, 404, { ok: false, error: "receipt_not_found" } satisfies DaemonRunResponse);
            }

            if (segments.length === 2) {
                const files = fs
                    .readdirSync(runDir, { withFileTypes: true })
                    .filter((d) => d.isFile() && isSafeReceiptSegment(d.name))
                    .map((d) => d.name)
                    .sort();
                return writeJson(res, 200, { ok: true, runId, files });
            }

            if (segments.length === 3) {
                const fileName = segments[2] ?? "";
                if (!isSafeReceiptSegment(fileName)) {
                    return writeJson(res, 400, { ok: false, error: "invalid_receipt_file" } satisfies DaemonRunResponse);
                }

                const filePath = path.join(runDir, fileName);
                let st: fs.Stats;
                try {
                    st = fs.statSync(filePath);
                } catch {
                    return writeJson(res, 404, { ok: false, error: "receipt_file_not_found" } satisfies DaemonRunResponse);
                }
                if (!st.isFile()) {
                    return writeJson(res, 404, { ok: false, error: "receipt_file_not_found" } satisfies DaemonRunResponse);
                }

                const maxBytes = 2 * 1024 * 1024;
                if (st.size > maxBytes) {
                    return writeJson(res, 413, { ok: false, error: "receipt_file_too_large" } satisfies DaemonRunResponse);
                }

                const body = fs.readFileSync(filePath);
                res.writeHead(200, {
                    "content-type": contentTypeForReceiptFile(fileName),
                    "content-length": body.length
                });
                res.end(body);
                return;
            }

            return writeJson(res, 404, { ok: false, error: "not found" } satisfies DaemonRunResponse);
        }

        if (req.method === "POST" && req.url === "/run") {
            try {
                if (!checkRateLimit(req, res)) return;

                if (!requireSecret(req, res, secret)) return;

                const parsedBody = await readRequestBody(req, res, maxBodyBytes);
                if (!parsedBody.ok) return;
                const body = parsedBody.body as Partial<DaemonRunRequest>;
                const intent = typeof body.intent === "string" ? body.intent : "";
                if (!intent.trim()) {
                    return writeJson(res, 400, { ok: false, error: "missing intent" } satisfies DaemonRunResponse);
                }

                const normalized = normalizeIntent(intent);
                if (isMetaIntent(normalized)) {
                    const result = getMetaResult(repoRoot, core.sessionId, intent);
                    core.ledger.append(core.sessionId, "daemon.meta", { intent: normalized, result });
                    return writeJson(res, 200, { ok: true, result } satisfies DaemonRunResponse);
                }

                const approval = isValidApproval(body.approval) ? body.approval : undefined;
                const stepApprovals = Array.isArray(body.stepApprovals) ? (body.stepApprovals as any) : undefined;
                const evidence = Array.isArray(body.evidence) ? (body.evidence as any) : undefined;
                const lifecycle = await runLifecycle({
                    router: core.router,
                    ctx: { repoRoot, sessionId: core.sessionId, ledger: core.ledger },
                    intent,
                    input: body.input,
                    approval,
                    stepApprovals,
                    evidence,
                });

                if (!lifecycle.ok) {
                    const status = lifecycle.refusal?.code === "step_approval_required" ? 428 : 422;
                    return writeJson(res, status, {
                        ok: false,
                        ledgerProblem: lifecycle.ledgerProblem,
                        capability: lifecycle.capability,
                        error: lifecycle.refusal?.code ?? (lifecycle.refusal?.reason ?? "refused"),
                        // Steps may have run before the receipt failed; return what they did.
                        ...(lifecycle.receiptFailure ? { result: lifecycle.result } : {}),
                        hints: {
                            ...lifecycle.refusal,
                            plan: lifecycle.plan,
                            missingStepIds: lifecycle.missingStepIds,
                            receipt: lifecycle.receipt,
                            receiptFailure: lifecycle.receiptFailure,
                            writesStarted: lifecycle.writesStarted,
                        },
                    } satisfies DaemonRunResponse);
                }

                return writeJson(res, 200, {
                    ok: true,
                    capability: lifecycle.capability,
                    result: lifecycle.result,
                    ledgerProblem: lifecycle.ledgerProblem,
                } satisfies DaemonRunResponse);
            } catch (err) {
                if (err instanceof Error && err.message === "payload_too_large") {
                    return writeJson(res, 413, { ok: false, error: "payload_too_large" } satisfies DaemonRunResponse);
                }
                if (err instanceof ApprovalRequiredError) {
                    core.ledger.append(core.sessionId, "daemon.approval_required", { capability: err.capability });
                    return writeJson(res, 428, { ok: false, capability: err.capability, error: "approval_required" } satisfies DaemonRunResponse);
                }
                return writeInternalError(res, core, "/run", err);
            }
        }

        if (req.method === "POST" && req.url === "/plan") {
            try {
                if (!checkRateLimit(req, res)) return;
                if (!requireSecret(req, res, secret)) return;

                const parsedBody = await readRequestBody(req, res, maxBodyBytes);
                if (!parsedBody.ok) return;
                const body = parsedBody.body as Partial<DaemonRunRequest>;
                const intent = typeof body.intent === "string" ? body.intent : "";
                if (!intent.trim()) {
                    return writeJson(res, 400, { ok: false, error: "missing intent" } satisfies DaemonRunResponse);
                }

                const lifecycle = await runLifecycle({
                    router: core.router,
                    ctx: { repoRoot, sessionId: core.sessionId, ledger: core.ledger },
                    intent,
                    input: body.input,
                    // No approvals: force plan-only response.
                    stepApprovals: [],
                    planOnly: true,
                    evidence: Array.isArray(body.evidence) ? (body.evidence as any) : undefined,
                });

                // runLifecycle returns step_approval_required when approvals are missing; that is expected for /plan.
                // A plan whose receipt failed is still a refusal.
                if (lifecycle.plan && !lifecycle.receiptFailure) {
                    return writeJson(res, 200, {
                        ok: true,
                        capability: lifecycle.capability,
                        result: {
                            plan: lifecycle.plan,
                            missingStepIds: lifecycle.missingStepIds ?? [],
                            receipt: lifecycle.receipt,
                            // So the client can tell which repo it would change.
                            repoRoot: path.resolve(repoRoot),
                            // Only for a command that needs a signature: the one-time number to sign.
                            signing: core.signing.forPlan(lifecycle.plan, repoRoot),
                        }
                    } satisfies DaemonRunResponse);
                }

                return writeJson(res, 422, {
                    ok: false,
                    // Missing approvals are normal for /plan; the receipt is the real problem.
                    error: lifecycle.receiptFailure && lifecycle.missingStepIds
                        ? "REFUSE_AUDIT_WEAKENING"
                        : lifecycle.refusal?.code ?? (lifecycle.refusal?.reason ?? "refused"),
                    hints: { ...lifecycle.refusal, receiptFailure: lifecycle.receiptFailure },
                } satisfies DaemonRunResponse);
            } catch (err) {
                return writeInternalError(res, core, "/plan", err);
            }
        }

        if (req.method === "POST" && req.url === "/step") {
            try {
                if (!checkRateLimit(req, res)) return;
                if (!requireSecret(req, res, secret)) return;

                const parsedBody = await readRequestBody(req, res, maxBodyBytes);
                if (!parsedBody.ok) return;
                const body = parsedBody.body as any;
                const intent = typeof body.intent === "string" ? body.intent : "";
                const stepId = typeof body.stepId === "string" ? body.stepId : "";
                if (!intent.trim()) return writeJson(res, 400, { ok: false, error: "missing intent" } satisfies DaemonRunResponse);
                if (!stepId.trim()) return writeJson(res, 400, { ok: false, error: "missing stepId" } satisfies DaemonRunResponse);
                if (body.requestId !== undefined && !(typeof body.requestId === "string" && /^[A-Za-z0-9-]{1,64}$/.test(body.requestId))) {
                    return writeJson(res, 400, { ok: false, error: "invalid requestId" } satisfies DaemonRunResponse);
                }

                const approval = body.approval;
                const evidence = Array.isArray(body.evidence) ? body.evidence : undefined;

                // Execute by providing a single step approval; runLifecycle will enforce plan-based execution.
                const evidenceRefs = Array.isArray((approval as any)?.evidenceRefs) ? ((approval as any).evidenceRefs as unknown[]) : undefined;
                const approvalForStep = isValidApproval(approval)
                    ? [{ ...(approval as any), stepId, evidenceRefs: evidenceRefs?.filter((v) => typeof v === "string" && v.trim().length > 0) }]
                    : [];

                const lifecycle = await runLifecycle({
                    router: core.router,
                    ctx: { repoRoot, sessionId: core.sessionId, ledger: core.ledger },
                    intent,
                    input: body.input,
                    executeStepId: stepId,
                    stepApprovals: approvalForStep,
                    evidence,
                    requestId: body.requestId,
                });

                if (!lifecycle.ok) {
                    const status = lifecycle.refusal?.code === "step_approval_required" ? 428 : 422;
                    return writeJson(res, status, {
                        ok: false,
                        ledgerProblem: lifecycle.ledgerProblem,
                        capability: lifecycle.capability,
                        error: lifecycle.refusal?.code ?? (lifecycle.refusal?.reason ?? "refused"),
                        // Steps may have run before the receipt failed; return what they did.
                        ...(lifecycle.receiptFailure ? { result: lifecycle.result } : {}),
                        hints: {
                            ...lifecycle.refusal,
                            plan: lifecycle.plan,
                            missingStepIds: lifecycle.missingStepIds,
                            receipt: lifecycle.receipt,
                            receiptFailure: lifecycle.receiptFailure,
                            writesStarted: lifecycle.writesStarted,
                        },
                    } satisfies DaemonRunResponse);
                }

                const outputs = Array.isArray(lifecycle.result) ? (lifecycle.result as any[]) : [];
                const executedCapability =
                    typeof outputs[0]?.tool?.name === "string" ? (outputs[0].tool.name as string) : lifecycle.capability;

                return writeJson(res, 200, {
                    ok: true,
                    capability: executedCapability,
                    result: { outputs: lifecycle.result, receipt: lifecycle.receipt, plan: lifecycle.plan },
                    ledgerProblem: lifecycle.ledgerProblem,
                } satisfies DaemonRunResponse);
            } catch (err) {
                return writeInternalError(res, core, "/step", err);
            }
        }

        return writeJson(res, 404, { ok: false, error: "not found" } satisfies DaemonRunResponse);
    }

    server.listen(port, host, () => {
        // Deterministic, short status line.
        // eslint-disable-next-line no-console
        console.log(`Auernyx daemon listening on http://${host.includes(":") && !host.startsWith("[") ? `[${host}]` : host}:${port}`);
        // The file, never the secret itself.
        // eslint-disable-next-line no-console
        if (secretSavedAt) console.log(`Secret for the /ui page is in ${secretSavedAt} (same one every start)`);
        const signing = core.signing.status(repoRoot);
        // eslint-disable-next-line no-console
        if (signing.state === "off") console.error(SIGNING_OFF_WARNING);
        const keyLimit = core.signing.keyLimit(repoRoot);
        // eslint-disable-next-line no-console
        if (keyLimit) console.error(`WARNING: ${keyLimit.message}`);
    });

    const cleanup = () => {
        try {
            server.close();
        } catch {
            // ignore
        }
        instance.release();
    };

    process.once("exit", cleanup);
    process.once("SIGINT", () => {
        cleanup();
        process.exit(0);
    });
    process.once("SIGTERM", () => {
        cleanup();
        process.exit(0);
    });

    return server;
}

function parseArgs(argv: string[]): { repoRoot?: string } {
    const args = argv.slice(2);
    for (let i = 0; i < args.length; i++) {
        if (args[i] === "--root" && typeof args[i + 1] === "string") {
            return { repoRoot: args[i + 1] };
        }
    }
    return {};
}

// If executed directly: `node dist/core/server.js [--root <path>]`
if (require.main === module) {
    const parsed = parseArgs(process.argv);
    const root = parsed.repoRoot ?? process.cwd();
    startDaemon(root);
}
