import { readFile } from "node:fs/promises";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import { type LinkApp, createLinkApp } from "../api/app.js";
import { JsonlSessionStore } from "../storage/jsonl.js";
import { type ConfigFromEnvOverrides, type LinkEnv, configFromEnv } from "./env.js";

export interface NodeEnv extends LinkEnv {
  LINK_LISTEN?: string;
  LINK_ALLOW_NON_LOOPBACK?: string;
  LINK_SESSIONS_FILE?: string;
}

export interface CreateNodeServerOptions {
  /** Fallback origin used if the incoming request lacks a `Host` header. */
  baseUrl?: string;
  /** Override protocol used when constructing the Web `Request` URL. */
  protocol?: "http" | "https";
}

export interface StartNodeServerResult {
  server: Server;
  app: LinkApp;
  host: string;
  port: number;
  close(): Promise<void>;
}

const DEFAULT_LISTEN = "127.0.0.1:8765";

function isTruthy(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return (
    normalized === "localhost" ||
    normalized === "::1" ||
    normalized === "127.0.0.1" ||
    /^127(?:\.\d{1,3}){3}$/.test(normalized)
  );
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
    host = value.slice(1, closeIdx);
    portStr = value.slice(closeIdx + 2);
  } else {
    const colonIdx = value.lastIndexOf(":");
    if (colonIdx === -1) {
      throw new Error(`Invalid LINK_LISTEN address: "${value}"`);
    }
    host = value.slice(0, colonIdx).trim() || "127.0.0.1";
    portStr = value.slice(colonIdx + 1).trim();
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
  signal: AbortSignal,
): Request {
  const fallbackOrigin = options.baseUrl ?? "http://127.0.0.1";
  const encrypted = Boolean((req.socket as { encrypted?: boolean } | undefined)?.encrypted);
  const protocol = options.protocol ?? (encrypted ? "https" : "http");
  const hostHeader = req.headers.host;
  const origin = hostHeader ? `${protocol}://${hostHeader}` : fallbackOrigin;
  const url = new URL(req.url ?? "/", origin);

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
    res.statusMessage = response.statusText;
  }

  response.headers.forEach((value, key) => {
    if (key.toLowerCase() === "set-cookie") return;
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
      resolve();
    };
    res.once("drain", onDone);
    res.once("close", onDone);
  });
}

async function writeResponseBody(
  req: IncomingMessage,
  res: ServerResponse,
  response: Response,
): Promise<void> {
  if (!response.body || (req.method ?? "GET").toUpperCase() === "HEAD") {
    res.end();
    return;
  }

  const reader = response.body.getReader();
  try {
    while (true) {
      if (res.destroyed) {
        await reader.cancel();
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
  return createServer((req, res) => {
    void (async () => {
      const controller = new AbortController();
      const onClose = () => {
        if (!res.writableEnded) {
          controller.abort();
        }
      };
      res.on("close", onClose);

      try {
        let request: Request;
        try {
          request = toWebRequest(req, options, controller.signal);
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
        res.off("close", onClose);
      }
    })();
  });
}

/**
 * Configures and starts a Node.js HTTP server for `link`.
 * Defaults to listening on `127.0.0.1:8765` and refuses non-loopback binds
 * unless `LINK_ALLOW_NON_LOOPBACK=1` is explicitly set.
 */
export async function startNodeServer(
  env: NodeEnv = process.env,
  overrides: ConfigFromEnvOverrides = {},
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
          sessionStore: new JsonlSessionStore(() => readFile(sessionsFile, "utf8")),
        }
      : overrides;

  const app = createLinkApp(configFromEnv(env, resolvedOverrides));
  const server = createNodeServer(app, {
    protocol: "http",
    baseUrl: `http://${formatHost(host)}:${port}`,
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

  const close = () =>
    new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });

  return { server, app, host, port: actualPort, close };
}

const isMainModule =
  typeof process !== "undefined" &&
  Array.isArray(process.argv) &&
  typeof process.argv[1] === "string" &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMainModule) {
  startNodeServer()
    .then((handle) => {
      process.stdout.write(`link listening on http://${formatHost(handle.host)}:${handle.port}\n`);
      const shutdown = () => {
        void handle.close().then(
          () => process.exit(0),
          () => process.exit(1),
        );
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    })
    .catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      process.stderr.write(`link failed to start: ${message}\n`);
      process.exit(1);
    });
}
