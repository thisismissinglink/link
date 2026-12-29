import { LinkError } from "../../../errors.js";
import type { SiteOperation } from "../../contracts.js";
import {
  type JsonRecord,
  VOYAGER_HEADERS,
  asRecord,
  assertStatus,
  cloneHeaders,
  extractElements,
  hasOwn,
  indexIncluded,
  miniProfileSummary,
  numProp,
  optEnum,
  optInt,
  optString,
  pagingInfo,
  parseJSON,
  reqNumericID,
  reqString,
  resolveRef,
  strProp,
  textOf,
  urnID,
} from "../common.js";

const DIRECTION_MAP: Readonly<Record<string, string>> = {
  received: "received",
  sent: "sent",
};

const INVITE_ACTION_MAP: Readonly<Record<string, string>> = {
  accept: "accept",
  ignore: "ignore",
};

const CONNECTIONS_DECORATION_ID =
  "com.linkedin.voyager.dash.deco.web.mynetwork.ConnectionListWithProfile-16";

const LINKEDIN_URN_RE = /^urn:li:[A-Za-z0-9_-]+:[^\s/?#]+$/;
const FSD_PROFILE_URN_RE = /^urn:li:fsd_profile:[^\s/?#]+$/;

function pickAliasKey(params: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    if (
      hasOwn(params, key) &&
      params[key] !== undefined &&
      params[key] !== null &&
      params[key] !== ""
    ) {
      return key;
    }
  }
  return keys[0] ?? "urn";
}

function reqLinkedInUrn(
  params: Record<string, unknown>,
  keys: readonly string[],
  maxLen = 200,
): string {
  const key = pickAliasKey(params, keys);
  const urn = reqString(params, key, maxLen);
  if (!LINKEDIN_URN_RE.test(urn)) {
    throw new LinkError("invalid_params", `${key} must be a valid urn:li: URN`);
  }
  return urn;
}

function reqFsdProfileUrn(params: Record<string, unknown>, key: string): string {
  const urn = reqString(params, key, 200);
  if (!FSD_PROFILE_URN_RE.test(urn)) {
    throw new LinkError("invalid_params", `${key} must start with urn:li:fsd_profile:`);
  }
  return urn;
}

function makeMemberFollowOp(name: string, following: boolean, description: string): SiteOperation {
  return {
    name,
    auth: "user",
    description,
    buildRequest(params, ctx) {
      const profileUrn = reqLinkedInUrn(params, ["profile_urn", "urn"]);
      const followUrn = `urn:li:fs_followingInfo:${profileUrn}`;
      const headers = cloneHeaders(VOYAGER_HEADERS);
      headers["content-type"] = "application/json";
      return {
        method: "POST",
        url: `${ctx.baseUrl}/voyager/api/feed/follows/${encodeURIComponent(followUrn)}`,
        headers,
        body: JSON.stringify({ patch: { $set: { following } } }),
      };
    },
    parseResponse(res, params) {
      assertStatus(res);
      return { profile_urn: reqLinkedInUrn(params, ["profile_urn", "urn"]), following };
    },
  };
}

export const networkOps: SiteOperation[] = [
  {
    name: "network.connections",
    auth: "user",
    description: "List 1st-degree connections for the authenticated user.",
    buildRequest(params, ctx) {
      const count = optInt(params, "count", 20, 1, 50);
      const start = optInt(params, "start", 0, 0, 1000);
      return {
        method: "GET",
        url: `${ctx.baseUrl}/voyager/api/relationships/dash/connections`,
        query: {
          decorationId: CONNECTIONS_DECORATION_ID,
          q: "search",
          sortType: "RECENTLY_ADDED",
          count: String(count),
          start: String(start),
        },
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
        const el = asRecord(raw);
        if (!el) continue;
        const mp = el["*connectedMemberResolutionResult"]
          ? resolveRef(el["*connectedMemberResolutionResult"], byUrn)
          : el["*connectedMember"]
            ? resolveRef(el["*connectedMember"], byUrn)
            : el.connectedMember ??
              (el["*miniProfile"] ? resolveRef(el["*miniProfile"], byUrn) : el);
        const summary = miniProfileSummary(mp, byUrn);
        if (summary) {
          summary.connected_at = numProp(el, "createdAt");
          items.push(summary);
        }
      }
      const paging = pagingInfo(payload, start, count);
      return { items, start: paging.start, count: items.length, total: paging.total };
    },
  },
  {
    name: "network.invitations",
    auth: "user",
    description: "List pending received or sent connection invitations.",
    buildRequest(params, ctx) {
      const direction = optEnum(params, "direction", DIRECTION_MAP, "received");
      const count = optInt(params, "count", 20, 1, 50);
      const start = optInt(params, "start", 0, 0, 1000);
      const endpoint =
        direction === "sent"
          ? "/voyager/api/relationships/sentInvitationViewsV2"
          : "/voyager/api/relationships/invitationViews";
      return {
        method: "GET",
        url: `${ctx.baseUrl}${endpoint}`,
        query: {
          q: direction === "sent" ? "sent" : "receivedInvitation",
          count: String(count),
          start: String(start),
        },
        headers: cloneHeaders(VOYAGER_HEADERS),
      };
    },
    parseResponse(res, params) {
      assertStatus(res);
      const direction = optEnum(params, "direction", DIRECTION_MAP, "received");
      const count = optInt(params, "count", 20, 1, 50);
      const start = optInt(params, "start", 0, 0, 1000);
      const payload = parseJSON(res.body);
      const byUrn = indexIncluded(payload);

      const items = [];
      for (const raw of extractElements(payload, byUrn)) {
        const view = asRecord(raw);
        if (!view) continue;
        const inv =
          (view["*invitation"] ? asRecord(resolveRef(view["*invitation"], byUrn)) : null) ??
          asRecord(view.invitation) ??
          view;
        const memberRef =
          direction === "sent"
            ? inv["*toMember"] ?? inv.toMember ?? inv["*fromMember"] ?? inv.fromMember
            : inv["*fromMember"] ?? inv.fromMember ?? inv["*toMember"] ?? inv.toMember;
        const member = memberRef ? miniProfileSummary(memberRef, byUrn) : null;
        const urn = strProp(inv, "entityUrn") || strProp(view, "entityUrn");
        items.push({
          urn,
          id: urnID(urn),
          message: textOf(inv.message) || textOf(view.message),
          sent_at: numProp(inv, "sentTime"),
          member,
        });
      }
      const paging = pagingInfo(payload, start, count);
      return {
        direction,
        items,
        start: paging.start,
        count: items.length,
        total: paging.total,
      };
    },
  },
  {
    name: "network.invite",
    auth: "user",
    description: "Send a connection invitation to a member profile (POST).",
    buildRequest(params, ctx) {
      const profileUrn = reqFsdProfileUrn(params, "profile_urn");
      const message = optString(params, "message", 300);
      const body: JsonRecord = {
        invitee: { inviteeUnion: { memberProfile: profileUrn } },
      };
      if (message) body.customMessage = message;

      const headers = cloneHeaders(VOYAGER_HEADERS);
      headers["content-type"] = "application/json";
      return {
        method: "POST",
        url: `${ctx.baseUrl}/voyager/api/voyagerRelationshipsDashMemberRelationships?action=verifyQuotaAndCreateV2`,
        headers,
        body: JSON.stringify(body),
      };
    },
    parseResponse(res, params) {
      assertStatus(res);
      return { invited: true, profile_urn: reqFsdProfileUrn(params, "profile_urn") };
    },
  },
  {
    name: "network.invitation_respond",
    auth: "user",
    description: "Accept or ignore a pending connection invitation (POST).",
    buildRequest(params, ctx) {
      const id = reqNumericID(params, "id");
      const action = optEnum(params, "action", INVITE_ACTION_MAP, "accept");
      const sharedSecret = optString(params, "shared_secret", 200);
      const headers = cloneHeaders(VOYAGER_HEADERS);
      headers["content-type"] = "application/json";
      return {
        method: "POST",
        url: `${ctx.baseUrl}/voyager/api/relationships/invitations/${id}?action=${action}`,
        headers,
        body: JSON.stringify({
          invitationId: id,
          invitationSharedSecret: sharedSecret,
          isGenericInvitation: false,
        }),
      };
    },
    parseResponse(res, params) {
      assertStatus(res);
      const id = reqNumericID(params, "id");
      const action = optEnum(params, "action", INVITE_ACTION_MAP, "accept");
      return { id, action, ok: true };
    },
  },
  {
    name: "network.connection_remove",
    auth: "user",
    description: "Remove an existing 1st-degree connection (POST).",
    buildRequest(params, ctx) {
      const profileUrn = reqLinkedInUrn(params, ["profile_urn", "connection_urn", "urn"]);
      const headers = cloneHeaders(VOYAGER_HEADERS);
      headers["content-type"] = "application/json";
      return {
        method: "POST",
        url: `${ctx.baseUrl}/voyager/api/relationships/dash/connections?action=removeFromMyConnections`,
        headers,
        body: JSON.stringify({ connectedMember: profileUrn }),
      };
    },
    parseResponse(res, params) {
      assertStatus(res);
      return {
        removed: true,
        profile_urn: reqLinkedInUrn(params, ["profile_urn", "connection_urn", "urn"]),
      };
    },
  },
  makeMemberFollowOp("network.follow", true, "Follow a member profile (POST)."),
  makeMemberFollowOp("network.unfollow", false, "Unfollow a member profile (POST)."),
];
