// The Kennr and Skadi capabilities call their Cloudflare Workers through here.
// Shorter than the 120 s a client waits for the daemon, so the client still gets
// the reason below.
const WORKER_TIMEOUT_MS = 110_000;

// Sends JSON and returns the JSON answer. The time limit covers the whole
// answer, not just its first bytes, so a stuck server can't hold a run forever.
export async function postToWorker(name: string, url: string, body: unknown, timeoutMs = WORKER_TIMEOUT_MS): Promise<unknown> {
    const signal = AbortSignal.timeout(timeoutMs);
    try {
        const res = await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
            signal,
        });
        if (!res.ok) {
            const detail = await res.text().catch(() => res.statusText);
            throw new Error(`${name} worker returned ${res.status}: ${detail}`);
        }
        return await res.json();
    } catch (e) {
        if (!(e instanceof Error) || e.name !== "TimeoutError") throw e;
        throw new Error(
            `${name} worker did not answer within ${timeoutMs / 1000} s. It may still have done the work: check there before running this again`
        );
    }
}
