import type { AppContext } from "../execution.js";
import { parseQueryParams } from "../response.js";
import type { Router } from "../router.js";

const MINUTE = 60_000;

export function registerOrgRoutes(router: Router, ctx: AppContext): void {
  router.get(
    "/v1/companies/{slug}",
    ctx.cachedOp("company.get", { ttlMs: 10 * MINUTE, staleGraceMs: 30 * MINUTE }, {
      allowedQueryParams: [],
      buildParams: (p) => ({ slug: p.slug }),
    }),
  );

  router.get(
    "/v1/companies/{id}/jobs",
    ctx.cachedOp("company.jobs", { ttlMs: 5 * MINUTE, staleGraceMs: 15 * MINUTE }, {
      allowedQueryParams: ["count", "start"],
      buildParams: (p, query) => ({ ...query, id: p.id, company_id: p.id }),
    }),
  );

  router.get(
    "/v1/companies/{id}/people",
    ctx.cachedOp("company.people", { ttlMs: 5 * MINUTE, staleGraceMs: 15 * MINUTE }, {
      allowedQueryParams: ["q", "count", "start"],
      buildParams: (p, query) => ({ ...query, id: p.id, company_id: p.id }),
    }),
  );

  router.get(
    "/v1/companies/{slug}/posts",
    ctx.cachedOp("company.posts", { ttlMs: 3 * MINUTE, staleGraceMs: 10 * MINUTE }, {
      allowedQueryParams: ["count", "start"],
      buildParams: (p, query) => ({ ...query, slug: p.slug }),
    }),
  );

  router.post(
    "/v1/companies/{id}/follow",
    ctx.authOp("company.follow", {
      buildParams: (p) => ({ id: p.id, company_id: p.id }),
    }),
  );

  router.delete(
    "/v1/companies/{id}/follow",
    ctx.authOp("company.unfollow", {
      buildParams: (p, url) => ({ ...parseQueryParams(url), id: p.id, company_id: p.id }),
    }),
  );

  router.get(
    "/v1/schools/{slug}",
    ctx.cachedOp("school.get", { ttlMs: 10 * MINUTE, staleGraceMs: 30 * MINUTE }, {
      allowedQueryParams: [],
      buildParams: (p) => ({ slug: p.slug }),
    }),
  );
}
