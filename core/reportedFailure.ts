function stepOutputs(result: unknown): any[] {
    const outputs = Array.isArray(result) ? result : (result as { outputs?: unknown } | undefined)?.outputs;
    return Array.isArray(outputs) ? outputs : [];
}

// A step can finish and still report failure in its own output. One rule for
// every client: ok:false or approved:false is a failure, never a pass.
// Takes the steps of a local run, or a daemon's result, which holds them in "outputs".
export function reportedFailure(result: unknown): string | undefined {
    for (const { stepId, output } of stepOutputs(result)) {
        if (output?.ok !== false && output?.approved !== false) continue;
        const locked = output.lock?.locked === true // a failed governance self-test
            ? output.message || `The repo is now locked: ${output.lock.reason || "no reason recorded"}` // an older daemon sends no message
            : undefined;
        const why = [locked, output.error, output.reasoning, output.notes, output.summary, output.warnings, output.whatWouldBeRequired,
            output.mk2?.warnings, output.kintsugi?.warnings] // the memory check's two ledgers
            .flat()
            .filter((v) => typeof v === "string" && v.trim());
        return `${stepId} ran but reported a failure: ${why.join("; ") || "see its output"}`;
    }
    return undefined;
}

// A self-test that passed on a locked repo: not a failure, but the lock is still on.
export function stillLockedMessage(result: unknown): string | undefined {
    return stepOutputs(result).find(({ output }) => output?.ok === true && output.unlockRequired === true)?.output.message;
}
