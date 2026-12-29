import type { AppContext } from "../execution.js";
import { parseQueryParams } from "../response.js";
import type { Router } from "../router.js";

const MINUTE = 60_000;

export function registerPostRoutes(router: Router, ctx: AppContext): void {
  router.get("/v1/feed", ctx.authOp("feed.list"));

  router.post(
    "/v1/posts",
    ctx.authOp("post.create", {
      status: 201,
      body: true,
      requireBody: true,
    }),
  );

  router.get(
    "/v1/posts/{id}",
    ctx.cachedOp("post.get", { ttlMs: 3 * MINUTE, staleGraceMs: 10 * MINUTE }, {
      allowedQueryParams: [],
      buildParams: (p) => ({ id: p.id }),
    }),
  );

  router.delete(
    "/v1/posts/{id}",
    ctx.authOp("post.delete", {
      buildParams: (p, url) => ({ ...parseQueryParams(url), id: p.id }),
    }),
  );

  router.get(
    "/v1/posts/{id}/comments",
    ctx.cachedOp("post.comments", { ttlMs: 2 * MINUTE, staleGraceMs: 5 * MINUTE }, {
      allowedQueryParams: ["count", "start"],
      buildParams: (p, query) => ({ ...query, id: p.id }),
    }),
  );

  router.post(
    "/v1/posts/{id}/comments",
    ctx.authOp("post.comment", {
      status: 201,
      body: true,
      requireBody: true,
      buildParams: (p, _url, body) => ({ ...body, id: p.id }),
    }),
  );

  router.get(
    "/v1/posts/{id}/reactions",
    ctx.cachedOp("post.reactions", { ttlMs: 2 * MINUTE, staleGraceMs: 5 * MINUTE }, {
      allowedQueryParams: ["count", "start"],
      buildParams: (p, query) => ({ ...query, id: p.id }),
    }),
  );

  router.post(
    "/v1/posts/{id}/reactions",
    ctx.authOp("post.react", {
      body: true,
      requireBody: false,
      buildParams: (p, _url, body) => ({
        ...body,
        ...(body.type === undefined && typeof body.reaction_type === "string"
          ? { type: body.reaction_type }
          : {}),
        id: p.id,
      }),
    }),
  );

  router.delete(
    "/v1/posts/{id}/reactions",
    ctx.authOp("post.unreact", {
      buildParams: (p, url) => ({ ...parseQueryParams(url), id: p.id }),
    }),
  );
}
