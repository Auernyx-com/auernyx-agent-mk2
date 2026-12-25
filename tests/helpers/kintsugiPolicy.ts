import * as fs from "fs";
import * as path from "path";
import { getKintsugiPolicy, policyHash, type KintsugiPolicy } from "../../core/kintsugi/memory";

export function activePolicyPath(repoRoot: string): string {
  return path.join(repoRoot, ".auernyx", "kintsugi", "policy", "active.policy.json");
}

// Sets the policy the way Mk2 does: history first, then the active file.
export function seedPolicy(repoRoot: string, patch: Record<string, unknown>): void {
  const policy = { ...getKintsugiPolicy(repoRoot), ...patch } as KintsugiPolicy;
  const history = path.join(path.dirname(activePolicyPath(repoRoot)), "history");
  fs.mkdirSync(history, { recursive: true });
  // Named after every snapshot already there.
  const stamp = new Date(Date.now() + 1 + fs.readdirSync(history).length).toISOString().replace(/[:-]/g, "").replace(".", "_");
  fs.writeFileSync(path.join(history, `${stamp}_test.policy.json`), JSON.stringify({ policy, policy_hash: policyHash(policy) }));
  handEditPolicy(repoRoot, policy);
}

// Changes only the active file, as a hand edit does.
export function handEditPolicy(repoRoot: string, content: unknown): void {
  const p = activePolicyPath(repoRoot);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, typeof content === "string" ? content : JSON.stringify(content));
}
