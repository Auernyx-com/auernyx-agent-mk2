import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { execFileSync } from "child_process";
import { SIGNATURE_NAMESPACE, SSH_KEYGEN } from "../../core/signedApproval";

export const UID = process.getuid?.() ?? 0;

// Throwaway keys in a temp folder, and a trusted key file naming the first one.
// Tests can't make a file owned by root, so they pass their own user as the trusted owner.
export function makeSigning() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mk2-signing-test-"));
  const makeKey = (name: string, passphrase = "") => {
    const file = path.join(dir, name);
    execFileSync(SSH_KEYGEN, ["-q", "-t", "ed25519", "-N", passphrase, "-C", "", "-f", file]);
    return file;
  };
  const trust = (key: string) => {
    const file = path.join(dir, "trusted", "approvers");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.chmodSync(path.dirname(file), 0o755);
    fs.writeFileSync(file, `approver namespaces="${SIGNATURE_NAMESPACE}" ${fs.readFileSync(`${key}.pub`, "utf8")}`);
    fs.chmodSync(file, 0o644);
    return file;
  };
  const key = makeKey("key");
  return { dir, key, makeKey, trust, approversFile: trust(key) };
}

export function sign(text: string, key: string, namespace = SIGNATURE_NAMESPACE): string {
  return execFileSync(SSH_KEYGEN, ["-q", "-Y", "sign", "-f", key, "-n", namespace], { input: text, encoding: "utf8" });
}
