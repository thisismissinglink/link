import { sha256Hex } from "../crypto.js";
import { LinkError, type ProblemDetails } from "../errors.js";

export interface EnvelopeMeta {
  cache?: string;
  fetched_at: string;
  duration_ms?: number;
}

export interface Envelope<T> {
  data: T;
  meta: EnvelopeMeta;
}

export interface JsonEnvelopeOptions {
  status?: number;
  cache?: string;
  fetchedAt?: string | number;
  durationMs?: number;
  etag?: string;
  headers?: HeadersInit;
}

export interface ReadJsonBodyOptions {
  maxBytes?: number;
  requireJsonContentType?: boolean;
}

const SESSION_COOKIE_NAME = "link_session";
const FALLBACK_COOKIE_NAME = "wayfarer_session";
const DEFAULT_MAX_BODY_BYTES = 1 << 20;
const INTEGER_QUERY_PARAMS = new Set(["limit", "page", "count", "start", "offset"]);
const INTEGER_RE = /^-?\d+$/;
const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function formatTimestamp(value?: string | number): string {
  if (typeof value === "string") return value;
  if (typeof value === "number") return new Date(value).toISOString();
  return new Date().toISOString();
}

export function jsonEnvelope<T>(data: T, options: JsonEnvelopeOptions = {}): Response {
  const meta: EnvelopeMeta = {
    fetched_at: formatTimestamp(options.fetchedAt),
  };
  if (options.cache !== undefined) meta.cache = options.cache;
  if (options.durationMs !== undefined) meta.duration_ms = Math.max(0, Math.round(options.durationMs));

  const body: Envelope<T> = { data, meta };
  const headers = new Headers(options.headers);
  headers.set("Content-Type", "application/json; charset=utf-8");
  if (options.etag) headers.set("ETag", options.etag);
  if (options.cache) headers.set("X-Cache", options.cache);

  return new Response(JSON.stringify(body), {
    status: options.status ?? 200,
    headers,
  });
}

export function jsonRaw(payload: unknown, status = 200, extraHeaders?: HeadersInit): Response {
  const headers = new Headers(extraHeaders);
  headers.set("Content-Type", "application/json; charset=utf-8");
  const body = typeof payload === "string" ? payload : JSON.stringify(payload);
  return new Response(body, { status, headers });
}

export function problemResponse(
  error: LinkError | ProblemDetails,
  extraHeaders?: HeadersInit,
): Response {
  const problem = error instanceof LinkError ? error.toProblem() : error;
  const headers = new Headers(extraHeaders);
  headers.set("Content-Type", "application/problem+json; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  if (problem.status === 401 && !headers.has("WWW-Authenticate")) {
    headers.set("WWW-Authenticate", "Bearer");
  }
  if (problem.retry_after && problem.retry_after > 0) {
    headers.set("Retry-After", String(Math.ceil(problem.retry_after)));
  }
  return new Response(JSON.stringify(problem), {
    status: problem.status,
    headers,
  });
}

export async function computeStrongETag(body: string): Promise<string> {
  return `"${await sha256Hex(body)}"`;
}

function stripWeakPrefix(tag: string): string {
  const trimmed = tag.trim();
  return trimmed.startsWith("W/") || trimmed.startsWith("w/") ? trimmed.slice(2).trim() : trimmed;
}

export function etagMatches(ifNoneMatch: string | null, etag: string): boolean {
  if (!ifNoneMatch || !etag) return false;
  const normalizedTarget = stripWeakPrefix(etag);
  for (const candidate of ifNoneMatch.split(",")) {
    const trimmed = candidate.trim();
    if (!trimmed) continue;
    if (trimmed === "*") return true;
    if (stripWeakPrefix(trimmed) === normalizedTarget) return true;
  }
  return false;
}

function parseCookieValue(cookieHeader: string, targetName: string): string | null {
  for (const part of cookieHeader.split(";")) {
    const eqIndex = part.indexOf("=");
    if (eqIndex <= 0) continue;
    const name = part.slice(0, eqIndex).trim();
    if (name !== targetName) continue;
    const rawValue = part.slice(eqIndex + 1).trim();
    if (!rawValue) return null;
    try {
      return decodeURIComponent(rawValue);
    } catch {
      return rawValue;
    }
  }
  return null;
}

export function extractAuthToken(request: Request): string | null {
  const auth = request.headers.get("authorization");
  if (auth) {
    const match = /^Bearer\s+(\S+)$/i.exec(auth.trim());
    if (match?.[1]) return match[1];
  }
  const cookie = request.headers.get("cookie");
  if (!cookie) return null;
  return (
    parseCookieValue(cookie, SESSION_COOKIE_NAME) ??
    parseCookieValue(cookie, FALLBACK_COOKIE_NAME)
  );
}

export function buildSessionCookie(token: string, maxAgeSec: number, secure: boolean): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/",
    `Max-Age=${Math.max(0, Math.floor(maxAgeSec))}`,
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

function formatClearSessionCookie(name: string, secure: boolean): string {
  const parts = [
    `${name}=`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/",
    "Max-Age=0",
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function buildClearSessionCookie(secure: boolean): string {
  return formatClearSessionCookie(SESSION_COOKIE_NAME, secure);
}

export function buildClearSessionCookies(secure: boolean): string[] {
  return [
    formatClearSessionCookie(SESSION_COOKIE_NAME, secure),
    formatClearSessionCookie(FALLBACK_COOKIE_NAME, secure),
  ];
}

function isJsonMediaType(contentType: string): boolean {
  const mediaType = (contentType.split(";")[0] ?? "").trim().toLowerCase();
  if (mediaType === "application/json") return true;
  const slashIndex = mediaType.indexOf("/");
  return slashIndex > 0 && mediaType.endsWith("+json");
}

export async function readJsonBody(
  request: Request,
  required = true,
  options?: number | ReadJsonBodyOptions,
): Promise<Record<string, unknown>> {
  const maxBytes =
    typeof options === "number" ? options : (options?.maxBytes ?? DEFAULT_MAX_BODY_BYTES);
  const requireJsonContentType =
    typeof options === "object" && options !== null
      ? Boolean(options.requireJsonContentType)
      : false;

  const contentType = request.headers.get("content-type");
  if (requireJsonContentType && (!contentType || !isJsonMediaType(contentType))) {
    throw new LinkError("unsupported_media_type", "Content-Type must be application/json", {
      status: 415,
    });
  }

  const contentLength = request.headers.get("content-length");
  if (contentLength) {
    const parsedLength = Number.parseInt(contentLength, 10);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      throw new LinkError("payload_too_large", `request body exceeds ${maxBytes} bytes`);
    }
  }

  let totalBytes = 0;
  let merged = new Uint8Array(0);
  if (request.body) {
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel();
        throw new LinkError("payload_too_large", `request body exceeds ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
    merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
  }

  if (totalBytes > 0 && contentType !== null && !isJsonMediaType(contentType)) {
    throw new LinkError("unsupported_media_type", "Content-Type must be application/json", {
      status: 415,
    });
  }

  let rawText = "";
  if (totalBytes > 0) {
    try {
      rawText = new TextDecoder("utf-8", { fatal: true }).decode(merged);
    } catch {
      throw new LinkError("invalid_request", "request body must be valid UTF-8", { status: 400 });
    }
  }

  const trimmed = rawText.trim();
  if (!trimmed) {
    if (required) {
      throw new LinkError("invalid_json", "request body is required");
    }
    return {};
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new LinkError("invalid_json", "request body must be valid JSON");
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new LinkError("invalid_request", "request body must be a JSON object");
  }

  return parsed as Record<string, unknown>;
}

export function parseQueryParams(url: URL, exclude?: Iterable<string>): Record<string, unknown> {
  const excluded = new Set(exclude);
  const params = Object.create(null) as Record<string, unknown>;

  for (const [key, value] of url.searchParams.entries()) {
    if (excluded.has(key) || DANGEROUS_KEYS.has(key)) continue;
    if (INTEGER_QUERY_PARAMS.has(key) && INTEGER_RE.test(value)) {
      const parsed = Number.parseInt(value, 10);
      if (Number.isSafeInteger(parsed)) {
        params[key] = parsed;
        continue;
      }
    }
    params[key] = value;
  }

  return params;
}

export function buildCacheKey(url: URL, allowedParams?: readonly string[]): string {
  const allowed = allowedParams ? new Set(allowedParams) : null;
  const entries: Array<[string, string]> = [];

  for (const [key, value] of url.searchParams.entries()) {
    if (allowed && !allowed.has(key)) continue;
    entries.push([key, value]);
  }

  entries.sort((a, b) => {
    const keyDiff = a[0].localeCompare(b[0]);
    return keyDiff !== 0 ? keyDiff : a[1].localeCompare(b[1]);
  });

  if (entries.length === 0) return url.pathname;
  const query = entries.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
  return `${url.pathname}?${query}`;
}

export function clientIp(request: Request, trustProxy = false): string {
  if (!trustProxy) {
    return "direct";
  }

  const cfIp = request.headers.get("cf-connecting-ip")?.trim();
  if (cfIp) return cfIp;

  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first;
  }

  const realIp = request.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;

  return "unknown";
}
