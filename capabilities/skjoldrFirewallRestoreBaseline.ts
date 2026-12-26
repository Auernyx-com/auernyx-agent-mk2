import * as fs from "fs";
import * as path from "path";
import type { RouterContext } from "../core/router";
import { asRefusal, beforeAnyChange, preflight } from "../core/governanceRefusal";
import { checkSkjoldrCalls, getSkjoldrFirewallStatus, runSkjoldrJsonCommand, skjoldrUnavailable, verifyBaselineSnapshot, withPrivateCopy } from "../core/skjoldrFirewall";

export async function skjoldrFirewallRestoreBaseline(ctx: RouterContext, input?: unknown): Promise<unknown> {
    const status = getSkjoldrFirewallStatus(ctx.repoRoot, { allowAutoDetect: false });
    if (!status.enabled) throw beforeAnyChange(new Error("Skjoldr Firewall add-on is disabled."));
    if (!status.available || !status.resolvedCommand) throw beforeAnyChange(skjoldrUnavailable(status));
    if (!status.json) throw beforeAnyChange(asRefusal(new Error("Refusing to restore baseline without JSON mode.")));

    const givenPath = String((input as any)?.baselineSnapshotPath ?? status.baselineSnapshotPath ?? "").trim();
    const baselineSnapshotHash = String((input as any)?.baselineSnapshotHash ?? status.baselineSnapshotHash ?? "").trim();

    if (!givenPath) throw beforeAnyChange(new Error("baselineSnapshotPath is required (config or input)"));
    if (!baselineSnapshotHash) throw beforeAnyChange(new Error("baselineSnapshotHash is required (config or input)"));

    // A relative path, typed or from the config, is read from the repo, not from where the process was started.
    const baselineSnapshotPath = path.resolve(ctx.repoRoot, givenPath);
    if (!fs.existsSync(baselineSnapshotPath)) {
        throw beforeAnyChange(asRefusal(new Error(`Baseline verification failed: Missing snapshot file: ${baselineSnapshotPath}`)));
    }

    const command = status.resolvedCommand;
    // What is checked is what is restored, also if the file changes in the meantime.
    return await withPrivateCopy(baselineSnapshotPath, async (copyPath) => {
        const verified = verifyBaselineSnapshot(copyPath, baselineSnapshotHash);
        if (!verified.ok) throw beforeAnyChange(asRefusal(new Error(`Baseline verification failed: ${verified.error}`)));

        const common = ["--json", "--timeout", String(status.timeoutMs)];
        const restoreArgs = ["restore", "--snapshot", copyPath, ...common];

        // Without a backup of the current rules there is no way back, so stop here.
        const pre = await preflight(async () => {
            checkSkjoldrCalls(command, [restoreArgs]);
            const exported = await runSkjoldrJsonCommand(command, ["export", ...common], status.timeoutMs);
            if (!exported.ok) throw new Error("Skjoldr export returned ok=false; nothing was restored");
            return exported;
        });
        const restored = await runSkjoldrJsonCommand(command, restoreArgs, status.timeoutMs);
        const postStatus = await runSkjoldrJsonCommand(command, ["status", ...common], status.timeoutMs);

        if (!restored.ok || !postStatus.ok) throw new Error("Skjoldr restore flow returned ok=false");

        return { ok: true, baselineSnapshotPath, baselineSnapshotHash, pre, restored, postStatus };
    });
}
