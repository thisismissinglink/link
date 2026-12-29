import type { CacheStore } from "../core/cache.js";
import type { SiteExecutor } from "../core/executor.js";
import type { MediaSigner } from "../core/media-signer.js";
import type { RateLimiter } from "../core/ratelimit.js";
import type { SessionPool } from "../core/session-pool.js";
import type { UserCredentials, UserSession, UserSessionManager } from "../core/user-sessions.js";
import { LinkError } from "../errors.js";
import type { MediaRelay, SiteCredentials, SiteProvider } from "../site/contracts.js";
import type { LinkAppConfig } from "./app.js";
import {
  buildCacheKey,
  buildSessionCookie,
  etagMatches,
  extractAuthToken,
  jsonEnvelope,
  parseQueryParams,
  readJsonBody,
} from "./response.js";
import type { RouteHandler } from "./router.js";
import { isSecureRequest } from "./validation.js";

export interface CachePolicy {
  ttlMs: number;
  staleGraceMs: number;
}

export interface RunCachedOptions {
  allowedQueryParams?: readonly string[];
}

export interface CachedOpOptions {
  allowedQueryParams?: readonly string[];
  buildParams?: (
    pathParams: Record<string, string>,
    query: Record<string, unknown>,
    url: URL,
  ) => Record<string, unknown>;
}

export interface AuthOpOptions {
  status?: number;
  body?: boolean;
  requireBody?: boolean;
  requireJsonContentType?: boolean;
  allowQueryParams?: boolean;
  injectMailboxUrn?: boolean;
  buildParams?: (
    pathParams: Record<string, string>,
    url: URL,
    body: Record<string, unknown>,
    session: UserSession,
  ) => Record<string, unknown>;
}

export interface AppContext {
  readonly config: LinkAppConfig;
  readonly version: string;
  readonly now: () => number;
  readonly executor: SiteExecutor;
  readonly pool: SessionPool;
  readonly cache: CacheStore;
  readonly userSessions: UserSessionManager;
  readonly mediaSigner: MediaSigner;
  readonly mediaRelay: MediaRelay;
  readonly site: SiteProvider;
  readonly authRateLimiter: RateLimiter;
  readonly trustProxy: boolean;
  toSiteCredentials(session: UserSession): SiteCredentials;
  resolveOptionalSession(request: Request): Promise<UserSession | null>;
  requireSession(request: Request): Promise<{ token: string; session: UserSession }>;
  issueSessionResponse(
    request: Request,
    url: URL,
    credentials: UserCredentials,
    account: Record<string, unknown>,
    ttlSeconds?: number,
  ): Promise<Response>;
  runCached(
    request: Request,
    url: URL,
    policy: CachePolicy,
    fetcher: (session: UserSession | null) => Promise<{ data: unknown; durationMs: number }>,
    options?: RunCachedOptions,
  ): Promise<Response>;
  cachedOp(operation: string, policy: CachePolicy, options?: CachedOpOptions): RouteHandler;
  authOp(operation: string, options?: AuthOpOptions): RouteHandler;
}

export interface CreateAppContextDeps {
  config: LinkAppConfig;
  version: string;
  now: () => number;
  executor: SiteExecutor;
  pool: SessionPool;
  cache: CacheStore;
  userSessions: UserSessionManager;
  mediaSigner: MediaSigner;
  mediaRelay: MediaRelay;
  site: SiteProvider;
  authRateLimiter: RateLimiter;
  trustProxy: boolean;
}

export function toSiteCredentials(session: UserSession): SiteCredentials {
  const creds: SiteCredentials = {
    liAt: session.liAt,
    jsessionid: session.jsessionid,
  };
  if (session.bcookie) creds.bcookie = session.bcookie;
  if (session.bscookie) creds.bscookie = session.bscookie;
  if (session.userAgent) creds.userAgent = session.userAgent;
  return creds;
}

export function parseAllowedQueryParams(
  url: URL,
  allowed: readonly string[],
): Record<string, unknown> {
  if (allowed.length === 0) {
    return Object.create(null) as Record<string, unknown>;
  }
  const allowedSet = new Set(allowed);
  const parsed = parseQueryParams(url);
  const filtered = Object.create(null) as Record<string, unknown>;
  for (const [key, value] of Object.entries(parsed)) {
    if (allowedSet.has(key)) {
      filtered[key] = value;
    }
  }
  return filtered;
}

function cacheControlHeader(policy: CachePolicy): string {
  const maxAge = Math.max(0, Math.floor(policy.ttlMs / 1000));
  const swr = Math.max(0, Math.floor(policy.staleGraceMs / 1000));
  return `public, max-age=${maxAge}, stale-while-revalidate=${swr}`;
}

export function createAppContext(deps: CreateAppContextDeps): AppContext {
  const {
    config,
    version,
    now,
    executor,
    pool,
    cache,
    userSessions,
    mediaSigner,
    mediaRelay,
    site,
    authRateLimiter,
    trustProxy,
  } = deps;

  const resolveOptionalSession = async (request: Request): Promise<UserSession | null> => {
    const token = extractAuthToken(request);
    if (!token) return null;
    return userSessions.verify(token);
  };

  const requireSession = async (
    request: Request,
  ): Promise<{ token: string; session: UserSession }> => {
    const token = extractAuthToken(request);
    if (!token) {
      throw new LinkError("auth_required", "authentication is required", {
        status: 401,
        loginUrl: "/v1/auth/sessions",
      });
    }
    const session = await userSessions.verify(token);
    if (!session) {
      throw new LinkError("unauthorized", "invalid or expired session token", {
        status: 401,
        loginUrl: "/v1/auth/sessions",
      });
    }
    return { token, session };
  };

  const issueSessionResponse = async (
    request: Request,
    url: URL,
    credentials: UserCredentials,
    account: Record<string, unknown>,
    ttlSeconds?: number,
  ): Promise<Response> => {
    const { token, session } = await userSessions.issue(credentials, account, ttlSeconds);
    const maxAgeSec = Math.max(0, Math.floor((session.expiresAt - now()) / 1000));
    const secure = isSecureRequest(request, url, trustProxy);
    return jsonEnvelope(
      {
        token,
        token_type: "Bearer",
        expires_at: new Date(session.expiresAt).toISOString(),
        mailbox_urn: session.mailboxUrn,
        account: session.account,
      },
      {
        status: 201,
        fetchedAt: now(),
        headers: {
          "Cache-Control": "no-store",
          "Set-Cookie": buildSessionCookie(token, maxAgeSec, secure),
        },
      },
    );
  };

  const runCached = async (
    request: Request,
    url: URL,
    policy: CachePolicy,
    fetcher: (session: UserSession | null) => Promise<{ data: unknown; durationMs: number }>,
    options: RunCachedOptions = {},
  ): Promise<Response> => {
    const session = await resolveOptionalSession(request);

    // Caller-authenticated requests bypass the shared cache to prevent cross-user leakage.
    if (session) {
      const result = await fetcher(session);
      return jsonEnvelope(result.data, {
        cache: "bypass",
        fetchedAt: now(),
        durationMs: result.durationMs,
        headers: { "Cache-Control": "private, no-store" },
      });
    }

    const cacheKey = buildCacheKey(url, options.allowedQueryParams ?? []);
    const { entry, status } = await cache.getOrFetch(
      cacheKey,
      policy.ttlMs,
      policy.staleGraceMs,
      async () => {
        const result = await fetcher(null);
        return JSON.stringify(result.data);
      },
    );

    const headers = new Headers({
      "Cache-Control": cacheControlHeader(policy),
      "X-Cache": status,
    });
    if (entry.etag) {
      headers.set("ETag", entry.etag);
    }

    if (entry.etag && etagMatches(request.headers.get("if-none-match"), entry.etag)) {
      return new Response(null, { status: 304, headers });
    }

    return jsonEnvelope(JSON.parse(entry.data) as unknown, {
      cache: status,
      fetchedAt: entry.fetchedAt,
      ...(entry.etag ? { etag: entry.etag } : {}),
      headers,
    });
  };

  const cachedOp =
    (operation: string, policy: CachePolicy, options: CachedOpOptions = {}): RouteHandler =>
    async (request: Request, pathParams: Record<string, string>, url: URL): Promise<Response> => {
      const allowedQueryParams = options.allowedQueryParams ?? [];
      const query = parseAllowedQueryParams(url, allowedQueryParams);
      const execParams = options.buildParams
        ? options.buildParams(pathParams, query, url)
        : query;

      return runCached(
        request,
        url,
        policy,
        async (session) => {
          const result = await executor.execute({
            operation,
            params: execParams,
            ...(session ? { credentials: toSiteCredentials(session) } : {}),
            ...(session?.proxy ? { proxy: session.proxy } : {}),
            signal: request.signal,
          });
          return { data: result.data, durationMs: result.durationMs };
        },
        { allowedQueryParams },
      );
    };

  const authOp =
    (operation: string, options: AuthOpOptions = {}): RouteHandler =>
    async (request: Request, pathParams: Record<string, string>, url: URL): Promise<Response> => {
      const { session } = await requireSession(request);
      const method = request.method.toUpperCase();
      const isBodyMethod = method === "POST" || method === "PUT" || method === "PATCH";
      const hasBody = Boolean(options.body);
      const bodyRequired = Boolean(options.requireBody);

      const body = hasBody
        ? await readJsonBody(request, bodyRequired, {
            requireJsonContentType: options.requireJsonContentType ?? bodyRequired,
          })
        : {};

      let execParams: Record<string, unknown>;
      if (options.buildParams) {
        execParams = options.buildParams(pathParams, url, body, session);
      } else if (hasBody || isBodyMethod) {
        execParams = options.allowQueryParams
          ? { ...parseQueryParams(url), ...body }
          : { ...body };
      } else {
        execParams = parseQueryParams(url);
      }

      if (options.injectMailboxUrn && session.mailboxUrn) {
        execParams.mailbox_urn = session.mailboxUrn;
      }

      const result = await executor.execute({
        operation,
        params: execParams,
        credentials: toSiteCredentials(session),
        ...(session.proxy ? { proxy: session.proxy } : {}),
        signal: request.signal,
      });

      return jsonEnvelope(result.data, {
        status: options.status ?? 200,
        fetchedAt: now(),
        durationMs: result.durationMs,
        headers: { "Cache-Control": "no-store" },
      });
    };

  return {
    config,
    version,
    now,
    executor,
    pool,
    cache,
    userSessions,
    mediaSigner,
    mediaRelay,
    site,
    authRateLimiter,
    trustProxy,
    toSiteCredentials,
    resolveOptionalSession,
    requireSession,
    issueSessionResponse,
    runCached,
    cachedOp,
    authOp,
  };
}
