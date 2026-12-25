import { spawnSync } from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { loadConfig } from "./config";

// The secret every daemon command needs. A secret set by the operator
// (AUERNYX_SECRET, or daemon.secret in the config) is used as is. Otherwise the
// daemon makes one the first time it starts, saves it here, and reuses it at
// every later start. The CLI and VS Code read the same file.
export function daemonSecretPath(repoRoot: string): string {
    return path.join(repoRoot, ".auernyx", "daemon.secret");
}

const SAVED_SECRET = /^[A-Za-z0-9_-]{43}$/; // 32 random bytes, base64url

// Onboarding once put this text in the config it recommended. The repo is
// public, so as a secret it would be one everybody knows.
const PLACEHOLDER = /^\s*<set AUERNYX_SECRET\b/;

export function configuredDaemonSecret(repoRoot: string): string | null {
    // An empty AUERNYX_SECRET counts as not set; it must not hide the config's.
    const fromConfig = loadConfig(repoRoot).daemon;
    for (const secret of [process.env.AUERNYX_SECRET, fromConfig.secret]) {
        if (!secret || secret.trim().length === 0) continue;
        if (PLACEHOLDER.test(secret)) {
            throw new Error(
                "refusing to start: the daemon secret is still the public placeholder text from onboarding. " +
                "Clear daemon.secret in config/auernyx.config.json and the daemon makes its own, or set AUERNYX_SECRET."
            );
        }
        return secret;
    }
    if (fromConfig.secretProblem) throw new Error(`refusing to start: ${fromConfig.secretProblem}, or set AUERNYX_SECRET.`);
    return null;
}

function unusable(file: string, why: string): Error {
    return new Error(
        `refusing to start: ${file} ${why}. Delete it and start again to make a new one, ` +
        `or set AUERNYX_SECRET.`
    );
}

// null when there is no file yet. Throws when there is one that can't be trusted.
function readSavedSecret(file: string): string | null {
    let st: fs.Stats;
    try {
        st = fs.lstatSync(file);
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw unusable(file, `can't be read (${(e as Error).message})`);
    }
    if (!st.isFile()) throw unusable(file, "is not a regular file");
    // Windows has no such mode bits; the file takes the folder's permissions there.
    if (process.platform !== "win32") {
        if (st.uid !== process.getuid?.()) throw unusable(file, "belongs to another user");
        if (st.mode & 0o077) throw unusable(file, "can be opened by other users");
    }
    let text: string;
    try {
        text = fs.readFileSync(file, "utf8").trim();
    } catch (e) {
        throw unusable(file, `can't be read (${(e as Error).message})`);
    }
    if (!SAVED_SECRET.test(text)) throw unusable(file, "is damaged");
    return text;
}

// Exit code of a git command about this repo; null if git couldn't run. Started
// from Node's own folder: Windows looks for git.exe in the starting folder first,
// and a repo could hold its own.
function gitExit(repoRoot: string, args: string[]): number | null {
    return spawnSync("git", ["-C", path.resolve(repoRoot), ...args], { cwd: path.dirname(process.execPath), timeout: 5000 }).status;
}

// --root can point at a repo that doesn't ignore .auernyx/, and the secret must
// never be committed there. Adds a rule only when git doesn't already ignore it:
// an edited .gitignore would make the repo dirty and block approved writes.
function keepOutOfGit(repoRoot: string) {
    const checkIgnored = () => gitExit(repoRoot, ["check-ignore", "-q", ".auernyx/daemon.secret"]);
    if (checkIgnored() === 0) return;

    const file = path.join(repoRoot, ".auernyx", ".gitignore");
    let text = "";
    try {
        // Git doesn't follow a linked .gitignore, and it could point anywhere.
        if (!fs.lstatSync(file).isFile()) throw new Error(`${file} is not a regular file`);
        text = fs.readFileSync(file, "utf8");
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    if (!text.split(/\r?\n/).includes("/daemon.secret*")) {
        // Added at the end, never rewritten, so a crash can't lose the rules there.
        const start = text === "" ? "/.gitignore\n" : text.endsWith("\n") ? "" : "\n";
        fs.appendFileSync(file, `${start}/daemon.secret*\n`, "utf8");
    }
    // 1 = git answered "not ignored". Anything else: not a git repo, or no git.
    if (checkIgnored() === 1) throw new Error(`git would still pick it up, check the rules in ${file}`);
}

// For the daemon. Throws rather than ever running without a secret.
export function loadOrCreateDaemonSecret(repoRoot: string): { secret: string; savedAt: string | null } {
    const configured = configuredDaemonSecret(repoRoot);
    if (configured !== null) return { secret: configured, savedAt: null };

    const file = daemonSecretPath(repoRoot);
    const saved = readSavedSecret(file);
    if (saved !== null) {
        if (gitExit(repoRoot, ["ls-files", "--error-unmatch", ".auernyx/daemon.secret"]) === 0) {
            throw new Error(
                `refusing to start: ${file} is committed to git, so others may have it. Run ` +
                `"git rm --cached .auernyx/daemon.secret", delete the file and start again to make a new one.`
            );
        }
        try {
            keepOutOfGit(repoRoot);
        } catch (e) {
            // eslint-disable-next-line no-console
            console.error(`[daemon] Make sure git ignores ${file} (${(e as Error).message}).`);
        }
        return { secret: saved, savedAt: file };
    }

    const cantSave = (e: unknown) => new Error(
        `refusing to start: the daemon secret can't be kept safely in ${file} (${(e as Error).message}). ` +
        `Fix that, or set AUERNYX_SECRET.`
    );
    try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        keepOutOfGit(repoRoot);
    } catch (e) {
        throw cantSave(e);
    }

    const secret = crypto.randomBytes(32).toString("base64url");
    // Written in full under another name first, so a crash can't leave half a file.
    const tmp = `${file}.${process.pid}.tmp`;
    try {
        fs.rmSync(tmp, { force: true });
        fs.writeFileSync(tmp, secret + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
        fs.renameSync(tmp, file);
    } catch (e) {
        try {
            fs.rmSync(tmp, { force: true });
        } catch {
            // The error below already stops the daemon and names the folder.
        }
        throw cantSave(e);
    }
    // Some drives (NTFS, exFAT) ignore file permissions. Clients would refuse
    // the file, so find out now instead of answering 401 to everything.
    try {
        readSavedSecret(file);
    } catch {
        fs.rmSync(file, { force: true });
        throw new Error(
            `refusing to start: this drive can't keep ${file} private to your user. ` +
            `Deleting the file won't help; set AUERNYX_SECRET instead.`
        );
    }
    return { secret, savedAt: file };
}

// For clients. null = none to send; the daemon then answers 401.
export function findDaemonSecret(repoRoot: string): string | null {
    try {
        const configured = configuredDaemonSecret(repoRoot);
        if (configured !== null) return configured;
        return readSavedSecret(daemonSecretPath(repoRoot));
    } catch {
        return null;
    }
}
