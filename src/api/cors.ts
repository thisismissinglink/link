const LOOPBACK_ORIGIN_RE = /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i;

const ALLOW_METHODS = "GET, POST, PUT, PATCH, DELETE, OPTIONS";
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

/**
 * Resolves the `Access-Control-Allow-Origin` value for a request origin.
 * Returns `null` when the origin is not permitted.
 */
export function resolveCorsOrigin(origin: string, corsOrigins?: string[]): string | null {
  const trimmed = origin.trim();
  if (!trimmed) return null;

  const configured = normalizeOriginList(corsOrigins);
  if (configured.length === 0) {
    return LOOPBACK_ORIGIN_RE.test(trimmed) ? trimmed : null;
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
    headers.append("Vary", "Origin");
  }
}

export function handlePreflight(request: Request, corsOrigins?: string[]): Response {
  const headers = new Headers();
  applyCorsHeaders(headers, request, corsOrigins);
  return new Response(null, { status: 204, headers });
}
