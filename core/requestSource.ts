import type * as http from "http";
import * as net from "net";

// Stops web pages from commanding the daemon through the user's browser.
//
// - Host: on a daemon that only listens on this machine, must be an IP address or
//   localhost. One that listens on the network can be reached by any name, and
//   can't start without a secret the operator chose. A web page can point its own domain name at 127.0.0.1, and then
//   the browser treats the daemon as part of that site; the name gives it away.
// - Origin: browsers add it to requests a page sends. Only our own /ui page may.
//   The CLI and VS Code send none.
// - Content type: a page can send plain text or a form to any site without the
//   browser asking first. JSON it can't.
export function isLoopbackHost(host: string): boolean {
    return ["127.0.0.1", "::1", "localhost", "[::1]"].includes(host);
}

export function checkRequestSource(
    req: http.IncomingMessage,
    bindHost: string
): { status: number; error: "forbidden_host" | "forbidden_origin" | "json_required" } | null {
    const hostHeader = (req.headers.host ?? "").toLowerCase();
    const name = hostName(hostHeader);
    const known = name !== null && (net.isIP(name) !== 0 || name === "localhost" || name === bindHost.toLowerCase());
    if (name === null || (isLoopbackHost(bindHost) && !known)) {
        return { status: 403, error: "forbidden_host" };
    }

    const origin = req.headers.origin;
    if (origin !== undefined && !/^https?:\/\//i.test(origin)) return { status: 403, error: "forbidden_origin" };
    if (origin !== undefined && origin.toLowerCase().replace(/^https?:\/\//, "") !== hostHeader) {
        return { status: 403, error: "forbidden_origin" };
    }

    if (req.method === "POST") {
        const type = (req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
        if (type !== "application/json") return { status: 415, error: "json_required" };
    }
    return null;
}

// "127.0.0.1:43117" -> "127.0.0.1", "[::1]:43117" -> "::1".
function hostName(hostHeader: string): string | null {
    const m = /^(?:\[([0-9a-f:.]+)\]|([a-z0-9._-]+))(?::\d{1,5})?$/.exec(hostHeader);
    return m ? (m[1] ?? m[2]) : null;
}
