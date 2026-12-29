import type { AppContext } from "../execution.js";
import { parseQueryParams } from "../response.js";
import type { Router } from "../router.js";

export function registerSocialRoutes(router: Router, ctx: AppContext): void {
  router.get("/v1/notifications", ctx.authOp("notifications.list"));
  router.get("/v1/notifications/badge", ctx.authOp("notifications.badge"));
  router.post(
    "/v1/notifications/{urn}/read",
    ctx.authOp("notifications.mark_read", {
      buildParams: (p) => ({ urn: p.urn }),
    }),
  );

  router.get("/v1/network/connections", ctx.authOp("network.connections"));
  router.delete(
    "/v1/network/connections/{urn}",
    ctx.authOp("network.connection_remove", {
      buildParams: (p, url) => ({ ...parseQueryParams(url), profile_urn: p.urn, urn: p.urn }),
    }),
  );
  router.get("/v1/network/invitations", ctx.authOp("network.invitations"));
  router.post(
    "/v1/network/invitations",
    ctx.authOp("network.invite", {
      status: 201,
      body: true,
      requireBody: true,
    }),
  );
  router.post(
    "/v1/network/invitations/{id}/respond",
    ctx.authOp("network.invitation_respond", {
      body: true,
      requireBody: false,
      buildParams: (p, _url, body) => ({ ...body, id: p.id }),
    }),
  );

  router.get(
    "/v1/messaging/conversations",
    ctx.authOp("messaging.conversations", { injectMailboxUrn: true }),
  );
  router.get(
    "/v1/messaging/conversations/{urn}/messages",
    ctx.authOp("messaging.messages", {
      buildParams: (p, url) => ({ ...parseQueryParams(url), conversation_urn: p.urn }),
    }),
  );
  router.post(
    "/v1/messaging/conversations/{urn}/messages",
    ctx.authOp("messaging.send", {
      status: 201,
      body: true,
      requireBody: true,
      injectMailboxUrn: true,
      buildParams: (p, _url, body) => ({
        ...body,
        ...(body.text === undefined && typeof body.body === "string" ? { text: body.body } : {}),
        conversation_urn: p.urn,
      }),
    }),
  );
  router.post(
    "/v1/messaging/conversations",
    ctx.authOp("messaging.create_conversation", {
      status: 201,
      body: true,
      requireBody: true,
      injectMailboxUrn: true,
      buildParams: (_p, _url, body) => ({
        ...body,
        ...(body.text === undefined && typeof body.body === "string" ? { text: body.body } : {}),
      }),
    }),
  );
  router.get(
    "/v1/messaging/conversations/{urn}/seen-receipts",
    ctx.authOp("messaging.seen_receipts", {
      buildParams: (p, url) => ({ ...parseQueryParams(url), conversation_urn: p.urn }),
    }),
  );
  router.get(
    "/v1/messaging/counts",
    ctx.authOp("messaging.mailbox_counts", { injectMailboxUrn: true }),
  );
  router.get("/v1/messaging/settings", ctx.authOp("messaging.settings"));
  router.get("/v1/messaging/away", ctx.authOp("messaging.away_status"));
  router.post(
    "/v1/messaging/presence",
    ctx.authOp("messaging.presence", { body: true, requireBody: true }),
  );
  router.post(
    "/v1/messaging/seen",
    ctx.authOp("messaging.seen", { body: true, requireBody: false }),
  );
}
