import * as fs from "fs";
import * as path from "path";
import type { RouterContext } from "../core/router";
import { loadConfig } from "../core/config";
import { asRefusal } from "../core/governanceRefusal";

export interface ScanRepoInput {
    targetDir?: string;
}

function parseScanRepoInput(input: unknown): ScanRepoInput {
    if (!input || typeof input !== "object") return {};
    const maybe = input as Record<string, unknown>;
    return {
        targetDir: typeof maybe.targetDir === "string" ? maybe.targetDir : undefined
    };
}

export interface ScanRepoResult {
    root: string;
    fileCount: number;
    // Links are never followed: one can lead out of the allowed folder, or in a circle.
    linksSkipped: number;
    // Folders that couldn't be read, so their files are not in fileCount.
    unreadableCount: number;
    unreadable: string[]; // the first 20
}

export async function scanRepo(ctx: RouterContext, input?: unknown): Promise<ScanRepoResult> {
    const parsed = parseScanRepoInput(input);
    // A relative folder is read from the repo, not from where the process was started.
    const root = parsed.targetDir ? path.resolve(ctx.repoRoot, parsed.targetDir) : ctx.repoRoot;

    // Path enforcement: by default only allow scanning within repoRoot.
    // Additional allowed roots can be configured under config.auernyx.config.json -> paths.scanAllowedRoots.
    const cfg = loadConfig(ctx.repoRoot);
    const allowedRoots = (cfg.paths.scanAllowedRoots.length > 0 ? cfg.paths.scanAllowedRoots : [ctx.repoRoot]).map((r) => real(path.resolve(ctx.repoRoot, r)));

    // The folder a link in the path leads to is the one that must be allowed.
    // .native also gives a folder's own capital letters, on a disk where they don't matter.
    function real(p: string): string {
        try {
            return fs.realpathSync.native(p);
        } catch {
            return path.resolve(p);
        }
    }

    const isWithin = (candidate: string, base: string) => {
        const rel = path.relative(base, candidate);
        return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel);
    };

    const realRoot = real(root);
    const allowed = allowedRoots.some((base) => candidateEqualsOrWithin(realRoot, base));

    function candidateEqualsOrWithin(candidate: string, base: string): boolean {
        const c = path.resolve(candidate);
        const b = path.resolve(base);
        if (path.relative(b, c) === "") return true;
        return isWithin(c, b);
    }

    if (!allowed) {
        throw asRefusal(new Error("scan_root_not_allowed"));
    }

    const result: ScanRepoResult = { root, fileCount: 0, linksSkipped: 0, unreadableCount: 0, unreadable: [] };

    function walk(dir: string) {
        let entries: fs.Dirent[];
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch (e) {
            if (dir === realRoot) throw e; // nothing was scanned at all
            result.unreadableCount++;
            if (result.unreadable.length < 20) result.unreadable.push(path.relative(realRoot, dir));
            return;
        }
        for (const entry of entries) {
            if (entry.isSymbolicLink()) {
                result.linksSkipped++;
            } else if (entry.isDirectory()) {
                if (["node_modules", "dist", "logs", "artifacts"].includes(entry.name)) continue;
                walk(path.join(dir, entry.name));
            } else {
                result.fileCount++;
            }
        }
    }

    walk(realRoot);
    return result;
}
