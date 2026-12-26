import { spawnSync } from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

// The approver's public key: the trusted key file, and checking a signature against a key.

// One file for the whole PC with exactly one public key and the day it starts, in
// ssh-keygen's allowed-signers format:
//   approver namespaces="auernyx-approval",valid-after="20261226" ssh-ed25519 AAAA...
// No setting or environment variable may move it: that would be a way around the
// check. Tests pass another path as an argument.
export const APPROVERS_FILE = "/etc/auernyx/approvers";
export const SSH_KEYGEN = "/usr/bin/ssh-keygen";
export const SIGNATURE_NAMESPACE = "auernyx-approval";
const SIGNER = "approver";
const LINE_FORM = `${SIGNER} namespaces="${SIGNATURE_NAMESPACE}",valid-after="<YYYYMMDD>" <key type> <key>`;

export interface TrustedKey {
    key: string; // "<key type> <key>"
    fingerprint: string; // as ssh-keygen -l shows it
    validAfter: string; // YYYYMMDD, local time
}

export type KeyFile = { state: "off" } | ({ state: "on" } & TrustedKey) | { state: "broken"; problem: string };

// Only root may be able to change the key file. One that is there but can't be
// trusted never counts as "off".
export function checkKeyFile(file: string, trustedUid: number, now: number): KeyFile {
    if (process.platform !== "linux") return { state: "off" };
    for (const [p, isRight, kind] of [
        [path.dirname(file), (s: fs.Stats) => s.isDirectory(), "a plain folder"],
        [file, (s: fs.Stats) => s.isFile(), "a plain file"],
    ] as const) {
        const broken = (why: string): KeyFile => ({ state: "broken", problem: `${p} ${why}` });
        let stat: fs.Stats;
        try {
            stat = fs.lstatSync(p);
        } catch (err) {
            const code = (err as NodeJS.ErrnoException).code;
            return code === "ENOENT" ? { state: "off" } : broken(`can't be checked (${code})`);
        }
        if (!isRight(stat)) return broken(`is not ${kind}`);
        if (stat.uid !== trustedUid) return broken("does not belong to root");
        if (stat.mode & 0o022) return broken("can be changed by other accounts");
    }
    const broken = (why: string): KeyFile => ({ state: "broken", problem: `${file} ${why}` });
    let lines: string[];
    try {
        lines = fs.readFileSync(file, "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
    } catch {
        return broken("can't be read");
    }
    // ssh-keygen answers a damaged key file the way it answers a forged signature,
    // so the approver would be blamed for it.
    if (lines.length === 0) return broken("has no key in it");
    const keys = lines.map(parseKeyLine);
    if (keys.some((k) => !k)) return broken(`has a line that is not: ${LINE_FORM}`);
    if (keys.length > 1) return broken("has more than one key in it");
    const key = keys[0]!;
    const start = localMidnight(key.validAfter);
    if (start === undefined) return broken(`has a date that does not exist: ${key.validAfter}`);
    if (start > now) return broken(`has a key that starts in the future: ${key.validAfter}`);
    return { state: "on", ...key };
}

function parseKeyLine(line: string): TrustedKey | undefined {
    const [signer, options, type, blob] = line.split(/\s+/);
    const date = /^namespaces="([^"]*)",valid-after="(\d{8})"$/.exec(options ?? "");
    if (signer !== SIGNER || date?.[1] !== SIGNATURE_NAMESPACE) return undefined;
    const fingerprint = keyFingerprint(`${type} ${blob}`);
    return fingerprint ? { key: `${type} ${blob}`, fingerprint, validAfter: date[2] } : undefined;
}

// Any key type: a key is a row of parts, each after its length, and the first is the
// type. undefined: not a key.
export function keyFingerprint(key: string): string | undefined {
    const [type, blob] = key.split(" ");
    const bytes = Buffer.from(blob ?? "", "base64");
    const parts: string[] = [];
    let at = 0;
    while (at + 4 <= bytes.length) {
        const end = at + 4 + bytes.readUInt32BE(at);
        if (end > bytes.length) return undefined; // cut off
        parts.push(bytes.toString("latin1", at + 4, end));
        at = end;
    }
    if (at !== bytes.length || parts.length < 2 || parts[0] !== type) return undefined;
    return `SHA256:${crypto.createHash("sha256").update(bytes).digest("base64").replace(/=+$/, "")}`;
}

// When a YYYYMMDD day starts here, the way ssh-keygen reads it. days: that many days later.
export function localMidnight(day: string, days = 0): number | undefined {
    const [y, m, d] = [Number(day.slice(0, 4)), Number(day.slice(4, 6)), Number(day.slice(6, 8))];
    const date = new Date(y, m - 1, d);
    if (date.getFullYear() !== y || date.getMonth() !== m - 1 || date.getDate() !== d) return undefined;
    return new Date(y, m - 1, d + days).getTime();
}

// "unchecked": ssh-keygen gave no verdict, so nobody is accused of anything.
export function verifySignature(key: string, text: string, signature: string): "good" | "wrong" | "unchecked" {
    let dir: string | undefined;
    try {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "auernyx-sig-"));
        const sigFile = path.join(dir, "approval.sig");
        const keyFile = path.join(dir, "key");
        fs.writeFileSync(sigFile, signature, { mode: 0o600 });
        // The date was checked with the key file. An old record's key must still check out.
        fs.writeFileSync(keyFile, `${SIGNER} namespaces="${SIGNATURE_NAMESPACE}" ${key}\n`, { mode: 0o600 });
        const r = spawnSync(
            SSH_KEYGEN,
            ["-Y", "verify", "-f", keyFile, "-I", SIGNER, "-n", SIGNATURE_NAMESPACE, "-s", sigFile],
            { input: text, env: {}, timeout: 10_000 }
        );
        if (r.status === 0) return "good";
        // It gives 255 for a changed text, another key, another purpose and a broken signature alike.
        // Any other code is no verdict: 127, for example, when a library can't be loaded.
        return r.status === 255 ? "wrong" : "unchecked";
    } catch {
        return "unchecked";
    } finally {
        if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
}
