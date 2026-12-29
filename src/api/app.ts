import { type CacheStore, MemoryLruCache } from "../core/cache.js";
import { SiteExecutor } from "../core/executor.js";
import { MediaSigner } from "../core/media-signer.js";
import { type RateLimiter, TokenBucketRateLimiter } from "../core/ratelimit.js";
import { SessionPool } from "../core/session-pool.js";
import { type RevocationStore, UserSessionManager } from "../core/user-sessions.js";
import { LinkError, toLinkError } from "../errors.js";
import type {
  HttpTransport,
  MediaRelay,
  SiteAuthenticator,
  SiteProvider,
} from "../site/contracts.js";
import { FetchHttpTransport } from "../site/fetch-transport.js";
import { LinkedInAuthenticator, createLinkedInProvider } from "../site/linkedin/index.js";
import { FetchMediaRelay } from "../site/media-relay.js";
import { MemorySessionStore } from "../storage/memory.js";
import type { SessionStore } from "../storage/types.js";
import { applyCorsHeaders, handlePreflight } from "./cors.js";
import { createAppContext } from "./execution.js";
import { clientIp, problemResponse } from "./response.js";
import { Router } from "./router.js";
import { registerAllRoutes } from "./routes/index.js";

const DEFAULT_API_VERSION = "1.3.0";

export interface LinkAppConfig {
  sessionStore?: SessionStore;
  provider?: SiteProvider;
  transport?: HttpTransport;
  authenticator?: SiteAuthenticator;
  mediaRelay?: MediaRelay;
  cache?: CacheStore;
  cacheSize?: number;
  rateLimiter?: RateLimiter;
  rateLimit?: number;
  authRateLimitPerMinute?: number;
  authRateLimitBurst?: number;
  revocationStore?: RevocationStore;
  sessionSecret?: string;
  mediaSecret?: string;
  corsOrigins?: string[];
  trustProxy?: boolean;
  poolSyncIntervalMs?: number;
  maxInFlightPerSession?: number;
  version?: string;
  now?: () => number;
}

export interface LinkApp {
  fetch(request: Request): Promise<Response>;
  close(): Promise<void>;
  readonly executor: SiteExecutor;
  readonly pool: SessionPool;
  readonly cache: CacheStore;
  readonly sessions: UserSessionManager;
  readonly mediaSigner: MediaSigner;
}

function parseRequestUrl(rawUrl: string): URL {
  try {
    return new URL(rawUrl);
  } catch {
    throw new LinkError("invalid_request", "malformed request URL", {
      status: 400,
      retryable: false,
    });
  }
}

export function createLinkApp(config: LinkAppConfig = {}): LinkApp {
  const now = config.now ?? (() => Date.now());
  const version = config.version ?? DEFAULT_API_VERSION;
  const trustProxy = config.trustProxy ?? false;

  const sessionStore: SessionStore = config.sessionStore ?? new MemorySessionStore();
  const provider = config.provider ?? createLinkedInProvider();
  const transport = config.transport ?? new FetchHttpTransport();
  const authenticator = config.authenticator ?? new LinkedInAuthenticator(transport, provider.baseUrl);
  const mediaRelay = config.mediaRelay ?? new FetchMediaRelay();
  const cache = config.cache ?? new MemoryLruCache({ capacity: config.cacheSize ?? 2048, now });
  const rateLimiter =
    config.rateLimiter ??
    new TokenBucketRateLimiter({ requestsPerMinute: config.rateLimit ?? 120, now });
  const authRateLimiter = new TokenBucketRateLimiter({
    requestsPerMinute: config.authRateLimitPerMinute ?? 20,
    burst: config.authRateLimitBurst ?? 10,
    now,
  });
  const sessions = new UserSessionManager({
    sessionSecret: config.sessionSecret,
    revocationStore: config.revocationStore,
    now,
  });
  const mediaSigner = new MediaSigner({ secret: config.mediaSecret, now });

  const pool = new SessionPool({
    store: sessionStore,
    ...(config.poolSyncIntervalMs !== undefined
      ? { syncIntervalMs: config.poolSyncIntervalMs }
      : {}),
    ...(config.maxInFlightPerSession !== undefined
      ? { maxInFlightPerSession: config.maxInFlightPerSession }
      : {}),
    now,
  });

  const executor = new SiteExecutor({
    provider,
    transport,
    pool,
    authenticator,
    now,
  });

  const ctx = createAppContext({
    config,
    version,
    now,
    executor,
    pool,
    cache,
    userSessions: sessions,
    mediaSigner,
    mediaRelay,
    site: provider,
    authRateLimiter,
    trustProxy,
  });

  const router = new Router();
  registerAllRoutes(router, ctx);

  const finalize = (
    request: Request,
    response: Response,
    rateHeaders?: Record<string, string>,
  ): Response => {
    const headers = new Headers(response.headers);
    if (rateHeaders) {
      for (const [k, v] of Object.entries(rateHeaders)) {
        if (!headers.has(k)) {
          headers.set(k, v);
        }
      }
    }
    applyCorsHeaders(headers, request, config.corsOrigins);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  };

  return {
    executor,
    pool,
    cache,
    sessions,
    mediaSigner,

    async close(): Promise<void> {
      await sessionStore.close?.();
    },

    async fetch(request: Request): Promise<Response> {
      let rateHeaders: Record<string, string> | undefined;

      try {
        const url = parseRequestUrl(request.url);
        const method = request.method.toUpperCase();

        if (method === "OPTIONS") {
          const preflightLookup = router.lookup("OPTIONS", url.pathname);
          if (preflightLookup.allowedMethods.length === 0) {
            const err = new LinkError("not_found", `route ${url.pathname} not found`, {
              status: 404,
              retryable: false,
            });
            return finalize(request, problemResponse(err));
          }
          return handlePreflight(request, config.corsOrigins, preflightLookup.allowedMethods);
        }

        if (url.pathname !== "/healthz") {
          const rl = await rateLimiter.allow(clientIp(request, trustProxy));
          rateHeaders = {
            "X-RateLimit-Limit": String(rl.limit),
            "X-RateLimit-Remaining": String(rl.remaining),
          };
          if (!rl.allowed) {
            const err = new LinkError("rate_limited", "rate limit exceeded", {
              status: 429,
              retryAfter: rl.retryAfterSeconds,
            });
            return finalize(request, problemResponse(err), rateHeaders);
          }
        }

        const lookup = router.lookup(method, url.pathname);
        if (!lookup.match) {
          if (lookup.allowedMethods.length > 0) {
            const allowHeader = [...new Set([...lookup.allowedMethods, "OPTIONS"])].join(", ");
            const err = new LinkError("method_not_allowed", `method ${request.method} not allowed`, {
              status: 405,
              retryable: false,
            });
            return finalize(request, problemResponse(err, { Allow: allowHeader }), rateHeaders);
          }
          const err = new LinkError("not_found", `route ${url.pathname} not found`, {
            status: 404,
            retryable: false,
          });
          return finalize(request, problemResponse(err), rateHeaders);
        }

        let response = await lookup.match.handler(request, lookup.match.params, url);
        if (lookup.match.isHeadFallback) {
          await response.body?.cancel().catch(() => {});
          response = new Response(null, {
            status: response.status,
            statusText: response.statusText,
            headers: response.headers,
          });
        }

        return finalize(request, response, rateHeaders);
      } catch (err) {
        return finalize(request, problemResponse(toLinkError(err)), rateHeaders);
      }
    },
  };
}
