import type * as http from "http";
import * as net from "net";

// Stops web pages from commanding the daemon through the user's browser.
//
// - Host: must be an IP address, localhost, or the name the daemon was told to
//   listen on. A web page can point its own domain name at 127.0.0.1, and then
//   the browser treats the daemon as part of that site; the name gives it away.
// - Origin: browsers add it to requests a page sends. Only our own /ui page may.
//   The CLI and VS Code send none.
// - Content type: a page can send plain text or a form to any site without the
//   browser asking first. JSON it can't.
export function checkRequestSource(
    req: http.IncomingMessage,
    bindHost: string
): { status: number; error: "forbidden_host" | "forbidden_origin" | "json_required" } | null {
    const hostHeader = (req.headers.host ?? "").toLowerCase();
    const name = hostName(hostHeader);
    const bare = (v: string) => v.toLowerCase().replace(/^\[|\]$/g, "");
    if (name === null || !(net.isIP(name) || name === "localhost" || name === bare(bindHost))) {
        return { status: 403, error: "forbidden_host" };
    }

    const origin = req.headers.origin;
    if (origin !== undefined && origin.toLowerCase() !== `http://${hostHeader}`) {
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
