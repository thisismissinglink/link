import { type AppContext, parseAllowedQueryParams } from "../execution.js";
import { parseQueryParams } from "../response.js";
import type { Router } from "../router.js";
import { PROFILE_INCLUDES, isRecord, parseIncludeList } from "../validation.js";

const MINUTE = 60_000;
const PAGINATED_INCLUDES = new Set(["posts", "skills"]);

function resolveProfileSlug(data: unknown, fallback: string): string {
  if (!isRecord(data)) return fallback;
  const publicId = data.public_identifier;
  if (typeof publicId === "string" && publicId.trim().length > 0) {
    return publicId.trim();
  }
  const slug = data.slug;
  if (typeof slug === "string" && slug.trim().length > 0) {
    return slug.trim();
  }
  return fallback;
}

export function registerProfileRoutes(router: Router, ctx: AppContext): void {
  router.get("/v1/profiles/{slug}", async (request, pathParams, url) => {
    const slug = pathParams.slug ?? "";
    const includes = parseIncludeList(url.searchParams.get("include"));

    const cacheUrl = new URL(url.toString());
    if (includes.length > 0) {
      cacheUrl.searchParams.set("include", includes.join(","));
    } else {
      cacheUrl.searchParams.delete("include");
    }

    const hasPaginatedInclude = includes.some((key) => PAGINATED_INCLUDES.has(key));
    const allowedQueryParams = hasPaginatedInclude
      ? ["include", "count", "start"]
      : ["include"];
    const paginationQuery = hasPaginatedInclude
      ? parseAllowedQueryParams(url, ["count", "start"])
      : {};

    return ctx.runCached(
      request,
      cacheUrl,
      { ttlMs: 5 * MINUTE, staleGraceMs: 15 * MINUTE },
      async (session) => {
        const execOpts = (operation: string, params: Record<string, unknown>) => ({
          operation,
          params,
          ...(session ? { credentials: ctx.toSiteCredentials(session) } : {}),
          ...(session?.proxy ? { proxy: session.proxy } : {}),
          signal: request.signal,
        });

        const runInclude = async (key: string, targetSlug: string) => {
          const opName = PROFILE_INCLUDES[key];
          if (!opName) {
            throw new Error(`Unexpected include key: ${key}`);
          }
          const params = PAGINATED_INCLUDES.has(key)
            ? { ...paginationQuery, slug: targetSlug }
            : { slug: targetSlug };
          const res = await ctx.executor.execute(execOpts(opName, params));
          return { key, data: res.data, durationMs: res.durationMs };
        };

        const isUrn = slug.startsWith("urn:li:fsd_profile:");
        let baseResult: { data: unknown; durationMs: number };
        let includeResults: Array<{ key: string; data: unknown; durationMs: number }>;
        let durationMs: number;

        if (isUrn && includes.length > 0) {
          baseResult = await ctx.executor.execute(execOpts("profile.get", { slug }));
          const targetSlug = resolveProfileSlug(baseResult.data, slug);
          includeResults = await Promise.all(includes.map((key) => runInclude(key, targetSlug)));
          durationMs =
            baseResult.durationMs +
            Math.max(0, ...includeResults.map((item) => item.durationMs));
        } else {
          const basePromise = ctx.executor.execute(execOpts("profile.get", { slug }));
          const includePromises = includes.map((key) => runInclude(key, slug));
          [baseResult, ...includeResults] = await Promise.all([basePromise, ...includePromises]);
          durationMs = Math.max(
            baseResult.durationMs,
            ...includeResults.map((item) => item.durationMs),
          );
        }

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
      },
      { allowedQueryParams },
    );
  });

  router.get(
    "/v1/profiles/{slug}/sections/{section}",
    ctx.cachedOp("profile.details", { ttlMs: 5 * MINUTE, staleGraceMs: 15 * MINUTE }, {
      allowedQueryParams: [],
      buildParams: (p) => ({ slug: p.slug, section: p.section }),
    }),
  );

  router.get(
    "/v1/profiles/{slug}/contact",
    ctx.cachedOp("profile.contact", { ttlMs: 5 * MINUTE, staleGraceMs: 15 * MINUTE }, {
      allowedQueryParams: [],
      buildParams: (p) => ({ slug: p.slug }),
    }),
  );

  router.get(
    "/v1/profiles/{slug}/network",
    ctx.cachedOp("profile.network_info", { ttlMs: 5 * MINUTE, staleGraceMs: 15 * MINUTE }, {
      allowedQueryParams: [],
      buildParams: (p) => ({ slug: p.slug }),
    }),
  );

  router.get(
    "/v1/profiles/{slug}/skills",
    ctx.cachedOp("profile.skills", { ttlMs: 10 * MINUTE, staleGraceMs: 30 * MINUTE }, {
      allowedQueryParams: ["count", "start"],
      buildParams: (p, query) => ({ ...query, slug: p.slug }),
    }),
  );

  router.get(
    "/v1/profiles/{slug}/posts",
    ctx.cachedOp("profile.posts", { ttlMs: 3 * MINUTE, staleGraceMs: 10 * MINUTE }, {
      allowedQueryParams: ["count", "start"],
      buildParams: (p, query) => ({ ...query, slug: p.slug }),
    }),
  );

  router.post(
    "/v1/profiles/{urn}/follow",
    ctx.authOp("network.follow", {
      buildParams: (p) => ({ profile_urn: p.urn }),
    }),
  );

  router.delete(
    "/v1/profiles/{urn}/follow",
    ctx.authOp("network.unfollow", {
      buildParams: (p, url) => ({ ...parseQueryParams(url), profile_urn: p.urn }),
    }),
  );
}
