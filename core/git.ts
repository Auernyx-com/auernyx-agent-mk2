import { execFileSync } from "child_process";
import * as fs from "fs";
import * as path from "path";

export type GitStatus = {
    ok: boolean;
    repoRoot?: string;
    porcelain?: string;
    error?: string;
};

// Where to start a helper program from: Node's own folder. Windows looks for
// git.exe in the starting folder first, and a repo could hold its own.
// The top of the drive if that folder is gone, as after an update of Node.
export function trustedCwd(): string {
    const dir = path.dirname(process.execPath);
    return fs.existsSync(dir) ? dir : path.parse(dir).root;
}

function runGit(cwd: string, args: string[]): string {
    return execFileSync("git", ["-C", path.resolve(cwd), ...args], { cwd: trustedCwd(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 256 * 1024 * 1024 });
}

export function detectGitRepoRoot(cwd: string): GitStatus {
    try {
        const out = runGit(cwd, ["rev-parse", "--show-toplevel"]).trim();
        if (!out) return { ok: false, error: "git_no_repo_root" };
        return { ok: true, repoRoot: out };
    } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
}

export function gitStatusPorcelain(cwd: string): GitStatus {
    try {
        const root = detectGitRepoRoot(cwd);
        if (!root.ok || !root.repoRoot) return root;
        const porcelain = runGit(root.repoRoot, ["status", "--porcelain"]).replace(/\r\n/g, "\n");
        return { ok: true, repoRoot: root.repoRoot, porcelain };
    } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
}

export function isDirtyPorcelain(porcelain: string | undefined): boolean {
    return typeof porcelain === "string" && porcelain.trim().length > 0;
}
