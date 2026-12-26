import type { RouterContext } from "../core/router";
import { asRefusal, beforeAnyChange, preflight } from "../core/governanceRefusal";
import * as fs from "fs";
import * as path from "path";
import { checkSkjoldrCalls, getSkjoldrFirewallStatus, runSkjoldrJsonCommand, skjoldrUnavailable, withPrivateCopy } from "../core/skjoldrFirewall";

export interface SkjoldrApplyRulesetFileInput {
    rulesetPath: string;
}

export async function skjoldrFirewallApplyRulesetFile(ctx: RouterContext, input?: unknown): Promise<unknown> {
    const status = getSkjoldrFirewallStatus(ctx.repoRoot, { allowAutoDetect: false });
    if (!status.enabled) throw beforeAnyChange(new Error("Skjoldr Firewall add-on is disabled."));
    if (!status.available || !status.resolvedCommand) throw beforeAnyChange(skjoldrUnavailable(status));
    if (!status.json) throw beforeAnyChange(asRefusal(new Error("Refusing to apply firewall changes without JSON mode.")));

    const givenPath = String((input as any)?.rulesetPath ?? "").trim();
    if (!givenPath) throw beforeAnyChange(new Error("Input.rulesetPath is required"));
    // A relative path is read from the repo, not from where the process was started.
    const rulesetPath = path.resolve(ctx.repoRoot, givenPath);
    if (!fs.existsSync(rulesetPath)) throw beforeAnyChange(new Error(`Ruleset file not found: ${rulesetPath}`));

    const command = status.resolvedCommand;
    // The dry run and the apply read the same content, also if the file changes in between.
    return await withPrivateCopy(rulesetPath, async (copyPath, rulesetHash) => {
        const common = ["--json", "--timeout", String(status.timeoutMs)];
        const dryRunArgs = ["apply", "--file", copyPath, "--dry-run", ...common];
        const applyArgs = ["apply", "--file", copyPath, ...common];

        const { preExport, dryRun } = await preflight(async () => {
            checkSkjoldrCalls(command, [dryRunArgs, applyArgs]);
            const preExport = await runSkjoldrJsonCommand(command, ["export", ...common], status.timeoutMs);
            const dryRun = await runSkjoldrJsonCommand(command, dryRunArgs, status.timeoutMs);
            if (!preExport.ok) throw new Error("Skjoldr export returned ok=false");
            if (!dryRun.ok) throw new Error("Skjoldr dry-run returned ok=false");
            return { preExport, dryRun };
        });

        const applied = await runSkjoldrJsonCommand(command, applyArgs, status.timeoutMs);
        const postStatus = await runSkjoldrJsonCommand(command, ["status", ...common], status.timeoutMs);

        if (!applied.ok || !postStatus.ok) throw new Error("Skjoldr apply returned ok=false");

        return { ok: true, rulesetPath, rulesetHash, preExport, dryRun, applied, postStatus };
    });
}
