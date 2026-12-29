import { LinkError } from "../../errors.js";
import { type AppContext, parseAllowedQueryParams } from "../execution.js";
import type { Router } from "../router.js";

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

export function registerSearchRoutes(router: Router, ctx: AppContext): void {
  router.get("/v1/search/{vertical}", async (request, pathParams, url) => {
    const vertical = (pathParams.vertical ?? "").toLowerCase();
    if (!SEARCH_VERTICALS.has(vertical)) {
      throw new LinkError(
        "invalid_vertical",
        `invalid search vertical "${vertical}" (allowed: ${Array.from(SEARCH_VERTICALS).join(", ")})`,
      );
    }

    const allowedQueryParams =
      vertical === "people"
        ? ["q", "count", "start", "current_company_id", "geo_id"]
        : ["q", "count", "start"];
    const query = parseAllowedQueryParams(url, allowedQueryParams);

    return ctx.runCached(
      request,
      url,
      { ttlMs: 3 * MINUTE, staleGraceMs: 10 * MINUTE },
      async (session) => {
        const res = await ctx.executor.execute({
          operation: `search.${vertical}`,
          params: query,
          ...(session ? { credentials: ctx.toSiteCredentials(session) } : {}),
          ...(session?.proxy ? { proxy: session.proxy } : {}),
          signal: request.signal,
        });
        return { data: res.data, durationMs: res.durationMs };
      },
      { allowedQueryParams },
    );
  });
}
