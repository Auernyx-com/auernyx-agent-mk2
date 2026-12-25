import * as net from "net";
import type { RouterContext } from "../core/router";

const DEFAULT_SOCKET_PATH = "/run/feneris/feneris.sock";
const TIMEOUT_MS  = 5000;

// Overridable the same way core/daemonClient.ts and core/server.ts already
// override AUERNYX_HOST/AUERNYX_PORT/AUERNYX_SECRET — env var wins, falls
// back to the real host path. Reading it lazily (inside queryFenerisSocket,
// not as a module-level const) is what actually makes this capability
// testable at all: there was previously no way for a test to reach this
// capability without either running as root against the real system socket
// path or connecting to a live Feneris daemon. A real Unix domain socket
// server started under a test's own tmp dir, pointed at via this env var, now
// exercises the genuine IPC exchange end to end.
function socketPath(): string {
    return process.env.AUERNYX_FENERIS_SOCKET_PATH || DEFAULT_SOCKET_PATH;
}

interface FenerisState {
  system_state: string;
  last: Record<string, unknown> | null;
}

interface FenerisStatusResult {
  ok: boolean; // false: FAILED_CLOSED, or the real state is not known
  system_state: string;
  last_event:   string | null;
  last_ts:      string | null;
  summary:      string;
  hil_gate: { status: "BYPASSED_POC"; note: string };
}

function queryFenerisSocket(): Promise<FenerisState> {
  return new Promise((resolve, reject) => {
    const sock  = net.createConnection(socketPath());
    let buf     = "";
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error("Feneris socket timeout"));
    }, TIMEOUT_MS);

    sock.on("connect", () => {
      sock.write(JSON.stringify({ cmd: "state" }) + "\n");
    });

    sock.on("data", (chunk) => {
      buf += chunk.toString();
      const line = buf.split("\n")[0].trim();
      if (line) {
        clearTimeout(timer);
        sock.destroy();
        let parsed: unknown;
        try { parsed = JSON.parse(line); } catch { /* handled below */ }
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) resolve(parsed as FenerisState);
        else reject(new Error("Feneris: malformed response"));
      }
    });

    sock.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

export async function fenerisSecurityStatus(ctx: RouterContext): Promise<FenerisStatusResult> {
  const { sessionId, ledger } = ctx;

  await ledger?.append(sessionId, "feneris.security.status.start", {
    hil_gate: { status: "BYPASSED_POC", note: "LIVE_SYSTEM_WOULD_PAUSE_HERE: human approval required before reading security state" },
  });

  let state: FenerisState;
  try {
    state = await queryFenerisSocket();
  } catch (err: unknown) {
    const msg          = err instanceof Error ? err.message : String(err);
    const isPermission = msg.includes("EACCES") || msg.includes("EPERM");

    await ledger?.append(sessionId, "feneris.security.status.error", {
      error: msg, permission_denied: isPermission,
    });

    const summary = isPermission
      ? "Socket permission denied — echostation user not in feneris group. Run: sudo groupadd feneris && sudo usermod -aG feneris echostation && sudo systemctl restart feneris-watchdog"
      : `Socket unreachable: ${msg}`;

    // Not a Feneris state: nobody knows what the state is.
    return {
      ok: false,
      system_state: "UNKNOWN",
      last_event:   null,
      last_ts:      null,
      summary,
      hil_gate: { status: "BYPASSED_POC", note: "LIVE_SYSTEM_WOULD_PAUSE_HERE: human approval required before reading security state" },
    };
  }

  const systemState = typeof state.system_state === "string" && state.system_state ? state.system_state : "UNKNOWN";
  const last        = state.last ?? null;
  const lastEvent   = last ? String(last.event_type ?? last.event ?? "unknown") : null;
  const lastTs      = last?.ts ? String(last.ts).substring(0, 19).replace("T", " ") : null;

  await ledger?.append(sessionId, "feneris.security.status.complete", {
    system_state: systemState,
    last_event:   lastEvent,
    last_ts:      lastTs,
  });

  let summary = `Feneris Security — ${systemState}`;
  if (systemState === "FAILED_CLOSED") {
    summary += ". Honeypot or circuit breaker tripped — review Feneris ledger.";
  } else if (systemState === "CONTROLLED") {
    summary += ". Anomaly detected and contained — monitoring active.";
  } else if (systemState === "WITHIN_TOLERANCE") {
    summary += ". Network security nominal.";
  } else {
    summary += ". Mk2 doesn't know this state, so it can't say the network is fine — check Feneris directly.";
  }
  if (lastEvent) summary += ` Last event: ${lastEvent}${lastTs ? " at " + lastTs : ""}.`;

  return {
    ok: systemState === "WITHIN_TOLERANCE" || systemState === "CONTROLLED",
    system_state: systemState,
    last_event:   lastEvent,
    last_ts:      lastTs,
    summary,
    hil_gate: { status: "BYPASSED_POC", note: "LIVE_SYSTEM_WOULD_PAUSE_HERE: human approval required before reading security state" },
  };
}
