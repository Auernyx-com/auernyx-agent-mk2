import type { RouterContext } from "../core/router";
import { asRefusal, beforeAnyChange, preflight } from "../core/governanceRefusal";
import * as fs from "fs";
import * as path from "path";
import { getSkjoldrFirewallStatus, runSkjoldrJsonCommand } from "../core/skjoldrFirewall";

export interface SkjoldrApplyRulesetFileInput {
    rulesetPath: string;
}

export async function skjoldrFirewallApplyRulesetFile(ctx: RouterContext, input?: unknown): Promise<unknown> {
    const status = getSkjoldrFirewallStatus(ctx.repoRoot, { allowAutoDetect: false });
    if (!status.enabled) throw beforeAnyChange(new Error("Skjoldr Firewall add-on is disabled."));
    if (!status.available || !status.resolvedCommand) throw beforeAnyChange(new Error("Skjoldr command not configured/resolved."));
    if (!status.json) throw beforeAnyChange(asRefusal(new Error("Refusing to apply firewall changes without JSON mode.")));

    const givenPath = String((input as any)?.rulesetPath ?? "").trim();
    if (!givenPath) throw beforeAnyChange(new Error("Input.rulesetPath is required"));
    // A relative path is read from the repo, not from where the process was started.
    const rulesetPath = path.resolve(ctx.repoRoot, givenPath);
    if (!fs.existsSync(rulesetPath)) throw beforeAnyChange(new Error(`Ruleset file not found: ${rulesetPath}`));

    const common = ["--json", "--timeout", String(status.timeoutMs)];

    const command = status.resolvedCommand;
    const { preExport, dryRun } = await preflight(async () => {
        const preExport = await runSkjoldrJsonCommand(command, ["export", ...common], status.timeoutMs);
        const dryRun = await runSkjoldrJsonCommand(command, ["apply", "--file", rulesetPath, "--dry-run", ...common], status.timeoutMs);
        if (!preExport.ok) throw new Error("Skjoldr export returned ok=false");
        if (!dryRun.ok) throw new Error("Skjoldr dry-run returned ok=false");
        return { preExport, dryRun };
    });

    const applied = await runSkjoldrJsonCommand(status.resolvedCommand, ["apply", "--file", rulesetPath, ...common], status.timeoutMs);
    const postStatus = await runSkjoldrJsonCommand(status.resolvedCommand, ["status", ...common], status.timeoutMs);

    if (!applied.ok || !postStatus.ok) throw new Error("Skjoldr apply returned ok=false");

    return { ok: true, rulesetPath, preExport, dryRun, applied, postStatus };
}
