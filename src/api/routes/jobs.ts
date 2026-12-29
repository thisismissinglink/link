import { toLinkError } from "../../errors.js";
import type { AppContext } from "../execution.js";
import { parseQueryParams } from "../response.js";
import type { Router } from "../router.js";

const MINUTE = 60_000;
const GUEST_FALLBACK_ERROR_CODES = new Set([
  "no_available_session",
  "auth_required",
  "rate_limited",
]);

export function registerJobRoutes(router: Router, ctx: AppContext): void {
  router.get(
    "/v1/jobs",
    ctx.cachedOp("jobs.search", { ttlMs: 3 * MINUTE, staleGraceMs: 10 * MINUTE }, {
      allowedQueryParams: [
        "q",
        "location",
        "geo_id",
        "workplace",
        "experience",
        "employment_type",
        "posted_within",
        "count",
        "start",
      ],
    }),
  );

  router.get("/v1/jobs/recommended", ctx.authOp("jobs.recommended"));

  router.get(
    "/v1/jobs/saved",
    ctx.authOp("jobs.tracker", {
      buildParams: (_p, url) => ({ ...parseQueryParams(url), stage: "saved" }),
    }),
  );

  router.get(
    "/v1/jobs/applied",
    ctx.authOp("jobs.tracker", {
      buildParams: (_p, url) => ({ ...parseQueryParams(url), stage: "applied" }),
    }),
  );

  router.get("/v1/jobs/tracker", ctx.authOp("jobs.tracker"));
  router.get("/v1/jobs/preferences", ctx.authOp("jobs.preferences"));

  router.get(
    "/v1/jobs/locations",
    ctx.cachedOp("jobs.locations", { ttlMs: 10 * MINUTE, staleGraceMs: 30 * MINUTE }, {
      allowedQueryParams: ["q"],
    }),
  );

  router.get(
    "/v1/jobs/companies",
    ctx.cachedOp("jobs.companies", { ttlMs: 10 * MINUTE, staleGraceMs: 30 * MINUTE }, {
      allowedQueryParams: ["q"],
    }),
  );

  router.get("/v1/jobs/{id}", async (request, pathParams, url) => {
    const id = pathParams.id ?? "";
    return ctx.runCached(
      request,
      url,
      { ttlMs: 5 * MINUTE, staleGraceMs: 15 * MINUTE },
      async (session) => {
        const baseExec = {
          params: { id },
          ...(session ? { credentials: ctx.toSiteCredentials(session) } : {}),
          ...(session?.proxy ? { proxy: session.proxy } : {}),
          signal: request.signal,
        };
        try {
          const res = await ctx.executor.execute({ ...baseExec, operation: "jobs.detail" });
          return { data: res.data, durationMs: res.durationMs };
        } catch (err) {
          const linkErr = toLinkError(err);
          if (session || !GUEST_FALLBACK_ERROR_CODES.has(linkErr.code)) {
            throw linkErr;
          }
          const fallback = await ctx.executor.execute({
            operation: "jobs.get",
            params: { id },
            signal: request.signal,
          });
          return { data: fallback.data, durationMs: fallback.durationMs };
        }
      },
      { allowedQueryParams: [] },
    );
  });

  router.post(
    "/v1/jobs/{id}/saved",
    ctx.authOp("jobs.save", {
      buildParams: (p) => ({ id: p.id }),
    }),
  );

  router.delete(
    "/v1/jobs/{id}/saved",
    ctx.authOp("jobs.unsave", {
      buildParams: (p, url) => ({ ...parseQueryParams(url), id: p.id }),
    }),
  );
}
