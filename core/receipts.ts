import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";

export type ReceiptEvent = {
    ts: string;
    kind: string;
    data?: unknown;
};

// file: receipt file name (never an absolute path). code: errno such as ENOSPC.
// detail: raw error text; may hold local paths, so keep it to local logs.
export type ReceiptFailure = { file: string; code: string; detail: string };

export class ReceiptUnavailableError extends Error {
    readonly failure: ReceiptFailure;
    constructor(failure: ReceiptFailure) {
        super(`receipt_unavailable:${failure.code}`);
        this.name = "ReceiptUnavailableError";
        this.failure = failure;
    }
}

// Writes never throw. The first failure is remembered and never cleared;
// callers must check failure() before acting and before reporting success.
export type ReceiptWriter = {
    runId: string;
    dirPath: string;
    writeJson(name: string, value: unknown): void;
    writeText(name: string, value: string): void;
    appendNdjson(name: string, value: unknown): void;
    ensureEmptyFile(name: string): void;
    appendEvent(kind: string, data?: unknown): void;
    finalize(): { runId: string; dirPath: string };
    failure(): ReceiptFailure | null;
    // Best effort, after a failure: make sure a record already on disk
    // (final.json, governance.json) can't still claim OK.
    replaceRecord(name: string, value: unknown): void;
};

function toFailure(file: string, err: unknown): ReceiptFailure {
    const errno = (err as NodeJS.ErrnoException | undefined)?.code;
    const code = typeof errno === "string" ? errno : err instanceof Error ? err.name : "unknown";
    return { file, code, detail: err instanceof Error ? err.message : String(err) };
}

const FINAL_NAME = "final.json";

function sha256Hex(buf: Buffer | string): string {
    return crypto.createHash("sha256").update(buf).digest("hex");
}

function ensureDir(p: string) {
    if (!fs.existsSync(p)) fs.mkdirSync(p, { recursive: true });
}

function ensureParentDir(filePath: string) {
    const dir = path.dirname(filePath);
    ensureDir(dir);
}

const REQUEST_NAME = "request.json";

// Ties a run to the client's request, so a client that never got a reply can
// find the receipt.
export function writeRequestRecord(receipt: ReceiptWriter, requestId: string, stepId: string | undefined): void {
    receipt.writeJson(REQUEST_NAME, { requestId, ...(stepId ? { stepId } : {}) });
}

export type RequestReceipt = { runId: string; dirPath: string; stepId?: string; status?: string };

// Oldest first. status is unset until the run has written final.json.
export function findReceiptsByRequestId(repoRoot: string, requestId: string): RequestReceipt[] {
    const baseDir = path.join(repoRoot, ".auernyx", "receipts");
    const readJson = (dirPath: string, name: string): any => {
        try {
            return JSON.parse(fs.readFileSync(path.join(dirPath, name), "utf8"));
        } catch {
            return undefined; // Not there, or still being written.
        }
    };
    let runIds: string[];
    try {
        runIds = fs.readdirSync(baseDir).sort();
    } catch {
        return [];
    }
    const found: RequestReceipt[] = [];
    for (const runId of runIds) {
        const dirPath = path.join(baseDir, runId);
        const request = readJson(dirPath, REQUEST_NAME);
        if (request?.requestId !== requestId) continue;
        const final = readJson(dirPath, FINAL_NAME);
        found.push({ runId, dirPath, stepId: request.stepId, status: final ? String(final.status ?? "no status") : undefined });
    }
    return found;
}

// null only when receiptsEnabled is false. Throws ReceiptUnavailableError when
// the receipt folder can't be created.
export function createReceiptWriter(repoRoot: string, options: { receiptsEnabled: boolean }): ReceiptWriter | null {
    if (!options.receiptsEnabled) return null;

    const runId = `${Date.now()}-${crypto.randomBytes(6).toString("hex")}`;
    const baseDir = path.join(repoRoot, ".auernyx", "receipts", runId);
    try {
        ensureDir(baseDir);
    } catch (err) {
        throw new ReceiptUnavailableError(toFailure("receipt folder", err));
    }

    const eventsPath = path.join(baseDir, "events.ndjson");
    const ndjsonFiles = new Set<string>();

    let firstFailure: ReceiptFailure | null = null;
    const attempt = (name: string, fn: () => void) => {
        try {
            fn();
        } catch (err) {
            firstFailure ??= toFailure(name, err);
        }
    };

    const writeWithHash = (name: string, body: string) => {
        const filePath = path.join(baseDir, name);
        ensureParentDir(filePath);
        fs.writeFileSync(filePath, body, "utf8");
        fs.writeFileSync(filePath + ".sha256", sha256Hex(body) + "\n", "utf8");
    };

    // final.json marks a run as complete, so it must never exist half-written:
    // a full disk used to leave it at 0 bytes. Write aside, then rename.
    const writeAside = (name: string, value: unknown) => {
        const filePath = path.join(baseDir, name);
        const tmpPath = filePath + ".tmp";
        const body = JSON.stringify(value, null, 2) + "\n";
        try {
            fs.writeFileSync(tmpPath, body, "utf8");
            fs.renameSync(tmpPath, filePath);
        } catch (err) {
            try {
                fs.rmSync(tmpPath, { force: true });
            } catch {
                // The write failure below is the one that matters.
            }
            throw err;
        }
        fs.writeFileSync(filePath + ".sha256", sha256Hex(body) + "\n", "utf8");
    };

    const writeJson = (name: string, value: unknown) =>
        attempt(name, () => {
            if (name === FINAL_NAME) writeAside(name, value);
            else writeWithHash(name, JSON.stringify(value, null, 2) + "\n");
        });

    const writeText = (name: string, value: string) =>
        attempt(name, () => writeWithHash(name, (value ?? "") + (value.endsWith("\n") ? "" : "\n")));

    const ensureEmptyFile = (name: string) =>
        attempt(name, () => {
            if (fs.existsSync(path.join(baseDir, name))) return;
            writeWithHash(name, "");
        });

    const appendNdjson = (name: string, value: unknown) =>
        attempt(name, () => {
            const filePath = path.join(baseDir, name);
            ensureParentDir(filePath);
            ndjsonFiles.add(filePath);
            fs.appendFileSync(filePath, JSON.stringify(value) + "\n", "utf8");
        });

    const appendEvent = (kind: string, data?: unknown) =>
        attempt("events.ndjson", () => {
            const event: ReceiptEvent = { ts: new Date().toISOString(), kind, data };
            fs.appendFileSync(eventsPath, JSON.stringify(event) + "\n", "utf8");
        });

    const sealFile = (filePath: string) =>
        attempt(path.basename(filePath) + ".sha256", () => {
            fs.writeFileSync(filePath + ".sha256", sha256Hex(fs.readFileSync(filePath)) + "\n", "utf8");
        });

    const finalize = () => {
        if (fs.existsSync(eventsPath)) sealFile(eventsPath);
        for (const fp of ndjsonFiles) sealFile(fp);
        return { runId, dirPath: baseDir };
    };

    const replaceRecord = (name: string, value: unknown) => {
        const filePath = path.join(baseDir, name);
        try {
            writeAside(name, value);
        } catch {
            try {
                // The correction landed and only its .sha256 failed: keep it.
                // The old hash no longer matches, so drop that instead.
                if (fs.existsSync(filePath) && fs.readFileSync(filePath, "utf8") === JSON.stringify(value, null, 2) + "\n") {
                    fs.rmSync(filePath + ".sha256", { force: true });
                    return;
                }
                // Can't write the correction. Renaming needs no free space, and
                // Feneris reports a run without final.json as incomplete.
                if (fs.existsSync(filePath)) fs.renameSync(filePath, path.join(baseDir, name.replace(/\.json$/, ".invalid.json")));
            } catch {
                // Nothing on disk can be fixed; the caller still reports it.
            }
        }
    };

    return {
        runId,
        dirPath: baseDir,
        writeJson,
        writeText,
        appendNdjson,
        ensureEmptyFile,
        appendEvent,
        finalize,
        failure: () => firstFailure,
        replaceRecord,
    };
}
