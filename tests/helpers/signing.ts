import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { execFileSync } from "child_process";
import { SIGNATURE_NAMESPACE, SSH_KEYGEN } from "../../core/signedApproval";

export const UID = process.getuid?.() ?? 0;

// YYYYMMDD, local time, that many days from today.
export function day(offset = 0): string {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
}

export const keyLine = (publicKey: string, validAfter = day()) =>
  `approver namespaces="${SIGNATURE_NAMESPACE}",valid-after="${validAfter}" ${publicKey.trim()}\n`;

// Throwaway keys in a temp folder, and a trusted key file naming the first one.
// Tests can't make a file owned by root, so they pass their own user as the trusted owner.
export function makeSigning(keyName = "key", validAfter?: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mk2-signing-test-"));
  const makeKey = (name: string, passphrase = "") => {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    execFileSync(SSH_KEYGEN, ["-q", "-t", "ed25519", "-N", passphrase, "-C", "", "-f", file]);
    return file;
  };
  const trust = (key: string, validAfter?: string) => {
    const file = path.join(dir, "trusted", "approvers");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.chmodSync(path.dirname(file), 0o755);
    fs.writeFileSync(file, keyLine(fs.readFileSync(`${key}.pub`, "utf8"), validAfter));
    fs.chmodSync(file, 0o644);
    return file;
  };
  const key = makeKey(keyName);
  return { dir, key, makeKey, trust, approversFile: trust(key, validAfter) };
}

export function sign(text: string, key: string, namespace = SIGNATURE_NAMESPACE): string {
  return execFileSync(SSH_KEYGEN, ["-q", "-Y", "sign", "-f", key, "-n", namespace], { input: text, encoding: "utf8" });
}

// One field of a key file: its length, then its bytes.
export function sshPart(value: string | Buffer): Buffer {
  const bytes = Buffer.from(value as string);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}

// The key file a security key leaves on the PC, made by hand (no hardware), without a passphrase.
export function openSecurityKeyFile(): string {
  const key = [sshPart("sk-ssh-ed25519@openssh.com"), sshPart(Buffer.alloc(32, 7)), sshPart("ssh:")];
  const secret = [Buffer.alloc(8), ...key, Buffer.from([1]), sshPart("handle"), sshPart(""), sshPart("")];
  const length = Buffer.concat(secret).length;
  for (let i = 1; (length + i - 1) % 8; i++) secret.push(Buffer.from([i]));
  const count = Buffer.from([0, 0, 0, 1]);
  const all = Buffer.concat([Buffer.from("openssh-key-v1\0"), sshPart("none"), sshPart("none"), sshPart(""), count, sshPart(Buffer.concat(key)), sshPart(Buffer.concat(secret))]);
  return `-----BEGIN OPENSSH PRIVATE KEY-----\n${all.toString("base64").replace(/.{70}/g, "$&\n")}\n-----END OPENSSH PRIVATE KEY-----\n`;
}
