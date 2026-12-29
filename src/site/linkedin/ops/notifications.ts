import { LinkError } from "../../../errors.js";
import type { SiteOperation } from "../../contracts.js";
import {
  VOYAGER_HEADERS,
  asRecord,
  assertStatus,
  cloneHeaders,
  extractElements,
  hasOwn,
  indexIncluded,
  numProp,
  optInt,
  pagingInfo,
  parseJSON,
  reqString,
  strProp,
  textOf,
  urnID,
} from "../common.js";

const NOTIFICATIONS_DECORATION_ID =
  "com.linkedin.voyager.dash.deco.identity.notifications.CardsCollectionWithInjectionsNoPills-25";

const LINKEDIN_URN_RE = /^urn:li:[A-Za-z0-9_-]+:[^\s/?#]+$/;

function reqNotificationUrn(params: Record<string, unknown>): string {
  const key =
    hasOwn(params, "urn") && params.urn !== undefined && params.urn !== null && params.urn !== ""
      ? "urn"
      : hasOwn(params, "notification_urn")
        ? "notification_urn"
        : "urn";
  const urn = reqString(params, key, 200);
  if (!LINKEDIN_URN_RE.test(urn)) {
    throw new LinkError("invalid_params", `${key} must be a valid urn:li: URN`);
  }
  return urn;
}

export const notificationOps: SiteOperation[] = [
  {
    name: "notifications.list",
    auth: "user",
    description: "List notifications for the authenticated user.",
    buildRequest(params, ctx) {
      const count = optInt(params, "count", 20, 1, 50);
      const start = optInt(params, "start", 0, 0, 1000);
      const query: Record<string, string> = {
        decorationId: NOTIFICATIONS_DECORATION_ID,
        count: String(count),
        q: "filterVanityName",
      };
      if (start > 0) query.start = String(start);
      return {
        method: "GET",
        url: `${ctx.baseUrl}/voyager/api/voyagerIdentityDashNotificationCards`,
        query,
        headers: cloneHeaders(VOYAGER_HEADERS),
      };
    },
    parseResponse(res, params) {
      assertStatus(res);
      const count = optInt(params, "count", 20, 1, 50);
      const start = optInt(params, "start", 0, 0, 1000);
      const payload = parseJSON(res.body);
      const byUrn = indexIncluded(payload);

      const items = [];
      for (const raw of extractElements(payload, byUrn)) {
        const n = asRecord(raw);
        if (!n) continue;
        const urn = strProp(n, "entityUrn") || strProp(n, "urn");
        const cardAction = asRecord(n.cardAction);
        items.push({
          urn,
          id: urnID(urn),
          headline: textOf(n.headline) || textOf(n.headerText),
          body: textOf(n.subHeadline) || textOf(n.body) || textOf(n.secondaryText),
          read: n.read === true,
          created_at: numProp(n, "publishedAt") ?? numProp(n, "createdAt"),
          url: strProp(cardAction, "actionTarget") || strProp(n, "navigationUrl"),
        });
      }
      const paging = pagingInfo(payload, start, count);
      return { items, start: paging.start, count: items.length, total: paging.total };
    },
  },
  {
    name: "notifications.badge",
    auth: "user",
    description: "Fetch unseen notification badge count for the authenticated user.",
    buildRequest(_params, ctx) {
      return {
        method: "GET",
        url: `${ctx.baseUrl}/voyager/api/voyagerNotificationsDashBadgingItemCounts`,
        headers: cloneHeaders(VOYAGER_HEADERS),
      };
    },
    parseResponse(res) {
      assertStatus(res);
      const payload = parseJSON(res.body);
      const data = asRecord(payload.data) ?? payload;
      return {
        unseen_count: numProp(data, "unseenCount") ?? numProp(data, "count") ?? 0,
        data,
      };
    },
  },
  {
    name: "notifications.mark_read",
    auth: "user",
    description: "Mark a notification card as read (POST).",
    buildRequest(params, ctx) {
      const urn = reqNotificationUrn(params);
      const headers = cloneHeaders(VOYAGER_HEADERS);
      headers["content-type"] = "application/json";
      return {
        method: "POST",
        url: `${ctx.baseUrl}/voyager/api/voyagerIdentityDashNotificationCards/${encodeURIComponent(urn)}`,
        headers,
        body: JSON.stringify({ patch: { $set: { read: true } } }),
      };
    },
    parseResponse(res, params) {
      assertStatus(res);
      return { urn: reqNotificationUrn(params), read: true };
    },
  },
];
