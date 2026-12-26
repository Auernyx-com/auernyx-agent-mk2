import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { randomUUID } from "crypto";
import { spawn, spawnSync, type ChildProcess } from "child_process";
import { trustedCwd } from "./git";
import { sha256FileHex } from "./integrity";
import { loadConfig } from "./config";
import { beforeAnyChange } from "./governanceRefusal";

export type SkjoldrFirewallStatus = {
    enabled: boolean;
    configuredPath: string;
    resolvedCommand?: string;
    statusArgs: string[];
    json: boolean;
    timeoutMs: number;
    available: boolean;
    notes: string[];

    baselineSnapshotPath?: string;
    baselineSnapshotHash?: string;
};

export type SkjoldrJsonEnvelope<T = unknown> = {
    ok: boolean;
    error_code?: string;
    message?: string;
    data?: T;
    [k: string]: unknown;
};

function fileExists(filePath: string): boolean {
    try {
        fs.accessSync(filePath, fs.constants.F_OK);
        return true;
    } catch {
        return false;
    }
}

// F_OK only tests existence, not type — a directory passes it too. The one
// real caller below needs "is this actually a file to run," not "does
// something exist at this path." Found via a test: when configuredPath
// points at an install directory (the documented, intended shape for
// auto-detection — "path" is a directory, "command" is left unset), the old
// fileExists(base) check saw the directory existed and returned the
// directory itself as the resolved command, without ever reaching the
// candidate-filename search below. available: true with a directory as
// resolvedCommand would then fail at spawn() time, not at this status
// check — false confidence exactly where a health check should catch it.
function isRegularFile(filePath: string): boolean {
    try {
        return fs.statSync(filePath).isFile();
    } catch {
        return false;
    }
}

export type SkjoldrSpawnSpec = { file: string; args: string[]; windowsVerbatimArguments?: boolean };

// Characters cmd.exe interprets even inside double quotes (or that break the
// quoting). Since Node's April 2024 security release, spawn() refuses .cmd/.bat
// without a shell exactly because of this kind of argument injection, so we
// go through cmd.exe ourselves and refuse anything we can't quote safely.
const CMD_UNSAFE = /["&|<>^%!\r\n]/;

// What the person has to rename: with a full path it is often a folder they didn't type.
function cmdRefusal(value: string, previous?: string): Error {
    const { dir } = path.win32.parse(value);
    const where = previous === "--profile" ? "profile name" : CMD_UNSAFE.test(dir) ? "folder name" : dir ? "file name" : "argument";
    const char = CMD_UNSAFE.exec(where === "folder name" ? dir : value)?.[0];
    return new Error(`Refusing to pass ${JSON.stringify(value)} through cmd.exe: the ${where} contains ${JSON.stringify(char)}, a character cmd.exe would interpret`);
}

// One place that decides HOW a resolved Skjoldr command is started, per file
// type and platform. Pure (platform is a parameter) so every branch is
// testable on any OS. Throws when the file type can't run on this platform.
export function buildSkjoldrSpawnSpec(
    commandPath: string,
    args: string[],
    platform: NodeJS.Platform = process.platform
): SkjoldrSpawnSpec {
    const a = args ?? [];
    const ext = path.extname(commandPath).toLowerCase();
    const win = platform === "win32";

    if (ext === ".ps1") {
        return {
            file: win ? "powershell.exe" : "pwsh",
            args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", commandPath, ...a],
        };
    }
    if (ext === ".cmd" || ext === ".bat") {
        if (!win) throw new Error(`Cannot run a ${ext} file on ${platform}: ${commandPath}`);
        const all = [commandPath, ...a];
        const bad = all.findIndex((x) => CMD_UNSAFE.test(x));
        if (bad !== -1) throw cmdRefusal(all[bad], all[bad - 1]);
        const line = all.map((x) => `"${x}"`).join(" ");
        return { file: "cmd.exe", args: ["/d", "/s", "/c", `"${line}"`], windowsVerbatimArguments: true };
    }
    if (ext === ".py") {
        return { file: win ? "python" : "python3", args: [commandPath, ...a] };
    }
    return { file: commandPath, args: a };
}

// The names Windows itself tries for a program without an extension.
function programNames(file: string, platform: NodeJS.Platform): string[] {
    return platform === "win32" && !path.extname(file) ? [`${file}.exe`, `${file}.com`, file] : [file];
}

// The full path of a bare program name (powershell.exe, pwsh, cmd.exe, python3).
// Only whole folders on PATH count: "." would mean the repo we are working on.
function findOnPath(file: string, platform: NodeJS.Platform = process.platform): string | undefined {
    const dirs = (process.env.PATH ?? "").split(path.delimiter).filter((d) => path.isAbsolute(d));
    return dirs.flatMap((d) => programNames(file, platform).map((n) => path.join(d, n))).find(isRegularFile);
}

const isBareName = (file: string) => !/[\\/]/.test(file) && !path.isAbsolute(file);
// Looked up on PATH. A bare .py or .ps1 is not: python and PowerShell open it as a file.
const isOnPathName = (command: string) => isBareName(command) && !/\.(py|ps1)$/i.test(command);

// The program to start, by its full path: Windows, and cmd.exe for a .cmd, would
// look in the folder we are in before PATH.
export function locateSkjoldrProgram(command: string, platform: NodeJS.Platform = process.platform): string {
    if (!isOnPathName(command)) return command;
    const found = findOnPath(command, platform);
    if (!found) throw new Error(`Skjoldr can't start: ${command} is not on PATH`);
    return found;
}

// Would starting this command find it? A path is that file. A bare name is looked
// up on PATH, except a script for python or PowerShell.
export function skjoldrCommandExists(command: string, platform: NodeJS.Platform = process.platform): boolean {
    if (isOnPathName(command)) return findOnPath(command, platform) !== undefined;
    return programNames(command, platform).some(isRegularFile);
}

// Throws if one of these calls would be refused. Run it before the first call, so a refusal means nothing ran.
export function checkSkjoldrCalls(resolvedCommand: string, calls: string[][]): void {
    const commandPath = locateSkjoldrProgram(resolvedCommand);
    for (const args of calls) buildSkjoldrSpawnSpec(commandPath, args);
}

// A relative path in the config is read from the repo, not from where the process was started.
function resolveCommand(repoRoot: string, configuredPath: string, configuredCommand: string, allowAutoDetect: boolean): { command?: string; notes: string[] } {
    const notes: string[] = [];

    const explicit = (configuredCommand ?? "").trim();
    if (explicit) {
        notes.push("Using configured command.");
        return { command: isOnPathName(explicit) ? explicit : path.resolve(repoRoot, explicit), notes };
    }

    if (!allowAutoDetect) {
        notes.push("No explicit command configured.");
        return { command: undefined, notes };
    }

    const givenPath = (configuredPath ?? "").trim();
    if (!givenPath) {
        notes.push("No path configured.");
        return { command: undefined, notes };
    }
    const base = path.resolve(repoRoot, givenPath);

    if (isRegularFile(base)) {
        notes.push("Path points directly to an existing file; using it as command.");
        return { command: base, notes };
    }

    // SkjoldrCLI.py / SkjoldrCLI.ps1 are the real entry points in the
    // skjoldr-firewall repo (same 4-verb JSON contract). Off Windows, .exe and
    // .cmd can't run, so only the Python CLI and PowerShell (via pwsh) apply,
    // with the Python CLI first.
    const windowsCandidates = [
        "skjoldr-firewall.exe",
        "skjoldr.exe",
        "skjoldr-firewall.cmd",
        "skjoldr.cmd",
        "skjoldr-firewall.ps1",
        "skjoldr.ps1",
        "SkjoldrCLI.ps1",
        "SkjoldrCLI.py",
    ];
    const otherCandidates = ["SkjoldrCLI.py", "SkjoldrCLI.ps1", "skjoldr-firewall.ps1", "skjoldr.ps1"];
    const candidates = (process.platform === "win32" ? windowsCandidates : otherCandidates).map((name) => path.join(base, name));

    for (const candidate of candidates) {
        if (isRegularFile(candidate)) {
            notes.push(`Auto-resolved command: ${candidate}`);
            return { command: candidate, notes };
        }
    }

    notes.push("No executable/script auto-detected in configured path.");
    return { command: undefined, notes };
}

export function getSkjoldrFirewallStatus(repoRoot: string, options?: { allowAutoDetect?: boolean }): SkjoldrFirewallStatus {
    const cfg = loadConfig(repoRoot);
    const addon = cfg.addons?.skjoldrFirewall;

    const enabled = Boolean(addon?.enabled);
    const configuredPath = (addon?.path ?? "").trim();
    const configuredCommand = (addon?.command ?? "").trim();
    const statusArgs = Array.isArray(addon?.statusArgs) ? addon!.statusArgs : ["status"];
    const json = addon?.json !== false;
    const timeoutMs = Number.isFinite(addon?.timeoutMs) ? Number(addon?.timeoutMs) : 15000;

    const baselineSnapshotPath = (addon?.baselineSnapshotPath ?? "").trim() || undefined;
    const baselineSnapshotHash = (addon?.baselineSnapshotHash ?? "").trim() || undefined;

    if (!enabled) {
        return {
            enabled: false,
            configuredPath,
            resolvedCommand: undefined,
            statusArgs,
            json,
            timeoutMs,
            available: false,
            notes: ["Add-on disabled via config."],
            baselineSnapshotPath,
            baselineSnapshotHash,
        };
    }

    const allowAutoDetect = options?.allowAutoDetect !== false;
    const resolved = resolveCommand(repoRoot, configuredPath, configuredCommand, allowAutoDetect);

    // A resolved command is only "available" if it can actually be started
    // here: the file type must run on this platform and any interpreter it
    // needs (powershell.exe / pwsh / cmd.exe / python3) must be on PATH.
    let available = Boolean(resolved.command);
    if (resolved.command) {
        try {
            const spec = buildSkjoldrSpawnSpec(resolved.command, statusArgs);
            const direct = spec.file === resolved.command;
            if (!skjoldrCommandExists(resolved.command)) {
                available = false;
                resolved.notes.push(`Command not found: ${resolved.command}`);
            } else if (!direct && !findOnPath(spec.file)) {
                available = false;
                resolved.notes.push(`Needs '${spec.file}' on PATH to run ${resolved.command}; not found.`);
            }
        } catch (e) {
            available = false;
            resolved.notes.push(e instanceof Error ? e.message : String(e));
        }
    }

    return {
        enabled: true,
        configuredPath,
        resolvedCommand: resolved.command,
        statusArgs,
        json,
        timeoutMs,
        available,
        notes: resolved.notes,
        baselineSnapshotPath,
        baselineSnapshotHash,
    };
}

// The last note says why there is no command to run.
export function skjoldrUnavailable(status: SkjoldrFirewallStatus): Error {
    return new Error(`Skjoldr command not configured/resolved. ${status.notes.slice(-1)[0] ?? ""}`.trim());
}

export function parseSkjoldrJson(stdout: string): SkjoldrJsonEnvelope {
    const trimmed = (stdout ?? "").trim();
    if (!trimmed) throw new Error("Skjoldr produced no stdout (expected JSON)");

    let parsed: unknown;
    try {
        parsed = JSON.parse(trimmed);
    } catch {
        throw new Error("Skjoldr stdout was not valid JSON");
    }

    if (!parsed || typeof parsed !== "object") throw new Error("Skjoldr JSON was not an object");

    const env = parsed as SkjoldrJsonEnvelope;
    if (typeof env.ok !== "boolean") throw new Error("Skjoldr JSON missing required boolean field: ok");
    return env;
}

// Everything a command starts inherits this variable. That finds work it left
// behind, which no longer has a parent that leads back to the command.
const RUN_MARK = "AUERNYX_SKJOLDR_RUN";

function markedPids(mark: string): number[] {
    const wanted = `${RUN_MARK}=${mark}`;
    return fs.readdirSync("/proc").filter((d) => /^\d+$/.test(d)).map(Number).filter((pid) => {
        try {
            return fs.readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(wanted);
        } catch {
            return false; // gone, or another user's
        }
    });
}

// Stops a command and everything it started: a firewall change must not go on
// after it was reported as timed out. Not a process group of its own, because
// that would take away the terminal a password prompt needs. Returns false if
// something is known to be left, or if there was no way to look.
function stopWithChildren(child: ChildProcess, mark: string): boolean {
    const pid = child.pid;
    if (pid === undefined) return true;
    // Already gone, yet its output is still open: something it started has it.
    const gone = child.exitCode !== null || child.signalCode !== null;
    if (process.platform === "win32") {
        return !gone && spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { cwd: trustedCwd(), windowsHide: true, timeout: 5000 }).status === 0;
    }

    const signal = (p: number, s: NodeJS.Signals) => {
        try {
            process.kill(p, s);
            return true;
        } catch (e) {
            return (e as NodeJS.ErrnoException).code === "ESRCH"; // gone already
        }
    };
    // Paused first, so none of them can start another one while we look.
    const found = new Set<number>();
    let ok = process.platform === "linux" || !gone;
    const pause = (p: number) => {
        if (found.has(p)) return false;
        found.add(p);
        ok = signal(p, "SIGSTOP") && ok;
        return true;
    };
    if (!gone) pause(pid);
    for (let grew = true; grew; ) {
        grew = false;
        if (process.platform === "linux") for (const p of markedPids(mark)) grew = pause(p) || grew;
        const ps = spawnSync("ps", ["-A", "-o", "pid=,ppid="], { cwd: trustedCwd(), encoding: "utf8", timeout: 5000 });
        if (ps.status !== 0) {
            ok = false;
            break;
        }
        for (const line of ps.stdout.split("\n")) {
            const [p, parent] = line.trim().split(/\s+/).map(Number);
            if (found.has(parent)) grew = pause(p) || grew;
        }
    }
    for (const p of found) ok = signal(p, "SIGKILL") && ok;
    return ok;
}

export async function runSkjoldrCommand(
    resolvedCommand: string,
    args: string[],
    timeoutMs: number
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
    const commandPath = locateSkjoldrProgram(resolvedCommand);

    const spawnSpec = buildSkjoldrSpawnSpec(commandPath, args ?? []);

    const file = locateSkjoldrProgram(spawnSpec.file); // python3, pwsh, cmd.exe

    const mark = randomUUID();
    return await new Promise((resolve, reject) => {
        const child = spawn(file, spawnSpec.args, {
            env: { ...process.env, [RUN_MARK]: mark },
            windowsHide: true,
            windowsVerbatimArguments: spawnSpec.windowsVerbatimArguments === true,
        });

        let stdout = "";
        let stderr = "";

        const timer = setTimeout(() => {
            const stopped = stopWithChildren(child, mark);
            reject(new Error(`Skjoldr command timed out after ${timeoutMs}ms` +
                (stopped
                    ? " and was stopped with what it started. It may have changed something first: check the firewall"
                    : ". Something it started may still be running and may still change things: check the firewall")));
        }, timeoutMs);

        child.stdout?.on("data", (d) => {
            stdout += String(d);
        });
        child.stderr?.on("data", (d) => {
            stderr += String(d);
        });

        child.on("error", (err) => {
            clearTimeout(timer);
            reject(err);
        });
        child.on("close", (code) => {
            clearTimeout(timer);
            resolve({ exitCode: code, stdout, stderr });
        });
    });
}

export async function runSkjoldrJsonCommand(
    resolvedCommand: string,
    args: string[],
    timeoutMs: number
): Promise<SkjoldrJsonEnvelope> {
    const result = await runSkjoldrCommand(resolvedCommand, args, timeoutMs);
    if (result.exitCode !== 0) {
        const msg = (result.stderr || result.stdout || "").trim();
        throw new Error(`Skjoldr exited non-zero (code=${String(result.exitCode)}): ${msg || "(no output)"}`);
    }
    return parseSkjoldrJson(result.stdout);
}

// Runs `use` with a copy of a firewall file in a new temp folder that other accounts can't open
// (on Windows: that has the temp folder's own permissions). Skjoldr opens the path it gets again on
// every call, so with the original a change after our check would reach the firewall.
export async function withPrivateCopy<T extends object>(
    filePath: string,
    use: (copyPath: string, copyHash: string) => Promise<T>
): Promise<T & { copyNotRemoved?: string }> {
    let dir: string | undefined;
    // Says what is left behind, or undefined. Never throws: that would hide how the firewall call ended.
    const remove = (): string | undefined => {
        if (!dir) return undefined;
        try {
            fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
            return undefined;
        } catch (e) {
            return `The temporary copy in ${dir} could not be removed: ${e instanceof Error ? e.message : String(e)}`;
        }
    };

    let result: T;
    try {
        let copyPath: string;
        let copyHash: string;
        try {
            const content = fs.readFileSync(filePath);
            dir = fs.mkdtempSync(path.join(path.resolve(os.tmpdir()), "auernyx-skjoldr-"));
            copyPath = path.join(dir, path.basename(filePath));
            fs.writeFileSync(copyPath, content, { mode: 0o600, flag: "wx" });
            copyHash = sha256FileHex(copyPath);
        } catch (e) {
            throw beforeAnyChange(e instanceof Error ? e : new Error(String(e)));
        }
        result = await use(copyPath, copyHash);
    } catch (e) {
        const left = remove();
        // The same error object, so its refusal marks stay.
        if (left && e instanceof Error) e.message += `. ${left}`;
        throw e;
    }
    const left = remove();
    return left ? { ...result, copyNotRemoved: left } : result;
}

export function verifyBaselineSnapshot(filePath: string, pinnedHash: string): { ok: true; actualHash: string } | { ok: false; error: string; actualHash?: string } {
    try {
        if (!fileExists(filePath)) return { ok: false, error: `Missing snapshot file: ${filePath}` };
        const actual = sha256FileHex(filePath);
        if (actual.trim().toLowerCase() !== pinnedHash.trim().toLowerCase()) {
            return { ok: false, error: `hash mismatch: pinned=${pinnedHash} actual=${actual}`, actualHash: actual };
        }
        return { ok: true, actualHash: actual };
    } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return { ok: false, error: msg };
    }
}
