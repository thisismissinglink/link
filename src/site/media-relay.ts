import { LinkError } from "../errors.js";
import type { MediaRelay, MediaResponse } from "./contracts.js";
import { createTimedSignal, isAbortError, readBoundedBytes } from "./fetch-transport.js";

const DEFAULT_MEDIA_TIMEOUT_MS = 20_000;
const DEFAULT_MEDIA_MAX_BYTES = 10 * 1024 * 1024; // 10 MiB
const DEFAULT_MEDIA_MAX_REDIRECTS = 10;

const IPV4_NUMBER_PART_RE = /^(?:0x[0-9a-f]+|\d+)$/i;

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const JPEG_MAGIC = [0xff, 0xd8, 0xff] as const;
const GIF87A_MAGIC = [0x47, 0x49, 0x46, 0x38, 0x37, 0x61] as const;
const GIF89A_MAGIC = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61] as const;
const RIFF_MAGIC = [0x52, 0x49, 0x46, 0x46] as const;
const WEBP_MAGIC = [0x57, 0x45, 0x42, 0x50] as const;
const FTYP_MAGIC = [0x66, 0x74, 0x79, 0x70] as const;
const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d] as const;

const MARKUP_PREFIXES = [
  "<html",
  "<!doctype",
  "<svg",
  "<script",
  "<?xml",
  "<iframe",
  "<object",
  "<embed",
  "<body",
  "<head",
  "<!--",
] as const;

export interface FetchMediaRelayOptions {
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  maxBodyBytes?: number;
  maxRedirects?: number;
  allowedHostCheck?: (host: string) => boolean;
}

/**
 * Default MediaRelay backed by standard Web fetch.
 * Strictly allowlists licdn.com and *.licdn.com, re-validates every manual
 * redirect hop (SSRF-safe), caps size and timeout, and sanitizes Content-Type.
 */
export class FetchMediaRelay implements MediaRelay {
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxBodyBytes: number;
  private readonly maxRedirects: number;
  private readonly allowedHostCheck: (host: string) => boolean;

  constructor(options: FetchMediaRelayOptions = {}) {
    this.fetchFn = options.fetchFn ?? globalThis.fetch.bind(globalThis);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_MEDIA_TIMEOUT_MS;
    this.maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MEDIA_MAX_BYTES;
    this.maxRedirects = options.maxRedirects ?? DEFAULT_MEDIA_MAX_REDIRECTS;
    this.allowedHostCheck = options.allowedHostCheck ?? isAllowedMediaHost;

    if (!Number.isFinite(this.timeoutMs) || this.timeoutMs <= 0) {
      throw new LinkError("invalid_request", "media relay timeoutMs must be positive");
    }
    if (!Number.isFinite(this.maxBodyBytes) || this.maxBodyBytes <= 0) {
      throw new LinkError("invalid_request", "media relay maxBodyBytes must be positive");
    }
    if (!Number.isFinite(this.maxRedirects) || this.maxRedirects < 0) {
      throw new LinkError("invalid_request", "media relay maxRedirects must be non-negative");
    }
  }

  async fetch(rawUrl: string, signal?: AbortSignal): Promise<MediaResponse> {
    let currentUrl = validateMediaUrl(rawUrl, this.allowedHostCheck);

    const { signal: combinedSignal, cleanup, didTimeout } = createTimedSignal(
      this.timeoutMs,
      signal,
    );

    try {
      for (let hop = 0; hop <= this.maxRedirects; hop++) {
        const res = await this.fetchFn(currentUrl.toString(), {
          method: "GET",
          redirect: "manual",
          credentials: "omit",
          signal: combinedSignal,
        });

        if (isRedirectStatus(res.status)) {
          if (hop >= this.maxRedirects) {
            await res.body?.cancel().catch(() => {});
            throw new LinkError("invalid_media_url", "too many redirects");
          }
          const location = res.headers.get("location");
          if (!location) {
            await res.body?.cancel().catch(() => {});
            throw new LinkError("media_fetch_failed", `redirect HTTP ${res.status} missing location`, {
              retryable: false,
            });
          }
          let nextUrl: string;
          try {
            nextUrl = new URL(location, currentUrl).toString();
          } catch {
            await res.body?.cancel().catch(() => {});
            throw new LinkError("invalid_media_url", "malformed redirect URL");
          }
          // Cancel redirect body if any before hopping.
          await res.body?.cancel().catch(() => {});
          currentUrl = validateMediaUrl(nextUrl, this.allowedHostCheck);
          continue;
        }

        if (res.status < 200 || res.status >= 300) {
          await res.body?.cancel().catch(() => {});
          const retryable = res.status >= 500 || res.status === 429;
          throw new LinkError("media_fetch_failed", `upstream returned status ${res.status}`, {
            status: 502,
            retryable,
          });
        }

        const body = await readBoundedBytes(res, this.maxBodyBytes, () => {
          throw new LinkError(
            "media_too_large",
            `media exceeds ${this.maxBodyBytes} bytes limit`,
            { status: 413, retryable: false },
          );
        });

        const declaredType = sanitizeMediaContentType(res.headers.get("content-type"));
        return {
          body,
          contentType: sniffMediaContentType(body, declaredType),
        };
      }

      throw new LinkError("invalid_media_url", "too many redirects");
    } catch (error) {
      if (error instanceof LinkError) {
        throw error;
      }
      if (didTimeout() || isAbortError(error) || signal?.aborted) {
        throw new LinkError("timeout", "media fetch timed out", { cause: error });
      }
      throw new LinkError("media_fetch_failed", "media fetch failed", {
        status: 502,
        retryable: true,
        cause: error,
      });
    } finally {
      cleanup();
    }
  }
}

export function isAllowedMediaHost(host: string): boolean {
  if (host === "" || isIpLiteral(host)) {
    return false;
  }
  return host === "licdn.com" || host.endsWith(".licdn.com");
}

function isIpLiteral(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  if (normalized === "") {
    return false;
  }
  // IPv6 literals, IPv4-mapped IPv6, and bracketed hosts contain colons or brackets.
  if (normalized.includes(":") || normalized.startsWith("[") || normalized.endsWith("]")) {
    return true;
  }
  // Dotted IPv4 as well as decimal, hex, octal, and shorthand numeric forms.
  const withoutTrailingDot = normalized.endsWith(".") ? normalized.slice(0, -1) : normalized;
  if (withoutTrailingDot === "") {
    return false;
  }
  const parts = withoutTrailingDot.split(".");
  return (
    parts.length >= 1 &&
    parts.length <= 4 &&
    parts.every((part) => IPV4_NUMBER_PART_RE.test(part))
  );
}

function validateMediaUrl(rawUrl: string, hostCheck: (host: string) => boolean): URL {
  const trimmed = rawUrl.trim();
  if (trimmed === "") {
    throw new LinkError("invalid_media_url", "media URL is required");
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new LinkError("invalid_media_url", "malformed media URL");
  }

  if (parsed.protocol.toLowerCase() !== "https:") {
    throw new LinkError("invalid_media_url", "media URL must use https");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new LinkError("invalid_media_url", "media URL must not contain userinfo");
  }
  if (parsed.port !== "") {
    throw new LinkError("invalid_media_url", "media URL must not specify a non-default port");
  }

  const host = parsed.hostname.toLowerCase();
  if (host === "" || isIpLiteral(host)) {
    throw new LinkError("invalid_media_url", `media host "${host}" is not allowed`);
  }
  if (!hostCheck(host)) {
    throw new LinkError("invalid_media_url", `media host "${host}" is not allowed`);
  }

  return parsed;
}

function isRedirectStatus(status: number): boolean {
  return (
    status === 301 || status === 302 || status === 303 || status === 307 || status === 308
  );
}

export function sanitizeMediaContentType(raw: string | null): string {
  if (!raw) return "application/octet-stream";
  const semi = raw.indexOf(";");
  const mediaType = (semi === -1 ? raw : raw.slice(0, semi)).trim().toLowerCase();
  if (
    mediaType === "" ||
    mediaType.includes("svg") ||
    mediaType.includes("html") ||
    mediaType.includes("javascript") ||
    mediaType.includes("ecmascript") ||
    mediaType.includes("xml")
  ) {
    return "application/octet-stream";
  }
  if (
    mediaType.startsWith("image/") ||
    mediaType.startsWith("video/") ||
    mediaType === "application/pdf"
  ) {
    return mediaType;
  }
  return "application/octet-stream";
}

export function sniffMediaContentType(bytes: Uint8Array, declaredType: string): string {
  const sanitized = sanitizeMediaContentType(declaredType);
  if (sanitized === "application/octet-stream") {
    return "application/octet-stream";
  }
  if (looksLikeMarkupOrScript(bytes)) {
    return "application/octet-stream";
  }

  switch (sanitized) {
    case "image/png":
      return matchesMagicAt(bytes, 0, PNG_MAGIC) ? sanitized : "application/octet-stream";
    case "image/jpeg":
    case "image/jpg":
      return matchesMagicAt(bytes, 0, JPEG_MAGIC) ? sanitized : "application/octet-stream";
    case "image/gif":
      return matchesMagicAt(bytes, 0, GIF87A_MAGIC) || matchesMagicAt(bytes, 0, GIF89A_MAGIC)
        ? sanitized
        : "application/octet-stream";
    case "image/webp":
      return bytes.byteLength >= 12 &&
        matchesMagicAt(bytes, 0, RIFF_MAGIC) &&
        matchesMagicAt(bytes, 8, WEBP_MAGIC)
        ? sanitized
        : "application/octet-stream";
    case "image/avif":
    case "image/heic":
    case "image/heif":
    case "video/mp4":
    case "video/quicktime":
    case "video/x-m4v":
      return bytes.byteLength >= 12 && matchesMagicAt(bytes, 4, FTYP_MAGIC)
        ? sanitized
        : "application/octet-stream";
    case "application/pdf":
      return matchesMagicAt(bytes, 0, PDF_MAGIC) ? sanitized : "application/octet-stream";
    default:
      if (hasKnownBinarySignature(bytes)) {
        return "application/octet-stream";
      }
      return sanitized;
  }
}

function matchesMagicAt(bytes: Uint8Array, offset: number, magic: readonly number[]): boolean {
  if (bytes.byteLength < offset + magic.length) {
    return false;
  }
  for (let i = 0; i < magic.length; i++) {
    if (bytes[offset + i] !== magic[i]) {
      return false;
    }
  }
  return true;
}

function hasKnownBinarySignature(bytes: Uint8Array): boolean {
  return (
    matchesMagicAt(bytes, 0, PNG_MAGIC) ||
    matchesMagicAt(bytes, 0, JPEG_MAGIC) ||
    matchesMagicAt(bytes, 0, GIF87A_MAGIC) ||
    matchesMagicAt(bytes, 0, GIF89A_MAGIC) ||
    (bytes.byteLength >= 12 &&
      matchesMagicAt(bytes, 0, RIFF_MAGIC) &&
      matchesMagicAt(bytes, 8, WEBP_MAGIC)) ||
    (bytes.byteLength >= 12 && matchesMagicAt(bytes, 4, FTYP_MAGIC)) ||
    matchesMagicAt(bytes, 0, PDF_MAGIC)
  );
}

function looksLikeMarkupOrScript(bytes: Uint8Array): boolean {
  if (bytes.byteLength === 0) {
    return false;
  }
  const head = new TextDecoder("utf-8", { fatal: false })
    .decode(bytes.subarray(0, 512))
    .replace(/^\uFEFF/, "")
    .trimStart()
    .toLowerCase();
  return MARKUP_PREFIXES.some((prefix) => head.startsWith(prefix));
}
