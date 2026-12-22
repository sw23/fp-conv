// Copyright (c) 2026 Spencer Williams
// Licensed under the MIT License.

import { createServer as createHttpServer } from "node:http";

import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler } from "@modelcontextprotocol/server";

import { createServer } from "./server.js";
import { log } from "./log.js";

const MCP_PATH = "/mcp";

// The largest request body read into memory. A tool call is a few hundred
// bytes; the longest legitimate argument, a decimal string at the library's
// 100,000-digit cap, still fits ten times over.
export const MAX_BODY_BYTES = 1024 * 1024;

// Host names that always reach a loopback bind.
const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

// Bind addresses that accept connections on every interface. The names such a
// server is reached by are not knowable here, so the Host check is skipped.
const WILDCARD_HOSTS = new Set(["0.0.0.0", "::", "[::]", ""]);

function writeJsonError(res, statusCode, message) {
    res.writeHead(statusCode, { "Content-Type": "application/json" });
    res.end(
        JSON.stringify({
            jsonrpc: "2.0",
            error: { code: -32000, message },
            id: null,
        })
    );
}

/**
 * The lower-cased host name in a Host header value or an origin, with an IPv6
 * literal kept in brackets, or null when it does not parse.
 * @param {string | undefined} value - "host[:port]", or "scheme://host[:port]".
 */
function hostnameOf(value) {
    if (!value) return null;
    try {
        return new URL(value.includes("://") ? value : `http://${value}`).hostname || null;
    } catch {
        return null;
    }
}

/**
 * The host names a request to this bind address may carry, or null for a
 * wildcard bind, where any name may be legitimate.
 * @param {string} host
 */
function allowedHostnames(host) {
    if (WILDCARD_HOSTS.has(host)) return null;
    const allowed = new Set(LOOPBACK_HOSTNAMES);
    const bound = hostnameOf(host.includes(":") && !host.startsWith("[") ? `[${host}]` : host);
    if (bound) allowed.add(bound);
    return allowed;
}

/**
 * Why a request must be refused before it reaches the MCP handler, as
 * [status, message], or null when it may proceed.
 *
 * This is the DNS-rebinding defense the MCP transport spec asks for: a page on
 * evil.example that rebinds its name to 127.0.0.1 sends `Host: evil.example`,
 * and a cross-site request carries the page's Origin. Origins are compared by
 * host name only, so a browser client served from another local port (the MCP
 * Inspector) still works.
 * @param {import('node:http').IncomingMessage} req
 * @param {Set<string> | null} allowed
 * @returns {[number, string] | null}
 */
function rejectReason(req, allowed) {
    const requestHost = hostnameOf(req.headers.host);
    if (requestHost === null) {
        return [400, "Bad Request: missing or invalid Host header."];
    }
    if (allowed !== null && !allowed.has(requestHost)) {
        return [403, `Forbidden: Host "${requestHost}" is not allowed.`];
    }
    const origin = req.headers.origin;
    if (origin !== undefined) {
        const originHost = hostnameOf(origin);
        const ok = originHost !== null && (allowed !== null
            ? allowed.has(originHost)
            : LOOPBACK_HOSTNAMES.has(originHost) || originHost === requestHost);
        if (!ok) return [403, "Forbidden: Origin is not allowed."];
    }
    return null;
}

/**
 * Start a localhost-only Streamable HTTP MCP server.
 *
 * Serving is stateless: every request gets its own server instance, whichever
 * protocol revision it speaks. A client of a revision before 2026-07-28 still
 * gets an `initialize` response, but no session id, and its session requests
 * (GET and DELETE) are answered 405, which those revisions allow.
 *
 * This is intended purely as a local alternative to stdio; do not bind it to a
 * non-loopback interface without adding authentication.
 *
 * Rejects (rather than emitting an unhandled 'error') when the address cannot
 * be bound, e.g. EADDRINUSE.
 *
 * @param {{host?: string, port?: number}} [options]
 * @returns {Promise<import('node:http').Server>}
 */
export function startHttpServer({ host = "127.0.0.1", port = 3001 } = {}) {
    const allowed = allowedHostnames(host);
    const onerror = (err) => log(`HTTP request error: ${err.message}`);
    const mcpHandler = createMcpHandler(createServer, { onerror });
    const handleMcp = toNodeHandler(mcpHandler, { onerror, maxRequestBodySize: MAX_BODY_BYTES });

    const httpServer = createHttpServer(async (req, res) => {
        try {
            const rejection = rejectReason(req, allowed);
            if (rejection) {
                writeJsonError(res, rejection[0], rejection[1]);
                return;
            }

            // The path only: the Host header has been checked, but it is not
            // needed to read the path and must not be able to throw here.
            const url = new URL(req.url ?? "/", "http://localhost");
            if (url.pathname !== MCP_PATH) {
                writeJsonError(res, 404, `Not found. Use ${MCP_PATH}.`);
                return;
            }

            // Stateless serving is POST only. Checked here because the adapter
            // answers 500 to TRACE, which a web Request cannot represent.
            if (req.method !== "POST") {
                res.setHeader("Allow", "POST");
                writeJsonError(res, 405, "Method not allowed.");
                return;
            }

            await handleMcp(req, res);
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            log(`HTTP request error: ${message}`);
            if (!res.headersSent) {
                writeJsonError(res, 500, "Internal server error.");
            }
        }
    });

    httpServer.on("close", () => {
        mcpHandler.close().catch(() => {});
    });

    return new Promise((resolve, reject) => {
        httpServer.once("error", reject);
        httpServer.listen(port, host, () => {
            httpServer.off("error", reject);
            // A later server error is logged, not left to crash the process.
            httpServer.on("error", (err) => log(`HTTP server error: ${err.message}`));
            const addr = httpServer.address();
            const boundPort = addr && typeof addr === "object" ? addr.port : port;
            log(`fp-conv-mcp Streamable HTTP server listening on http://${host}:${boundPort}${MCP_PATH}`);
            resolve(httpServer);
        });
    });
}
