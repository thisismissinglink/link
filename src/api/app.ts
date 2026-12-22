import { type CacheStore, MemoryLruCache } from "../core/cache.js";
import { SiteExecutor } from "../core/executor.js";
import { MediaSigner } from "../core/media-signer.js";
import { type RateLimiter, TokenBucketRateLimiter } from "../core/ratelimit.js";
import { SessionPool } from "../core/session-pool.js";
import {
  type RevocationStore,
  type UserCredentials,
  type UserSession,
  UserSessionManager,
} from "../core/user-sessions.js";
import { LinkError, toLinkError } from "../errors.js";
import type {
  HttpTransport,
  MediaRelay,
  SiteAuthenticator,
  SiteCredentials,
  SiteProvider,
} from "../site/contracts.js";
import { FetchHttpTransport } from "../site/fetch-transport.js";
import { LinkedInAuthenticator, createLinkedInProvider } from "../site/linkedin/index.js";
import { FetchMediaRelay } from "../site/media-relay.js";
import { MemorySessionStore } from "../storage/memory.js";
import type { SessionStore } from "../storage/types.js";
import { applyCorsHeaders, handlePreflight } from "./cors.js";
import { buildOpenApiSpec } from "./openapi.js";
import {
  buildCacheKey,
  buildClearSessionCookie,
  buildSessionCookie,
  clientIp,
  etagMatches,
  extractAuthToken,
  jsonEnvelope,
  jsonRaw,
  parseQueryParams,
  problemResponse,
  readJsonBody,
} from "./response.js";
import { Router } from "./router.js";

const MINUTE = 60_000;
const SEARCH_VERTICALS = new Set([
  "people",
  "companies",
  "posts",
  "schools",
  "groups",
  "events",
  "all",
]);
const PROFILE_INCLUDES: Record<string, string> = {
  contact: "profile.contact",
  network: "profile.network_info",
  skills: "profile.skills",
  posts: "profile.posts",
};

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
  revocationStore?: RevocationStore;
  sessionSecret?: string;
  mediaSecret?: string;
  corsOrigins?: string[];
  poolSyncIntervalMs?: number;
  maxInFlightPerSession?: number;
  now?: () => number;
}

export interface LinkApp {
  fetch(request: Request): Promise<Response>;
  readonly executor: SiteExecutor;
  readonly pool: SessionPool;
  readonly cache: CacheStore;
  readonly sessions: UserSessionManager;
  readonly mediaSigner: MediaSigner;
}

interface CachePolicy {
  ttlMs: number;
  staleGraceMs: number;
}

function isSecureRequest(request: Request, url: URL): boolean {
  if (url.protocol === "https:") return true;
  const proto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
  return proto === "https";
}

function toSiteCredentials(session: UserSession): SiteCredentials {
  const creds: SiteCredentials = {
    liAt: session.liAt,
    jsessionid: session.jsessionid,
  };
  if (session.bcookie) creds.bcookie = session.bcookie;
  if (session.bscookie) creds.bscookie = session.bscookie;
  if (session.userAgent) creds.userAgent = session.userAgent;
  return creds;
}

function optionalString(obj: Record<string, unknown>, key: string): string | undefined {
  const value = obj[key];
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function optionalTtlSeconds(obj: Record<string, unknown>): number | undefined {
  const value = obj.ttl_seconds;
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new LinkError("invalid_parameter", "ttl_seconds must be a positive number");
  }
  return Math.floor(value);
}

function requireString(obj: Record<string, unknown>, key: string): string {
  const value = optionalString(obj, key);
  if (!value) {
    throw new LinkError("invalid_parameter", `${key} is required`);
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function parseIncludeList(raw: string | null): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  for (const part of raw.split(",")) {
    const token = part.trim().toLowerCase();
    if (!token) continue;
    if (!(token in PROFILE_INCLUDES)) {
      throw new LinkError(
        "invalid_parameter",
        `invalid include value "${token}" (allowed: ${Object.keys(PROFILE_INCLUDES).join(", ")})`,
      );
    }
    seen.add(token);
  }
  return Array.from(seen);
}

function cacheControlHeader(policy: CachePolicy): string {
  const maxAge = Math.max(0, Math.floor(policy.ttlMs / 1000));
  const swr = Math.max(0, Math.floor(policy.staleGraceMs / 1000));
  return `public, max-age=${maxAge}, stale-while-revalidate=${swr}`;
}

export function createLinkApp(config: LinkAppConfig = {}): LinkApp {
  const now = config.now ?? (() => Date.now());
  const sessionStore = config.sessionStore ?? new MemorySessionStore();
  const provider = config.provider ?? createLinkedInProvider();
  const transport = config.transport ?? new FetchHttpTransport();
  const authenticator = config.authenticator ?? new LinkedInAuthenticator(transport, provider.baseUrl);
  const mediaRelay = config.mediaRelay ?? new FetchMediaRelay();
  const cache = config.cache ?? new MemoryLruCache({ capacity: config.cacheSize ?? 2048, now });
  const rateLimiter =
    config.rateLimiter ??
    new TokenBucketRateLimiter({ requestsPerMinute: config.rateLimit ?? 120, now });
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

  const resolveOptionalSession = async (request: Request): Promise<UserSession | null> => {
    const token = extractAuthToken(request);
    if (!token) return null;
    return sessions.verify(token);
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
    const session = await sessions.verify(token);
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
    const { token, session } = await sessions.issue(credentials, account, ttlSeconds);
    const maxAgeSec = Math.max(0, Math.floor((session.expiresAt - now()) / 1000));
    const secure = isSecureRequest(request, url);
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

    const cacheKey = buildCacheKey(url);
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
      ETag: entry.etag,
      "X-Cache": status,
    });

    if (etagMatches(request.headers.get("if-none-match"), entry.etag)) {
      return new Response(null, { status: 304, headers });
    }

    return jsonEnvelope(JSON.parse(entry.data) as unknown, {
      cache: status,
      fetchedAt: entry.fetchedAt,
      etag: entry.etag,
      headers,
    });
  };

  const cachedOp =
    (
      operation: string,
      policy: CachePolicy,
      buildParams?: (params: Record<string, string>, url: URL) => Record<string, unknown>,
    ) =>
    async (request: Request, pathParams: Record<string, string>, url: URL): Promise<Response> => {
      const execParams = buildParams ? buildParams(pathParams, url) : parseQueryParams(url);
      return runCached(request, url, policy, async (session) => {
        const result = await executor.execute({
          operation,
          params: execParams,
          ...(session ? { credentials: toSiteCredentials(session) } : {}),
          ...(session?.proxy ? { proxy: session.proxy } : {}),
          signal: request.signal,
        });
        return { data: result.data, durationMs: result.durationMs };
      });
    };

  const authOp =
    (
      operation: string,
      options: {
        status?: number;
        body?: boolean;
        injectMailboxUrn?: boolean;
        buildParams?: (
          pathParams: Record<string, string>,
          url: URL,
          body: Record<string, unknown>,
          session: UserSession,
        ) => Record<string, unknown>;
      } = {},
    ) =>
    async (request: Request, pathParams: Record<string, string>, url: URL): Promise<Response> => {
      const { session } = await requireSession(request);
      const body = options.body ? await readJsonBody(request, false) : {};
      const execParams = options.buildParams
        ? options.buildParams(pathParams, url, body, session)
        : { ...parseQueryParams(url), ...body };

      if (options.injectMailboxUrn && session.mailboxUrn && !execParams.mailbox_urn) {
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

  const router = new Router();

  // --- System ---
  router.get("/healthz", () => jsonRaw({ status: "ok" }, 200, { "Cache-Control": "no-store" }));

  router.get("/v1/status", () =>
    jsonEnvelope(
      {
        pool: pool.health(),
        cache: cache.stats(),
        operations: executor.operations().length,
      },
      { fetchedAt: now(), headers: { "Cache-Control": "no-store" } },
    ),
  );

  router.get("/v1/openapi.json", (_request, _params, url) =>
    jsonRaw(buildOpenApiSpec({ serverUrl: url.origin }), 200, {
      "Cache-Control": "public, max-age=300",
    }),
  );

  router.get("/v1/media", async (request, _params, url) => {
    const rawUrl = url.searchParams.get("url") ?? "";
    const expRaw = url.searchParams.get("exp") ?? "";
    const sig = url.searchParams.get("sig") ?? "";
    const exp = /^\d+$/.test(expRaw) ? Number.parseInt(expRaw, 10) : NaN;

    if (!rawUrl || !sig || !Number.isInteger(exp)) {
      throw new LinkError("invalid_signature", "missing or invalid media signature parameters", {
        status: 403,
      });
    }

    const valid = await mediaSigner.verify(rawUrl, exp, sig);
    if (!valid) {
      throw new LinkError("invalid_signature", "media signature is invalid or expired", {
        status: 403,
      });
    }

    const media = await mediaRelay.fetch(rawUrl, request.signal);
    const bodyCopy = new Uint8Array(media.body.byteLength);
    bodyCopy.set(media.body);

    return new Response(bodyCopy.buffer, {
      status: 200,
      headers: {
        "Content-Type": media.contentType,
        "Cache-Control": "public, max-age=3600",
      },
    });
  });

  // --- Auth & Account ---
  router.post("/v1/auth/login", async (request, _params, url) => {
    const body = await readJsonBody(request, true);
    const username = requireString(body, "username");
    const password = requireString(body, "password");
    const proxy = optionalString(body, "proxy");
    const userAgent = optionalString(body, "user_agent");
    const ttlSeconds = optionalTtlSeconds(body);

    const loginResult = await executor.login(
      {
        username,
        password,
        ...(proxy ? { proxy } : {}),
        ...(userAgent ? { userAgent } : {}),
      },
      request.signal,
    );

    const creds: UserCredentials = {
      ...loginResult.credentials,
      ...(proxy ? { proxy } : {}),
      ...(userAgent ? { userAgent } : {}),
    };
    return issueSessionResponse(request, url, creds, loginResult.account, ttlSeconds);
  });

  router.post("/v1/auth/sessions", async (request, _params, url) => {
    const body = await readJsonBody(request, true);
    const ttlSeconds = optionalTtlSeconds(body);
    const proxy = optionalString(body, "proxy");
    const userAgent = optionalString(body, "user_agent");
    const liAt = optionalString(body, "li_at");
    const jsessionid = optionalString(body, "jsessionid");

    if (liAt || jsessionid) {
      if (!liAt || !jsessionid) {
        throw new LinkError("invalid_parameter", "both li_at and jsessionid are required");
      }
      const bcookie = optionalString(body, "bcookie");
      const bscookie = optionalString(body, "bscookie");
      const siteCreds: SiteCredentials = {
        liAt,
        jsessionid,
        ...(bcookie ? { bcookie } : {}),
        ...(bscookie ? { bscookie } : {}),
        ...(userAgent ? { userAgent } : {}),
      };
      const account = await executor.validateSession(siteCreds, proxy, request.signal);
      const userCreds: UserCredentials = {
        ...siteCreds,
        ...(proxy ? { proxy } : {}),
      };
      return issueSessionResponse(request, url, userCreds, account, ttlSeconds);
    }

    const username = requireString(body, "username");
    const password = requireString(body, "password");
    const loginResult = await executor.login(
      {
        username,
        password,
        ...(proxy ? { proxy } : {}),
        ...(userAgent ? { userAgent } : {}),
      },
      request.signal,
    );
    const userCreds: UserCredentials = {
      ...loginResult.credentials,
      ...(proxy ? { proxy } : {}),
      ...(userAgent ? { userAgent } : {}),
    };
    return issueSessionResponse(request, url, userCreds, loginResult.account, ttlSeconds);
  });

  router.get("/v1/auth/session", async (request) => {
    const { session } = await requireSession(request);
    return jsonEnvelope(
      {
        authenticated: true,
        token_type: "Bearer",
        issued_at: new Date(session.issuedAt).toISOString(),
        expires_at: new Date(session.expiresAt).toISOString(),
        mailbox_urn: session.mailboxUrn,
        account: session.account,
      },
      { fetchedAt: now(), headers: { "Cache-Control": "no-store" } },
    );
  });

  router.delete("/v1/auth/session", async (request, _params, url) => {
    const { token } = await requireSession(request);
    await sessions.revoke(token);
    return jsonEnvelope(
      { revoked: true },
      {
        fetchedAt: now(),
        headers: {
          "Cache-Control": "no-store",
          "Set-Cookie": buildClearSessionCookie(isSecureRequest(request, url)),
        },
      },
    );
  });

  router.get("/v1/me", authOp("auth.me"));
  router.get("/v1/me/settings", authOp("account.settings"));
  router.get("/v1/me/alerts", authOp("account.alerts"));

  // --- Profiles ---
  router.get("/v1/profiles/{slug}", async (request, pathParams, url) => {
    const slug = pathParams.slug ?? "";
    const includes = parseIncludeList(url.searchParams.get("include"));
    const query = parseQueryParams(url, ["include"]);

    return runCached(request, url, { ttlMs: 5 * MINUTE, staleGraceMs: 15 * MINUTE }, async (session) => {
      const execOpts = (operation: string, params: Record<string, unknown>) => ({
        operation,
        params,
        ...(session ? { credentials: toSiteCredentials(session) } : {}),
        ...(session?.proxy ? { proxy: session.proxy } : {}),
        signal: request.signal,
      });

      const basePromise = executor.execute(execOpts("profile.get", { ...query, slug }));
      const includePromises = includes.map(async (key) => {
        const opName = PROFILE_INCLUDES[key]!;
        const res = await executor.execute(execOpts(opName, { slug }));
        return { key, data: res.data, durationMs: res.durationMs };
      });

      const [baseResult, ...includeResults] = await Promise.all([basePromise, ...includePromises]);
      const durationMs = Math.max(
        baseResult.durationMs,
        ...includeResults.map((item) => item.durationMs),
      );

      if (includeResults.length === 0) {
        return { data: baseResult.data, durationMs };
      }

      const merged: Record<string, unknown> = isRecord(baseResult.data)
        ? { ...baseResult.data }
        : { profile: baseResult.data };
      for (const item of includeResults) {
        merged[item.key] = item.data;
      }
      return { data: merged, durationMs };
    });
  });

  router.get(
    "/v1/profiles/{slug}/sections/{section}",
    cachedOp("profile.details", { ttlMs: 5 * MINUTE, staleGraceMs: 15 * MINUTE }, (p, url) => ({
      ...parseQueryParams(url),
      slug: p.slug,
      section: p.section,
    })),
  );
  router.get(
    "/v1/profiles/{slug}/contact",
    cachedOp("profile.contact", { ttlMs: 5 * MINUTE, staleGraceMs: 15 * MINUTE }, (p, url) => ({
      ...parseQueryParams(url),
      slug: p.slug,
    })),
  );
  router.get(
    "/v1/profiles/{slug}/network",
    cachedOp("profile.network_info", { ttlMs: 5 * MINUTE, staleGraceMs: 15 * MINUTE }, (p, url) => ({
      ...parseQueryParams(url),
      slug: p.slug,
    })),
  );
  router.get(
    "/v1/profiles/{slug}/skills",
    cachedOp("profile.skills", { ttlMs: 10 * MINUTE, staleGraceMs: 30 * MINUTE }, (p, url) => ({
      ...parseQueryParams(url),
      slug: p.slug,
    })),
  );
  router.get(
    "/v1/profiles/{slug}/posts",
    cachedOp("profile.posts", { ttlMs: 3 * MINUTE, staleGraceMs: 10 * MINUTE }, (p, url) => ({
      ...parseQueryParams(url),
      slug: p.slug,
    })),
  );
  router.post(
    "/v1/profiles/{urn}/follow",
    authOp("network.follow", {
      buildParams: (p, url) => ({ ...parseQueryParams(url), profile_urn: p.urn }),
    }),
  );
  router.delete(
    "/v1/profiles/{urn}/follow",
    authOp("network.unfollow", {
      buildParams: (p, url) => ({ ...parseQueryParams(url), profile_urn: p.urn }),
    }),
  );

  // --- Companies & Schools ---
  router.get(
    "/v1/companies/{slug}",
    cachedOp("company.get", { ttlMs: 10 * MINUTE, staleGraceMs: 30 * MINUTE }, (p, url) => ({
      ...parseQueryParams(url),
      slug: p.slug,
    })),
  );
  router.get(
    "/v1/companies/{id}/jobs",
    cachedOp("company.jobs", { ttlMs: 5 * MINUTE, staleGraceMs: 15 * MINUTE }, (p, url) => ({
      ...parseQueryParams(url),
      id: p.id,
      company_id: p.id,
    })),
  );
  router.get(
    "/v1/companies/{id}/people",
    cachedOp("company.people", { ttlMs: 5 * MINUTE, staleGraceMs: 15 * MINUTE }, (p, url) => ({
      ...parseQueryParams(url),
      id: p.id,
      company_id: p.id,
    })),
  );
  router.get(
    "/v1/companies/{slug}/posts",
    cachedOp("company.posts", { ttlMs: 3 * MINUTE, staleGraceMs: 10 * MINUTE }, (p, url) => ({
      ...parseQueryParams(url),
      slug: p.slug,
    })),
  );
  router.post(
    "/v1/companies/{id}/follow",
    authOp("company.follow", {
      buildParams: (p, url) => ({ ...parseQueryParams(url), id: p.id, company_id: p.id }),
    }),
  );
  router.delete(
    "/v1/companies/{id}/follow",
    authOp("company.unfollow", {
      buildParams: (p, url) => ({ ...parseQueryParams(url), id: p.id, company_id: p.id }),
    }),
  );
  router.get(
    "/v1/schools/{slug}",
    cachedOp("school.get", { ttlMs: 10 * MINUTE, staleGraceMs: 30 * MINUTE }, (p, url) => ({
      ...parseQueryParams(url),
      slug: p.slug,
    })),
  );

  // --- Jobs ---
  router.get("/v1/jobs", cachedOp("jobs.search", { ttlMs: 3 * MINUTE, staleGraceMs: 10 * MINUTE }));
  router.get("/v1/jobs/recommended", authOp("jobs.recommended"));
  router.get(
    "/v1/jobs/saved",
    authOp("jobs.tracker", {
      buildParams: (_p, url) => ({ ...parseQueryParams(url), stage: "saved" }),
    }),
  );
  router.get(
    "/v1/jobs/applied",
    authOp("jobs.tracker", {
      buildParams: (_p, url) => ({ ...parseQueryParams(url), stage: "applied" }),
    }),
  );
  router.get("/v1/jobs/tracker", authOp("jobs.tracker"));
  router.get("/v1/jobs/preferences", authOp("jobs.preferences"));
  router.get(
    "/v1/jobs/locations",
    cachedOp("jobs.locations", { ttlMs: 10 * MINUTE, staleGraceMs: 30 * MINUTE }),
  );
  router.get(
    "/v1/jobs/companies",
    cachedOp("jobs.companies", { ttlMs: 10 * MINUTE, staleGraceMs: 30 * MINUTE }),
  );
  router.get("/v1/jobs/{id}", async (request, pathParams, url) => {
    const query = parseQueryParams(url);
    const id = pathParams.id ?? "";
    return runCached(request, url, { ttlMs: 5 * MINUTE, staleGraceMs: 15 * MINUTE }, async (session) => {
      const baseExec = {
        params: { ...query, id },
        ...(session ? { credentials: toSiteCredentials(session) } : {}),
        ...(session?.proxy ? { proxy: session.proxy } : {}),
        signal: request.signal,
      };
      try {
        const res = await executor.execute({ ...baseExec, operation: "jobs.detail" });
        return { data: res.data, durationMs: res.durationMs };
      } catch (err) {
        const linkErr = toLinkError(err);
        if (linkErr.code !== "no_available_session") throw linkErr;
        const fallback = await executor.execute({ operation: "jobs.get", params: { ...query, id }, signal: request.signal });
        return { data: fallback.data, durationMs: fallback.durationMs };
      }
    });
  });
  router.post(
    "/v1/jobs/{id}/saved",
    authOp("jobs.save", {
      buildParams: (p, url) => ({ ...parseQueryParams(url), id: p.id }),
    }),
  );
  router.delete(
    "/v1/jobs/{id}/saved",
    authOp("jobs.unsave", {
      buildParams: (p, url) => ({ ...parseQueryParams(url), id: p.id }),
    }),
  );

  // --- Feed & Posts ---
  router.get("/v1/feed", authOp("feed.list"));
  router.post("/v1/posts", authOp("post.create", { status: 201, body: true }));
  router.get(
    "/v1/posts/{id}",
    cachedOp("post.get", { ttlMs: 3 * MINUTE, staleGraceMs: 10 * MINUTE }, (p, url) => ({
      ...parseQueryParams(url),
      id: p.id,
    })),
  );
  router.delete(
    "/v1/posts/{id}",
    authOp("post.delete", {
      buildParams: (p, url) => ({ ...parseQueryParams(url), id: p.id }),
    }),
  );
  router.get(
    "/v1/posts/{id}/comments",
    cachedOp("post.comments", { ttlMs: 2 * MINUTE, staleGraceMs: 5 * MINUTE }, (p, url) => ({
      ...parseQueryParams(url),
      id: p.id,
    })),
  );
  router.post(
    "/v1/posts/{id}/comments",
    authOp("post.comment", {
      status: 201,
      body: true,
      buildParams: (p, url, body) => ({ ...parseQueryParams(url), ...body, id: p.id }),
    }),
  );
  router.get(
    "/v1/posts/{id}/reactions",
    cachedOp("post.reactions", { ttlMs: 2 * MINUTE, staleGraceMs: 5 * MINUTE }, (p, url) => ({
      ...parseQueryParams(url),
      id: p.id,
    })),
  );
  router.post(
    "/v1/posts/{id}/reactions",
    authOp("post.react", {
      body: true,
      buildParams: (p, url, body) => ({ ...parseQueryParams(url), ...body, id: p.id }),
    }),
  );
  router.delete(
    "/v1/posts/{id}/reactions",
    authOp("post.unreact", {
      buildParams: (p, url) => ({ ...parseQueryParams(url), id: p.id }),
    }),
  );

  // --- Search ---
  router.get("/v1/search/{vertical}", async (request, pathParams, url) => {
    const vertical = (pathParams.vertical ?? "").toLowerCase();
    if (!SEARCH_VERTICALS.has(vertical)) {
      throw new LinkError(
        "invalid_vertical",
        `invalid search vertical "${vertical}" (allowed: ${Array.from(SEARCH_VERTICALS).join(", ")})`,
      );
    }
    const query = parseQueryParams(url);
    return runCached(request, url, { ttlMs: 3 * MINUTE, staleGraceMs: 10 * MINUTE }, async (session) => {
      const res = await executor.execute({
        operation: `search.${vertical}`,
        params: query,
        ...(session ? { credentials: toSiteCredentials(session) } : {}),
        ...(session?.proxy ? { proxy: session.proxy } : {}),
        signal: request.signal,
      });
      return { data: res.data, durationMs: res.durationMs };
    });
  });

  // --- Notifications, Network & Messaging ---
  router.get("/v1/notifications", authOp("notifications.list"));
  router.get("/v1/notifications/badge", authOp("notifications.badge"));
  router.post(
    "/v1/notifications/{urn}/read",
    authOp("notifications.mark_read", {
      buildParams: (p, url) => ({ ...parseQueryParams(url), urn: p.urn }),
    }),
  );
  router.get("/v1/network/connections", authOp("network.connections"));
  router.delete(
    "/v1/network/connections/{urn}",
    authOp("network.connection_remove", {
      buildParams: (p, url) => ({ ...parseQueryParams(url), profile_urn: p.urn, urn: p.urn }),
    }),
  );
  router.get("/v1/network/invitations", authOp("network.invitations"));
  router.post("/v1/network/invitations", authOp("network.invite", { status: 201, body: true }));
  router.post(
    "/v1/network/invitations/{id}/respond",
    authOp("network.invitation_respond", {
      body: true,
      buildParams: (p, url, body) => ({ ...parseQueryParams(url), ...body, id: p.id }),
    }),
  );
  router.get(
    "/v1/messaging/conversations",
    authOp("messaging.conversations", { injectMailboxUrn: true }),
  );
  router.get(
    "/v1/messaging/conversations/{urn}/messages",
    authOp("messaging.messages", {
      buildParams: (p, url) => ({ ...parseQueryParams(url), conversation_urn: p.urn }),
    }),
  );
  router.post(
    "/v1/messaging/conversations/{urn}/messages",
    authOp("messaging.send", {
      status: 201,
      body: true,
      injectMailboxUrn: true,
      buildParams: (p, url, body) => ({ ...parseQueryParams(url), ...body, conversation_urn: p.urn }),
    }),
  );
  router.post(
    "/v1/messaging/conversations",
    authOp("messaging.create_conversation", {
      status: 201,
      body: true,
      injectMailboxUrn: true,
    }),
  );
  router.get(
    "/v1/messaging/conversations/{urn}/seen-receipts",
    authOp("messaging.seen_receipts", {
      buildParams: (p, url) => ({ ...parseQueryParams(url), conversation_urn: p.urn }),
    }),
  );
  router.get("/v1/messaging/counts", authOp("messaging.mailbox_counts", { injectMailboxUrn: true }));
  router.get("/v1/messaging/settings", authOp("messaging.settings"));
  router.get("/v1/messaging/away", authOp("messaging.away_status"));
  router.post("/v1/messaging/presence", authOp("messaging.presence", { body: true }));
  router.post("/v1/messaging/seen", authOp("messaging.seen", { body: true }));

  const finalize = (
    request: Request,
    response: Response,
    rateHeaders?: Record<string, string>,
  ): Response => {
    const headers = new Headers(response.headers);
    if (rateHeaders) {
      for (const [k, v] of Object.entries(rateHeaders)) {
        headers.set(k, v);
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

    async fetch(request: Request): Promise<Response> {
      if (request.method.toUpperCase() === "OPTIONS") {
        return handlePreflight(request, config.corsOrigins);
      }

      const url = new URL(request.url);
      let rateHeaders: Record<string, string> | undefined;

      try {
        if (url.pathname !== "/healthz") {
          const rl = await rateLimiter.allow(clientIp(request));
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

        const lookup = router.lookup(request.method, url.pathname);
        if (!lookup.match) {
          if (lookup.allowedMethods.length > 0) {
            const allowHeader = [...new Set([...lookup.allowedMethods, "OPTIONS"])].join(", ");
            const err = new LinkError("invalid_request", `method ${request.method} not allowed`, {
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

        const response = await lookup.match.handler(request, lookup.match.params, url);
        return finalize(request, response, rateHeaders);
      } catch (err) {
        return finalize(request, problemResponse(toLinkError(err)), rateHeaders);
      }
    },
  };
}
