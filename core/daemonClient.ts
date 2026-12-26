import * as crypto from "crypto";
import * as fs from "fs";
import * as http from "http";
import * as path from "path";
import { loadConfig } from "./config";
import { daemonSecretPath, findDaemonSecret } from "./daemonSecret";
import { findReceiptsByRequestId } from "./receipts";

export interface DaemonRunResponse {
    ok: boolean;
    capability?: string;
    result?: unknown;
    error?: string;
    // Why it failed, in more detail than the error code. Callers must show it
    // (and any result).
    reason?: string;
    // Folder of the step's receipt, when known.
    receiptDirPath?: string;
    // The repo the daemon works on; it may not be the caller's. Set with
    // step_approval_required.
    daemonRepoRoot?: string;
    // Something ran, or may have: running it again could repeat a write.
    mayHaveRun?: boolean;
    // Steps ran, but the daemon could not save their audit ledger entries.
    ledgerProblem?: string;
}

// Connected, but no answer to a request that runs nothing. Nothing ran.
export const DAEMON_BUSY = "daemon_busy";
// The daemon's own router found no command in the words (core/runLifecycle.ts).
export const DAEMON_UNROUTABLE = "unroutable_intent:unroutable_intent";
// A step was sent and its result never came back. It may have run.
export const OUTCOME_UNKNOWN = "outcome_unknown";
// The plan or repo is no longer the one the person approved. Nothing ran.
export const DAEMON_CHANGED = "daemon_changed";
// The daemon was started for another repo than the caller's. Nothing ran.
export const DAEMON_OTHER_REPO = "daemon_other_repo";
// Its plan doesn't say which repo it works on, as daemons before 2026-12-24 didn't.
export const DAEMON_OUTDATED = "daemon_outdated";
// The daemon went away between steps: earlier ones ran, the next was not sent.
export const DAEMON_LOST_PARTWAY = "daemon_lost_partway";

// Links count as the folder they point to. native: also gives the folder's own
// capital letters, where the disk ignores them (macOS, Windows).
export function isSameFolder(a: string, b: string): boolean {
    const real = (p: string) => {
        try {
            return fs.realpathSync.native(p);
        } catch {
            return path.resolve(p);
        }
    };
    return path.relative(real(a), real(b)) === "";
}

// A receipt failure comes back with why it failed and what already ran.
function receiptFailureDetail(json: any, earlierStepIds: string[] = []): Pick<DaemonRunResponse, "reason" | "result"> {
    if (!json?.hints?.receiptFailure || typeof json.hints.reason !== "string") return {};
    // Each /step is its own run, so the daemon's reason can't know about these.
    const earlier = earlierStepIds.length ? `; earlier steps already run: ${earlierStepIds.join(",")}` : "";
    return { reason: json.hints.reason + earlier, ...(json.result !== undefined ? { result: json.result } : {}) };
}

export interface DaemonClientOptions {
    repoRoot: string;
    // Wait for a connection. (isDaemonHealthy: also the wait for the reply.)
    timeoutMs?: number;
    // Waits for a reply once connected.
    planTimeoutMs?: number;
    stepTimeoutMs?: number;
    // Called once if a step is still running after SLOW_STEP_MS.
    onSlowStep?: () => void;
    // What the person approved. If the daemon now answers with something else,
    // no step is sent.
    approved?: { planId?: string; daemonRepoRoot?: string };
}

const CONNECT_TIMEOUT_MS = 1500;
const PLAN_TIMEOUT_MS = 10_000;
// The slowest shipped step (a Skjoldr apply) may take 4 calls of 15s each.
const STEP_TIMEOUT_MS = 120_000;
const SLOW_STEP_MS = 1500;

// no_connection: nothing was delivered. no_reply: the daemon may have received
// the request and may still act on it. bad_reply: a full answer, but not JSON.
class DaemonRequestError extends Error {
    constructor(readonly kind: "no_connection" | "no_reply" | "bad_reply", detail: string) {
        super(detail);
        this.name = "DaemonRequestError";
    }
}

function requestJson(
    opts: http.RequestOptions,
    body: unknown,
    connectTimeoutMs: number,
    replyTimeoutMs: number
): Promise<{ status: number; json: unknown }> {
    return new Promise((resolve, reject) => {
        // Once connected the request may have been delivered, even if this side
        // never hears back. Only a request that never connected is safe to redo.
        let connected = false;
        let timer: NodeJS.Timeout;
        const fail = (detail: string) => {
            clearTimeout(timer);
            reject(new DaemonRequestError(connected ? "no_reply" : "no_connection", detail));
        };

        const payload = body ? Buffer.from(JSON.stringify(body), "utf8") : undefined;

        const req = http.request(
            {
                ...opts,
                // A fresh connection each time, so "connected" is about this request.
                agent: false,
                headers: {
                    "content-type": "application/json; charset=utf-8",
                    ...(payload ? { "content-length": payload.byteLength } : {}),
                    ...(opts.headers ?? {})
                }
            },
            (res) => {
                const chunks: Buffer[] = [];
                res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
                res.on("error", (e) => fail(e.message));
                res.on("end", () => {
                    clearTimeout(timer);
                    const raw = Buffer.concat(chunks).toString("utf8").trim();
                    try {
                        resolve({ status: res.statusCode ?? 0, json: raw ? JSON.parse(raw) : {} });
                    } catch {
                        reject(new DaemonRequestError("bad_reply", "reply was not JSON"));
                    }
                });
            }
        );

        const startTimer = (ms: number) => setTimeout(() => {
            fail("timeout");
            req.destroy();
        }, ms);
        timer = startTimer(connectTimeoutMs);
        req.on("socket", (socket) => {
            socket.once("connect", () => {
                connected = true;
                clearTimeout(timer);
                timer = startTimer(replyTimeoutMs);
            });
        });

        req.on("error", (e: NodeJS.ErrnoException) => {
            // HPE_*: whatever answered does not speak HTTP.
            if (!e.code?.startsWith("HPE_")) return fail(e.message);
            clearTimeout(timer);
            reject(new DaemonRequestError("bad_reply", e.message));
        });
        if (payload) req.write(payload);
        req.end();
    });
}

export function getDaemonAddress(repoRoot: string): { host: string; port: number } {
    const cfg = loadConfig(repoRoot);
    const host = process.env.AUERNYX_HOST?.trim() || cfg.daemon.host;
    const port = process.env.AUERNYX_PORT ? Number(process.env.AUERNYX_PORT) : cfg.daemon.port;

    return {
        host,
        port: Number.isFinite(port) && port > 0 ? port : cfg.daemon.port
    };
}

// The daemon's own 401: it refused before doing anything with the request.
export const DAEMON_UNAUTHORIZED = "unauthorized";

function unauthorizedReason(repoRoot: string, doneStepIds: string[] = []): string {
    const ran = doneStepIds.length ? `Earlier steps already run: ${doneStepIds.join(",")}.` : "Nothing ran.";
    return `The daemon did not accept this command's secret. ${ran} The secret comes from AUERNYX_SECRET, then daemon.secret in the config, then ${daemonSecretPath(repoRoot)}. If the daemon was started for another repo or with its own AUERNYX_SECRET, use the same one here.`;
}

function receiptDirIn(holder: any): Pick<DaemonRunResponse, "receiptDirPath"> {
    const dir = holder?.receipt?.dirPath;
    return typeof dir === "string" ? { receiptDirPath: dir } : {};
}

// What the receipts on disk say about a request the daemon never answered.
function receiptLines(receiptsDir: string, requestId: string): string {
    const found = findReceiptsByRequestId(receiptsDir, requestId);
    if (found.length === 0) {
        return `No receipt found yet for request ${requestId}. Look for it in request.json under ${receiptsDir}.`;
    }
    return found
        .map((r) => `Receipt for ${r.stepId ?? "run"}: ${r.dirPath} (${r.status ? `finished: ${r.status}${r.writesStarted?.length ? ", but it may have changed something" : ""}` : "not finished: still running, or stopped partway"})`)
        .join("\n");
}

function lastReceiptDir(receiptsDir: string, requestId: string): Pick<DaemonRunResponse, "receiptDirPath"> {
    const dir = findReceiptsByRequestId(receiptsDir, requestId).pop()?.dirPath;
    return dir ? { receiptDirPath: dir } : {};
}

// null means the daemon was never reached and nothing was sent to run, so the
// caller may run the request locally. Anything else must not be re-run.
export async function tryRunViaDaemon(
    opts: DaemonClientOptions,
    intent: string,
    input?: unknown,
    approval?: unknown
): Promise<DaemonRunResponse | null> {
    const { host, port } = getDaemonAddress(opts.repoRoot);
    const secret = findDaemonSecret(opts.repoRoot);
    const headers = secret !== null ? { "x-auernyx-secret": secret } : undefined;

    const post = async (path: string, body: unknown, replyTimeoutMs: number) =>
        requestJson(
            {
                host,
                port,
                method: "POST",
                path,
                headers
            },
            body,
            opts.timeoutMs ?? CONNECT_TIMEOUT_MS,
            replyTimeoutMs
        );
    const planTimeoutMs = opts.planTimeoutMs ?? PLAN_TIMEOUT_MS;

    // Shared by every step of this call and saved in each step's receipt.
    const requestId = crypto.randomUUID();
    const doneStepIds: string[] = [];
    let sendingStepId: string | undefined;
    let receiptsDir = path.join(opts.repoRoot, ".auernyx", "receipts");
    let slowTimer: NodeJS.Timeout | undefined;

    try {
        // Meta intents still go through /run.
        const normalized = (intent ?? "").trim().toLowerCase();
        const isMeta =
            normalized === "ping" ||
            normalized === "health" ||
            normalized === "help" ||
            normalized === "capabilities" ||
            normalized === "list" ||
            normalized === "status";

        if (isMeta) {
            const { status, json } = await post("/run", { intent, input, approval }, planTimeoutMs);

            if (typeof json !== "object" || json === null) return null;
            const resp = json as Partial<DaemonRunResponse>;

            if (status >= 400) {
                return {
                    ok: false,
                    capability: typeof resp.capability === "string" ? resp.capability : undefined,
                    error: typeof resp.error === "string" ? resp.error : `HTTP ${status}`,
                    ...(status === 401 ? { reason: unauthorizedReason(opts.repoRoot) } : {})
                };
            }

            return {
                ok: Boolean(resp.ok),
                capability: typeof resp.capability === "string" ? resp.capability : undefined,
                result: resp.result,
                error: typeof resp.error === "string" ? resp.error : undefined
            };
        }

        // Governed orchestrator loop: /plan -> /step.
        const planResp = await post("/plan", { intent, input }, planTimeoutMs);
        const planJson = planResp.json as any;
        if (typeof planJson !== "object" || planJson === null) return null;

        const plan = planJson?.result?.plan;
        // The daemon may have been started for another repo; its receipts are there.
        const planReceiptDir = planJson?.result?.receipt?.dirPath;
        if (typeof planReceiptDir === "string") receiptsDir = path.dirname(planReceiptDir);
        const daemonRepoRoot = typeof planJson?.result?.repoRoot === "string" ? planJson.result.repoRoot : undefined;
        const capability = typeof planJson?.capability === "string" ? planJson.capability : undefined;

        // No point asking for approval: there is no plan to approve, or the run
        // can't be recorded.
        if (planResp.status >= 400) {
            return {
                ok: false,
                capability,
                error: typeof planJson.error === "string" ? planJson.error : `HTTP ${planResp.status}`,
                ...(typeof planJson.hints?.reason === "string" ? { reason: planJson.hints.reason } : {}),
                ...(planResp.status === 401 ? { reason: unauthorizedReason(opts.repoRoot) } : {}),
                ...receiptFailureDetail(planJson)
            };
        }

        const stepIds: string[] = Array.isArray(plan?.steps)
            ? plan.steps
                  .map((s: any) => (typeof s?.id === "string" ? s.id : undefined))
                  .filter((id: string | undefined): id is string => Boolean(id))
            : ["step-1"];

        if (!approval) {
            return {
                ok: false,
                capability,
                error: "step_approval_required",
                // Include plan so callers can decide whether to auto-approve READ_ONLY flows.
                // signing: the one-time number, when the command needs a signature.
                result: { plan, signing: planJson.result?.signing },
                daemonRepoRoot
            };
        }

        if (opts.approved && (opts.approved.planId !== plan?.planId || opts.approved.daemonRepoRoot !== daemonRepoRoot)) {
            return {
                ok: false,
                capability,
                error: DAEMON_CHANGED,
                reason: "The daemon changed while you were approving: its plan or its repo is no longer the one you approved. Nothing ran."
            };
        }

        // Was a single `/step` call always targeting stepIds[0] — for the
        // system's only real multi-step plan (searchDocApply: step-1
        // preview/READ_ONLY, step-2 apply/CONTROLLED_WRITE), a caller who
        // received the plan, prompted a human, and retried with a fully
        // apply-ready approval (apply:true, confirm:"APPLY", a matching
        // identity, acknowledgedRollbackPointIds) still only ever re-ran
        // step-1's preview — ok:true, capability:"searchDocPreview", and the
        // actual write never happened. No error, no refusal: a human
        // approving "apply this" would have seen success while nothing was
        // ever written. Verified directly end to end before fixing (a real
        // daemon, the exact two-call sequence clients/cli/auernyx.ts makes).
        // Fixed by driving every step in the plan to completion with the one
        // approval given — correct for this system's actual shape: a
        // user_assertion evidence requirement (the only kind any shipped
        // capability declares) is satisfied by the approval's own identity,
        // not a per-step evidenceRefs list, so reusing one approval across
        // steps is not a gap for anything that exists today.
        let lastStepJson: any = null;
        let ledgerProblem: string | undefined;
        let lastCapability = capability;
        if (opts.onSlowStep) slowTimer = setTimeout(opts.onSlowStep, SLOW_STEP_MS);
        const isWrite = (id: string) =>
            String(plan?.steps?.find((s: any) => s?.id === id)?.type).toUpperCase() !== "READ_ONLY";
        const armed = (approval as { apply?: unknown }).apply === true;
        for (const stepId of stepIds) {
            // Not armed: the read-only steps are the answer. The write would only
            // answer with an empty preview and hide theirs.
            if (!armed && doneStepIds.length > 0 && isWrite(stepId)) break;
            sendingStepId = stepId;
            const stepResp = await post("/step", { intent, input, stepId, approval, requestId }, opts.stepTimeoutMs ?? STEP_TIMEOUT_MS);
            const stepJson = stepResp.json as any;
            lastStepJson = stepJson;
            if (typeof stepJson?.ledgerProblem === "string") ledgerProblem = stepJson.ledgerProblem;
            lastCapability = typeof stepJson?.capability === "string" ? stepJson.capability : lastCapability;

            if (stepResp.status >= 400) {
                const started: string[] = Array.isArray(stepJson?.hints?.writesStarted) ? stepJson.hints.writesStarted : [];
                // A crash reply (5xx) can't say how far the step got.
                const crashed = stepResp.status >= 500 && isWrite(stepId);
                const writes = [...doneStepIds.filter(isWrite), ...(crashed ? [stepId] : started)];
                const why = typeof stepJson?.hints?.reason === "string" ? ` (${stepJson.hints.reason})` : "";
                return {
                    ok: false,
                    capability: lastCapability,
                    error: typeof stepJson?.error === "string" ? stepJson.error : `HTTP ${stepResp.status}`,
                    ...(typeof stepJson?.hints?.reason === "string" ? { reason: stepJson.hints.reason } : {}),
                    ...(stepResp.status === 401 ? { reason: unauthorizedReason(opts.repoRoot, doneStepIds) } : {}),
                    ...receiptDirIn(stepJson?.hints),
                    ...(ledgerProblem ? { ledgerProblem } : {}),
                    ...(writes.length ? {
                        mayHaveRun: true,
                        reason: `${stepId} failed${why}. These steps may have changed something, and it was not undone: ${writes.join(",")}. Check the receipt before running this again.\n${receiptLines(receiptsDir, requestId)}`
                    } : {}),
                    ...receiptFailureDetail(stepJson, doneStepIds)
                };
            }
            doneStepIds.push(stepId);
        }

        return {
            ok: Boolean(lastStepJson?.ok),
            capability: lastCapability,
            result: lastStepJson?.result,
            ...receiptDirIn(lastStepJson?.result),
            ...(ledgerProblem ? { ledgerProblem } : {}),
            error: typeof lastStepJson?.error === "string" ? lastStepJson.error : undefined
        };
    } catch (err) {
        // Anything else (such as an invalid port) is thrown before a request is
        // sent, unless a step is already under way.
        const kind = err instanceof DaemonRequestError ? err.kind : sendingStepId ? "no_reply" : "no_connection";
        const detail = err instanceof Error ? err.message : String(err);
        const earlier = doneStepIds.length ? ` Earlier steps already run: ${doneStepIds.join(",")}.` : "";

        if (kind === "no_connection") {
            if (doneStepIds.length === 0) return null;
            return {
                ok: false,
                error: DAEMON_LOST_PARTWAY,
                mayHaveRun: true,
                ...lastReceiptDir(receiptsDir, requestId),
                reason: `The daemon went away. ${sendingStepId} was not started.${earlier} Check the receipt before running this again.\n${receiptLines(receiptsDir, requestId)}`
            };
        }

        if (sendingStepId) {
            return {
                ok: false,
                error: OUTCOME_UNKNOWN,
                mayHaveRun: true,
                ...lastReceiptDir(receiptsDir, requestId),
                reason: `The daemon did not report a result for ${sendingStepId} (${detail}). It may have run, or may still be running.${earlier} Don't run this again until you check the receipt.\n${receiptLines(receiptsDir, requestId)}`
            };
        }

        // Not HTTP or not JSON: some other program has this port, so there is no daemon.
        if (kind === "bad_reply") return null;
        return { ok: false, error: DAEMON_BUSY, reason: `The daemon is there but did not answer (${detail}). Nothing ran.` };
    } finally {
        clearTimeout(slowTimer);
    }
}

export async function isDaemonHealthy(opts: DaemonClientOptions): Promise<boolean> {
    const { host, port } = getDaemonAddress(opts.repoRoot);

    try {
        const { status, json } = await requestJson(
            {
                host,
                port,
                method: "GET",
                path: "/health"
            },
            undefined,
            opts.timeoutMs ?? 750,
            opts.timeoutMs ?? 750
        );

        if (status !== 200) return false;
        if (typeof json !== "object" || json === null) return false;
        return (json as { ok?: unknown }).ok === true;
    } catch {
        return false;
    }
}
