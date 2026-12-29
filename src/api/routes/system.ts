import { LinkError } from "../../errors.js";
import type { AppContext } from "../execution.js";
import { buildOpenApiSpec } from "../openapi.js";
import { jsonEnvelope, jsonRaw } from "../response.js";
import type { Router } from "../router.js";

const MAX_MEDIA_CACHE_SECONDS = 3600;

export function registerSystemRoutes(router: Router, ctx: AppContext): void {
  router.get("/healthz", () => jsonRaw({ status: "ok" }, 200, { "Cache-Control": "no-store" }));

  router.get("/v1/status", () =>
    jsonEnvelope(
      {
        pool: ctx.pool.health(),
        cache: ctx.cache.stats(),
        operations: ctx.executor.operations().length,
        ephemeral_secrets: {
          session: ctx.userSessions.ephemeralSecret,
          media: ctx.mediaSigner.ephemeralSecret,
        },
      },
      { fetchedAt: ctx.now(), headers: { "Cache-Control": "no-store" } },
    ),
  );

  router.get("/v1/openapi.json", (_request, _params, url) =>
    jsonRaw(buildOpenApiSpec({ serverUrl: url.origin, version: ctx.version }), 200, {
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

    const valid = await ctx.mediaSigner.verify(rawUrl, exp, sig);
    if (!valid) {
      throw new LinkError("invalid_signature", "media signature is invalid or expired", {
        status: 403,
      });
    }

    const media = await ctx.mediaRelay.fetch(rawUrl, request.signal);
    const bodyCopy = new Uint8Array(media.body.byteLength);
    bodyCopy.set(media.body);

    const remainingExpSeconds = exp - Math.floor(ctx.now() / 1000);
    const maxAge = Math.min(MAX_MEDIA_CACHE_SECONDS, Math.max(0, remainingExpSeconds));

    const headers = new Headers({
      "Content-Type": media.contentType,
      "Cache-Control": `public, max-age=${maxAge}`,
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox",
    });

    if (
      media.contentType === "application/pdf" ||
      media.contentType === "application/octet-stream"
    ) {
      headers.set("Content-Disposition", "attachment");
    }

    return new Response(bodyCopy.buffer, { status: 200, headers });
  });
}
