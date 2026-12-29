const LOOPBACK_ORIGIN_RE = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i;

const ALLOW_METHODS = "GET, HEAD, POST, DELETE, OPTIONS";
const ALLOW_HEADERS = "Authorization, Content-Type, If-None-Match, Accept";
const EXPOSE_HEADERS = "ETag, X-Cache, X-RateLimit-Limit, X-RateLimit-Remaining, Retry-After";

export function applySecurityHeaders(headers: Headers): void {
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Referrer-Policy", "no-referrer");
}

function normalizeOriginList(corsOrigins?: string[]): string[] {
  if (!corsOrigins) return [];
  return corsOrigins.map((origin) => origin.trim()).filter((origin) => origin.length > 0);
}

function isCorsEnabled(corsOrigins?: string[]): boolean {
  if (corsOrigins === undefined) return true;
  return normalizeOriginList(corsOrigins).length > 0;
}

function appendVary(headers: Headers, value: string): void {
  const existing = headers.get("vary");
  if (!existing) {
    headers.set("Vary", value);
    return;
  }
  const tokens = existing
    .split(",")
    .map((v) => v.trim())
    .filter((v) => v.length > 0);
  if (tokens.some((v) => v.toLowerCase() === value.toLowerCase())) {
    return;
  }
  headers.set("Vary", [...tokens, value].join(", "));
}

/**
 * Resolves the `Access-Control-Allow-Origin` value for a request origin.
 * Returns `null` when CORS is disabled or the origin is not permitted.
 */
export function resolveCorsOrigin(origin: string, corsOrigins?: string[]): string | null {
  const trimmed = origin.trim();
  if (!trimmed) return null;

  if (corsOrigins === undefined) {
    return LOOPBACK_ORIGIN_RE.test(trimmed) ? trimmed : null;
  }

  const configured = normalizeOriginList(corsOrigins);
  if (configured.length === 0) {
    return null;
  }

  for (const allowed of configured) {
    if (allowed === "*") return "*";
    if (allowed.toLowerCase() === trimmed.toLowerCase()) return trimmed;
  }
  return null;
}

export function applyCorsHeaders(
  headers: Headers,
  request: Request,
  corsOrigins?: string[],
): void {
  applySecurityHeaders(headers);

  if (!isCorsEnabled(corsOrigins)) return;

  // Always vary on Origin when CORS is enabled so shared caches cannot poison cross-origin responses.
  appendVary(headers, "Origin");

  const origin = request.headers.get("origin");
  if (!origin) return;

  const allowOrigin = resolveCorsOrigin(origin, corsOrigins);
  if (!allowOrigin) return;

  headers.set("Access-Control-Allow-Origin", allowOrigin);
  headers.set("Access-Control-Allow-Methods", ALLOW_METHODS);
  headers.set("Access-Control-Allow-Headers", ALLOW_HEADERS);
  headers.set("Access-Control-Expose-Headers", EXPOSE_HEADERS);
  headers.set("Access-Control-Max-Age", "86400");

  if (allowOrigin !== "*") {
    headers.set("Access-Control-Allow-Credentials", "true");
  }
}

export function handlePreflight(
  request: Request,
  corsOrigins?: string[],
  allowedMethods?: string[],
): Response {
  const headers = new Headers();
  applyCorsHeaders(headers, request, corsOrigins);

  if (allowedMethods && allowedMethods.length > 0) {
    const methodsValue = [
      ...new Set([
        ...allowedMethods.map((m) => m.trim().toUpperCase()).filter((m) => m.length > 0),
        "OPTIONS",
      ]),
    ].join(", ");
    headers.set("Allow", methodsValue);
    if (headers.has("Access-Control-Allow-Origin")) {
      headers.set("Access-Control-Allow-Methods", methodsValue);
    }
  }

  return new Response(null, { status: 204, headers });
}
