import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import { Readable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { type LinkApp, createLinkApp } from "../api/app.js";
import { LinkError } from "../errors.js";
import { JsonlSessionStore } from "../storage/jsonl.js";
import { type ConfigFromEnvOverrides, type LinkEnv, configFromEnv } from "./env.js";

export interface NodeEnv extends LinkEnv {
  LINK_LISTEN?: string;
  LINK_ALLOW_NON_LOOPBACK?: string;
  LINK_SESSIONS_FILE?: string;
}

export interface OriginRef {
  current: string;
}

export interface CreateNodeServerOptions {
  /** Fallback origin used if the incoming request lacks a `Host` header. */
  baseUrl?: string;
  /** Mutable fallback origin ref updated once ephemeral `:0` ports resolve. */
  originRef?: OriginRef;
  /** Override protocol used when constructing the Web `Request` URL. */
  protocol?: "http" | "https";
  /** Request timeout applied to `http.Server.requestTimeout` (default: `30_000` ms). */
  requestTimeoutMs?: number;
  /** Headers timeout applied to `http.Server.headersTimeout` (default: `15_000` ms). */
  headersTimeoutMs?: number;
  /** Keep-alive timeout applied to `http.Server.keepAliveTimeout` (default: `5_000` ms). */
  keepAliveTimeoutMs?: number;
  /** Graceful shutdown deadline before forcefully closing active connections (default: `10_000` ms). */
  shutdownTimeoutMs?: number;
}

export interface StartNodeServerResult {
  server: Server;
  app: LinkApp;
  host: string;
  port: number;
  close(): Promise<void>;
}

const DEFAULT_LISTEN = "127.0.0.1:8765";
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_HEADERS_TIMEOUT_MS = 15_000;
const DEFAULT_KEEP_ALIVE_TIMEOUT_MS = 5_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;
const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "upgrade",
]);

function isTruthy(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

function isValidIpv4Loopback(ip: string): boolean {
  const parts = ip.split(".");
  if (parts.length !== 4 || parts[0] !== "127") return false;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return false;
    const octet = Number.parseInt(part, 10);
    if (octet < 0 || octet > 255) return false;
  }
  return true;
}

function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (normalized === "localhost") return true;
  if (isValidIpv4Loopback(normalized)) return true;
  if (normalized === "::1" || /^(?:0{1,4}:){7}0{0,3}1$/.test(normalized)) {
    return true;
  }

  const mappedPrefix = /^(?:::ffff:|(?:0{1,4}:){5}ffff:)(.+)$/.exec(normalized);
  if (mappedPrefix?.[1]) {
    const rest = mappedPrefix[1];
    if (rest.includes(".")) {
      return isValidIpv4Loopback(rest);
    }
    const hexGroups = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(rest);
    if (hexGroups?.[1] && hexGroups[2]) {
      const hi = Number.parseInt(hexGroups[1], 16);
      return (hi >> 8) === 0x7f;
    }
  }

  return false;
}

function formatHost(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

/** Parses `host:port`, `[ipv6]:port`, or `:port` into `{ host, port }`. */
export function parseListenAddress(raw?: string): { host: string; port: number } {
  const value = (raw ?? "").trim() || DEFAULT_LISTEN;
  let host: string;
  let portStr: string;

  if (value.startsWith("[")) {
    const closeIdx = value.indexOf("]");
    if (closeIdx === -1 || value[closeIdx + 1] !== ":") {
      throw new Error(`Invalid LINK_LISTEN address: "${value}"`);
    }
    host = value.slice(1, closeIdx).trim();
    if (!host || /[\s[\]]/.test(host)) {
      throw new Error(`Invalid LINK_LISTEN address: "${value}"`);
    }
    portStr = value.slice(closeIdx + 2).trim();
  } else {
    const firstColon = value.indexOf(":");
    const lastColon = value.lastIndexOf(":");
    if (firstColon === -1) {
      throw new Error(`Invalid LINK_LISTEN address: "${value}"`);
    }
    if (firstColon !== lastColon) {
      throw new Error(
        `Invalid LINK_LISTEN address "${value}": IPv6 addresses must be bracketed (e.g. "[::1]:8765")`,
      );
    }
    host = value.slice(0, lastColon).trim() || "127.0.0.1";
    portStr = value.slice(lastColon + 1).trim();
  }

  if (!/^\d+$/.test(portStr)) {
    throw new Error(`Invalid LINK_LISTEN port: "${portStr}"`);
  }
  const port = Number.parseInt(portStr, 10);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`LINK_LISTEN port out of range: ${portStr}`);
  }

  return { host, port };
}

function isValidPortStr(portStr: string): boolean {
  if (!/^\d{1,5}$/.test(portStr)) return false;
  const port = Number.parseInt(portStr, 10);
  return port >= 1 && port <= 65535;
}

function parseSafeHostHeader(rawHost: string | undefined): string | null {
  if (!rawHost) return null;
  const host = rawHost.trim();
  if (!host) return null;
  if (/[\s\x00-\x1f\x7f@/\\?#]/.test(host)) return null;

  if (host.startsWith("[")) {
    const closeIdx = host.indexOf("]");
    if (closeIdx <= 1) return null;
    const ipv6 = host.slice(1, closeIdx);
    if (!/^[0-9a-fA-F:.]+$/.test(ipv6)) return null;
    const rest = host.slice(closeIdx + 1);
    if (rest === "") return host;
    if (!rest.startsWith(":")) return null;
    return isValidPortStr(rest.slice(1)) ? host : null;
  }

  const colonIdx = host.indexOf(":");
  if (colonIdx !== -1) {
    if (host.indexOf(":", colonIdx + 1) !== -1) return null;
    const hostname = host.slice(0, colonIdx);
    const portStr = host.slice(colonIdx + 1);
    if (!hostname || !isValidPortStr(portStr)) return null;
    return /^[A-Za-z0-9.-]+$/.test(hostname) ? host : null;
  }

  return /^[A-Za-z0-9.-]+$/.test(host) ? host : null;
}

function toWebHeaders(raw: IncomingMessage["headers"]): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const entry of value) {
        headers.append(key, entry);
      }
    } else {
      headers.set(key, value);
    }
  }
  return headers;
}

function toWebRequest(
  req: IncomingMessage,
  options: CreateNodeServerOptions,
  originRef: OriginRef,
  signal: AbortSignal,
): Request {
  const fallbackOrigin = originRef.current;
  const encrypted = Boolean((req.socket as { encrypted?: boolean } | undefined)?.encrypted);
  const protocol = options.protocol ?? (encrypted ? "https" : "http");
  const safeHost = parseSafeHostHeader(req.headers.host);
  const origin = safeHost ? `${protocol}://${safeHost}` : fallbackOrigin;

  let target = req.url ?? "/";
  if (/^https?:\/\//i.test(target)) {
    const parsed = new URL(target);
    target = `${parsed.pathname}${parsed.search}`;
  } else if (target.startsWith("//") || target.startsWith("\\\\")) {
    throw new Error("protocol-relative request URL is not allowed");
  }

  const base = new URL(origin);
  const url = new URL(target, base);
  if (url.origin !== base.origin) {
    throw new Error("request URL origin mismatch");
  }

  const method = (req.method ?? "GET").toUpperCase();
  const hasBody = method !== "GET" && method !== "HEAD";
  const init: RequestInit & { duplex?: "half" } = {
    method,
    headers: toWebHeaders(req.headers),
    signal,
  };
  if (hasBody) {
    init.body = Readable.toWeb(req) as ReadableStream<Uint8Array>;
    init.duplex = "half";
  }

  return new Request(url, init);
}

function writeResponseHeaders(res: ServerResponse, response: Response): void {
  res.statusCode = response.status;
  if (response.statusText) {
    const safeStatusText = response.statusText.replace(/[\r\n]+/g, "");
    if (safeStatusText) {
      res.statusMessage = safeStatusText;
    }
  }

  response.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (lower === "set-cookie" || HOP_BY_HOP_HEADERS.has(lower)) return;
    res.setHeader(key, value);
  });

  if (typeof response.headers.getSetCookie === "function") {
    const cookies = response.headers.getSetCookie();
    if (cookies.length > 0) {
      res.setHeader("set-cookie", cookies);
    }
  } else {
    const cookie = response.headers.get("set-cookie");
    if (cookie) {
      res.setHeader("set-cookie", cookie);
    }
  }
}

function waitForDrain(res: ServerResponse): Promise<void> {
  return new Promise((resolve) => {
    const onDone = () => {
      res.off("drain", onDone);
      res.off("close", onDone);
      res.off("error", onDone);
      resolve();
    };
    res.once("drain", onDone);
    res.once("close", onDone);
    res.once("error", onDone);
  });
}

async function writeResponseBody(
  req: IncomingMessage,
  res: ServerResponse,
  response: Response,
): Promise<void> {
  if (!response.body || (req.method ?? "GET").toUpperCase() === "HEAD") {
    await response.body?.cancel().catch(() => {});
    res.end();
    return;
  }

  const reader = response.body.getReader();
  try {
    while (true) {
      if (res.destroyed) {
        await reader.cancel().catch(() => {});
        return;
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (!res.write(value)) {
        await waitForDrain(res);
      }
    }
    res.end();
  } finally {
    reader.releaseLock();
  }
}

/**
 * Wraps a `LinkApp` in a Node.js `http.Server`, converting between
 * `IncomingMessage`/`ServerResponse` and Web `Request`/`Response`.
 */
export function createNodeServer(app: LinkApp, options: CreateNodeServerOptions = {}): Server {
  const originRef: OriginRef = options.originRef ?? {
    current: options.baseUrl ?? "http://127.0.0.1",
  };

  const server = createServer((req, res) => {
    void (async () => {
      const controller = new AbortController();
      const onReqError = () => {
        controller.abort();
      };
      const onResError = () => {
        controller.abort();
      };
      const onClose = () => {
        if (!res.writableEnded) {
          controller.abort();
        }
      };
      req.on("error", onReqError);
      res.on("error", onResError);
      res.on("close", onClose);

      let request: Request | undefined;
      try {
        try {
          request = toWebRequest(req, options, originRef, controller.signal);
        } catch {
          res.statusCode = 400;
          res.setHeader("content-type", "application/problem+json; charset=utf-8");
          res.end(
            JSON.stringify({
              type: "about:blank",
              title: "Bad Request",
              status: 400,
              code: "invalid_request",
              detail: "malformed request URL or Host header",
              retryable: false,
            }),
          );
          return;
        }

        const response = await app.fetch(request);
        if (res.destroyed) return;
        writeResponseHeaders(res, response);
        await writeResponseBody(req, res, response);
      } catch {
        if (!res.headersSent && !res.destroyed) {
          res.statusCode = 500;
          res.setHeader("content-type", "application/problem+json; charset=utf-8");
          res.end(
            JSON.stringify({
              type: "about:blank",
              title: "Internal Server Error",
              status: 500,
              code: "internal_error",
              detail: "internal server error",
              retryable: false,
            }),
          );
        } else if (!res.destroyed) {
          res.destroy();
        }
      } finally {
        if (request?.body && !request.body.locked) {
          await request.body.cancel().catch(() => {});
        }
        if (!req.complete && !req.destroyed) {
          req.resume();
        }
        req.off("error", onReqError);
        res.off("error", onResError);
        res.off("close", onClose);
      }
    })();
  });

  server.requestTimeout = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  server.headersTimeout = options.headersTimeoutMs ?? DEFAULT_HEADERS_TIMEOUT_MS;
  server.keepAliveTimeout = options.keepAliveTimeoutMs ?? DEFAULT_KEEP_ALIVE_TIMEOUT_MS;

  if (!options.originRef && !options.baseUrl) {
    server.once("listening", () => {
      const addr = server.address();
      if (addr && typeof addr === "object") {
        const host = addr.address === "::" || addr.address === "0.0.0.0"
          ? "127.0.0.1"
          : formatHost(addr.address);
        originRef.current = `${options.protocol ?? "http"}://${host}:${addr.port}`;
      }
    });
  }

  return server;
}

/**
 * Configures and starts a Node.js HTTP server for `link`.
 * Defaults to listening on `127.0.0.1:8765` and refuses non-loopback binds
 * unless `LINK_ALLOW_NON_LOOPBACK=1` is explicitly set.
 */
export async function startNodeServer(
  env: NodeEnv = process.env,
  overrides: ConfigFromEnvOverrides = {},
  options: CreateNodeServerOptions = {},
): Promise<StartNodeServerResult> {
  const { host, port } = parseListenAddress(env.LINK_LISTEN);
  if (!isLoopbackHost(host) && !isTruthy(env.LINK_ALLOW_NON_LOOPBACK)) {
    throw new Error(
      `Refusing to bind to non-loopback address "${host}" without LINK_ALLOW_NON_LOOPBACK=1`,
    );
  }

  const sessionsFile = env.LINK_SESSIONS_FILE?.trim();
  const resolvedOverrides: ConfigFromEnvOverrides =
    !overrides.sessionStore && !overrides.d1 && sessionsFile
      ? {
          ...overrides,
          sessionStore: new JsonlSessionStore(async () => {
            try {
              return await readFile(sessionsFile, "utf8");
            } catch (err) {
              throw new LinkError("session_store_error", "failed to read sessions file", {
                cause: err,
              });
            }
          }),
        }
      : overrides;

  const config = configFromEnv(env, resolvedOverrides);
  const app = createLinkApp(config);
  const protocol = options.protocol ?? "http";
  const originRef: OriginRef = {
    current: options.baseUrl ?? `${protocol}://${formatHost(host)}:${port}`,
  };
  const server = createNodeServer(app, {
    ...options,
    protocol,
    baseUrl: originRef.current,
    originRef,
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });

  const address = server.address();
  const actualPort = address && typeof address === "object" ? address.port : port;
  if (!options.baseUrl) {
    originRef.current = `${protocol}://${formatHost(host)}:${actualPort}`;
  }

  const shutdownTimeoutMs = options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
  let closePromise: Promise<void> | undefined;

  const close = () => {
    if (closePromise) return closePromise;
    closePromise = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        server.closeAllConnections();
      }, shutdownTimeoutMs);
      timer.unref();

      server.close((err) => {
        clearTimeout(timer);
        const closable = config.sessionStore as { close?: () => Promise<void> | void } | undefined;
        Promise.resolve()
          .then(() => closable?.close?.())
          .then(
            () => (err ? reject(err) : resolve()),
            (closeErr) => reject(err ?? closeErr),
          );
      });

      server.closeIdleConnections();
    });
    return closePromise;
  };

  return { server, app, host, port: actualPort, close };
}

function checkIsMainModule(): boolean {
  if (typeof process === "undefined" || !Array.isArray(process.argv)) return false;
  const entry = process.argv[1];
  if (typeof entry !== "string" || entry.length === 0) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    try {
      return import.meta.url === pathToFileURL(entry).href;
    } catch {
      return false;
    }
  }
}

if (checkIsMainModule()) {
  startNodeServer()
    .then((handle) => {
      process.stdout.write(`link listening on http://${formatHost(handle.host)}:${handle.port}\n`);
      let shuttingDown = false;
      const handleSignal = (signal: NodeJS.Signals) => {
        if (shuttingDown) {
          process.exit(signal === "SIGINT" ? 130 : 143);
        }
        shuttingDown = true;
        void handle.close().then(
          () => process.exit(0),
          () => process.exit(1),
        );
      };
      process.on("SIGINT", handleSignal);
      process.on("SIGTERM", handleSignal);
    })
    .catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      process.stderr.write(`link failed to start: ${message}\n`);
      process.exit(1);
    });
}
