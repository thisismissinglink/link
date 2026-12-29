import type { UserCredentials } from "../../core/user-sessions.js";
import { LinkError } from "../../errors.js";
import type { SiteCredentials } from "../../site/contracts.js";
import type { AppContext } from "../execution.js";
import {
  buildClearSessionCookies,
  clientIp,
  jsonEnvelope,
  problemResponse,
  readJsonBody,
} from "../response.js";
import type { Router } from "../router.js";
import {
  isSecureRequest,
  optionalString,
  optionalTtlSeconds,
  requireString,
} from "../validation.js";

async function enforceAuthRateLimit(request: Request, ctx: AppContext): Promise<Response | null> {
  const rl = await ctx.authRateLimiter.allow(clientIp(request, ctx.trustProxy));
  if (rl.allowed) return null;

  const err = new LinkError("rate_limited", "authentication rate limit exceeded", {
    status: 429,
    retryAfter: rl.retryAfterSeconds,
  });
  return problemResponse(err, {
    "X-RateLimit-Limit": String(rl.limit),
    "X-RateLimit-Remaining": String(rl.remaining),
  });
}

function requireUsername(body: Record<string, unknown>): string {
  const username = optionalString(body, "username") ?? optionalString(body, "email");
  if (!username) {
    throw new LinkError("invalid_parameter", "username is required");
  }
  return username;
}

export function registerAuthRoutes(router: Router, ctx: AppContext): void {
  router.post("/v1/auth/login", async (request, _params, url) => {
    const limited = await enforceAuthRateLimit(request, ctx);
    if (limited) return limited;

    const body = await readJsonBody(request, true, { requireJsonContentType: true });
    const username = requireUsername(body);
    const password = requireString(body, "password");
    const proxy = optionalString(body, "proxy");
    const userAgent = optionalString(body, "user_agent");
    const ttlSeconds = optionalTtlSeconds(body);

    const loginResult = await ctx.executor.login(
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
    return ctx.issueSessionResponse(request, url, creds, loginResult.account, ttlSeconds);
  });

  router.post("/v1/auth/sessions", async (request, _params, url) => {
    const limited = await enforceAuthRateLimit(request, ctx);
    if (limited) return limited;

    const body = await readJsonBody(request, true, { requireJsonContentType: true });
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
      const account = await ctx.executor.validateSession(siteCreds, proxy, request.signal);
      const userCreds: UserCredentials = {
        ...siteCreds,
        ...(proxy ? { proxy } : {}),
      };
      return ctx.issueSessionResponse(request, url, userCreds, account, ttlSeconds);
    }

    const username = requireUsername(body);
    const password = requireString(body, "password");
    const loginResult = await ctx.executor.login(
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
    return ctx.issueSessionResponse(request, url, userCreds, loginResult.account, ttlSeconds);
  });

  router.get("/v1/auth/session", async (request) => {
    const { session } = await ctx.requireSession(request);
    return jsonEnvelope(
      {
        authenticated: true,
        token_type: "Bearer",
        issued_at: new Date(session.issuedAt).toISOString(),
        expires_at: new Date(session.expiresAt).toISOString(),
        mailbox_urn: session.mailboxUrn,
        account: session.account,
      },
      { fetchedAt: ctx.now(), headers: { "Cache-Control": "no-store" } },
    );
  });

  router.delete("/v1/auth/session", async (request, _params, url) => {
    const { token } = await ctx.requireSession(request);
    await ctx.userSessions.revoke(token);

    const headers = new Headers({ "Cache-Control": "no-store" });
    for (const cookie of buildClearSessionCookies(isSecureRequest(request, url, ctx.trustProxy))) {
      headers.append("Set-Cookie", cookie);
    }

    return jsonEnvelope(
      { revoked: true },
      {
        fetchedAt: ctx.now(),
        headers,
      },
    );
  });

  router.get("/v1/me", ctx.authOp("auth.me"));
  router.get("/v1/me/settings", ctx.authOp("account.settings"));
  router.get("/v1/me/alerts", ctx.authOp("account.alerts"));
}
