import { LinkError } from "../../../errors.js";
import type { SiteOperation } from "../../contracts.js";
import {
  type JsonRecord,
  VOYAGER_HEADERS,
  asArray,
  asRecord,
  assertStatus,
  cloneHeaders,
  extractElements,
  indexIncluded,
  miniProfileSummary,
  numProp,
  optEnum,
  optInt,
  optString,
  pagingInfo,
  parseJSON,
  reqAliasString,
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

const NOTIFICATIONS_DECORATION_ID =
  "com.linkedin.voyager.dash.deco.identity.notifications.CardsCollectionWithInjectionsNoPills-25";
const CONNECTIONS_DECORATION_ID =
  "com.linkedin.voyager.dash.deco.web.mynetwork.ConnectionListWithProfile-16";
const CONVERSATIONS_QUERY_ID = "messengerConversations.05bbed349f58585b3270fc478e2fc81c";
const MESSAGES_QUERY_ID = "messengerMessages.b88ffdf26effae7a346a4df9ee0e764c";
const MAILBOX_COUNTS_QUERY_ID = "messengerMailboxCounts.fc528a5a81a76dff212a4a3d2d48e84b";
const SETTINGS_QUERY_ID = "voyagerDashMySettings.8fdc6cac2e41f88f83e8d17dc78ac26c";

function makeMemberFollowOp(name: string, following: boolean, description: string): SiteOperation {
  return {
    name,
    auth: "user",
    description,
    buildRequest(params, ctx) {
      const profileUrn = reqAliasString(params, "profile_urn", "urn", 200);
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
      return { profile_urn: reqAliasString(params, "profile_urn", "urn", 200), following };
    },
  };
}

export const socialOperations: SiteOperation[] = [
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
      const urn = reqString(params, "urn", 200);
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
      return { urn: reqString(params, "urn", 200), read: true };
    },
  },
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
      const profileUrn = reqString(params, "profile_urn", 200);
      if (!profileUrn.startsWith("urn:li:fsd_profile:")) {
        throw new LinkError("invalid_params", "profile_urn must start with urn:li:fsd_profile:");
      }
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
      return { invited: true, profile_urn: reqString(params, "profile_urn", 200) };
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
      const profileUrn = reqAliasString(params, "profile_urn", "urn", 200);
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
      return { removed: true, profile_urn: reqAliasString(params, "profile_urn", "urn", 200) };
    },
  },
  makeMemberFollowOp("network.follow", true, "Follow a member profile (POST)."),
  makeMemberFollowOp("network.unfollow", false, "Unfollow a member profile (POST)."),
  {
    name: "messaging.conversations",
    auth: "user",
    description:
      "List messaging conversations for the authenticated user via Voyager Messaging GraphQL.",
    buildRequest(params, ctx) {
      const mailboxURN = reqString(params, "mailbox_urn", 200);
      if (!mailboxURN.startsWith("urn:li:fsd_profile:")) {
        throw new LinkError(
          "invalid_params",
          "mailbox_urn must start with urn:li:fsd_profile: (see auth.me fsd_profile_urn)",
        );
      }
      return {
        method: "GET",
        url:
          `${ctx.baseUrl}/voyager/api/voyagerMessagingGraphQL/graphql` +
          `?queryId=${CONVERSATIONS_QUERY_ID}` +
          `&variables=(mailboxUrn:${encodeURIComponent(mailboxURN)})`,
        headers: cloneHeaders(VOYAGER_HEADERS),
      };
    },
    parseResponse(res) {
      assertStatus(res);
      const payload = parseJSON(res.body);
      const byUrn = indexIncluded(payload);
      const outerData = asRecord(payload.data);
      const innerData = asRecord(outerData?.data);
      const root = asRecord(innerData?.messengerConversationsBySyncToken);
      const refs = asArray(root?.["*elements"]);

      // Latest message per conversation, taken from the included Message entities.
      const lastByConv: Record<string, JsonRecord> = {};
      for (const raw of asArray(payload.included)) {
        const msg = asRecord(raw);
        if (!msg || msg.$type !== "com.linkedin.messenger.Message") continue;
        const convKey = strProp(msg, "*conversation");
        if (!convKey) continue;
        const prev = lastByConv[convKey];
        if (!prev || (numProp(msg, "deliveredAt") ?? 0) > (numProp(prev, "deliveredAt") ?? 0)) {
          lastByConv[convKey] = msg;
        }
      }

      const items = [];
      for (const ref of refs) {
        const conv = asRecord(resolveRef(ref, byUrn));
        if (!conv) continue;
        const participants: JsonRecord[] = [];
        for (const partRef of asArray(conv["*conversationParticipants"])) {
          const part = asRecord(resolveRef(partRef, byUrn));
          const typeObj = asRecord(part?.participantType);
          const member = asRecord(typeObj?.member);
          const org = asRecord(typeObj?.organization);
          if (member) {
            participants.push({
              kind: "member",
              first_name: textOf(member.firstName),
              last_name: textOf(member.lastName),
              headline: textOf(member.headline),
              profile_url: strProp(member, "profileUrl"),
              distance: strProp(member, "distance"),
            });
          } else if (org) {
            participants.push({ kind: "organization", name: textOf(org.name) });
          }
        }

        const urn = strProp(conv, "entityUrn");
        const last = urn ? lastByConv[urn] : undefined;
        items.push({
          urn,
          backend_urn: strProp(conv, "backendUrn"),
          title: textOf(conv.title),
          participants,
          group_chat: conv.groupChat === true,
          read: conv.read === true,
          unread_count: numProp(conv, "unreadCount") ?? 0,
          last_activity_at: numProp(conv, "lastActivityAt"),
          last_message: last ? textOf(last.body) : "",
          last_message_at: last ? numProp(last, "deliveredAt") : null,
        });
      }

      return { items, count: items.length };
    },
  },
  {
    name: "messaging.messages",
    auth: "user",
    description: "List messages in a conversation via Voyager Messaging GraphQL.",
    buildRequest(params, ctx) {
      const convUrn = reqString(params, "conversation_urn", 240);
      if (!convUrn.startsWith("urn:li:msg_conversation:")) {
        throw new LinkError(
          "invalid_params",
          "conversation_urn must start with urn:li:msg_conversation:",
        );
      }
      return {
        method: "GET",
        url:
          `${ctx.baseUrl}/voyager/api/voyagerMessagingGraphQL/graphql` +
          `?queryId=${MESSAGES_QUERY_ID}` +
          `&variables=(conversationUrn:${encodeURIComponent(convUrn)})`,
        headers: cloneHeaders(VOYAGER_HEADERS),
      };
    },
    parseResponse(res, params) {
      assertStatus(res);
      const convUrn = reqString(params, "conversation_urn", 240);
      const payload = parseJSON(res.body);
      const items = [];
      for (const raw of asArray(payload.included)) {
        const msg = asRecord(raw);
        if (!msg || msg.$type !== "com.linkedin.messenger.Message") continue;
        const actor = asRecord(msg.actor);
        items.push({
          urn: strProp(msg, "entityUrn"),
          body: textOf(msg.body),
          delivered_at: numProp(msg, "deliveredAt"),
          sender_urn: strProp(msg, "*actor") || strProp(actor, "entityUrn"),
        });
      }
      return { conversation_urn: convUrn, items, count: items.length };
    },
  },
  {
    name: "messaging.mailbox_counts",
    auth: "user",
    description: "Fetch unread/mailbox message counts via Voyager Messaging GraphQL.",
    buildRequest(params, ctx) {
      const mailboxURN = reqString(params, "mailbox_urn", 200);
      if (!mailboxURN.startsWith("urn:li:fsd_profile:")) {
        throw new LinkError("invalid_params", "mailbox_urn must start with urn:li:fsd_profile:");
      }
      return {
        method: "GET",
        url:
          `${ctx.baseUrl}/voyager/api/voyagerMessagingGraphQL/graphql` +
          `?queryId=${MAILBOX_COUNTS_QUERY_ID}` +
          `&variables=(mailboxUrn:${encodeURIComponent(mailboxURN)})`,
        headers: cloneHeaders(VOYAGER_HEADERS),
      };
    },
    parseResponse(res, params) {
      assertStatus(res);
      const mailboxURN = reqString(params, "mailbox_urn", 200);
      const payload = parseJSON(res.body);
      return { mailbox_urn: mailboxURN, data: payload.data ?? payload };
    },
  },
  {
    name: "messaging.send",
    auth: "user",
    description: "Send a text message in an existing conversation (POST).",
    buildRequest(params, ctx) {
      const convUrn = reqString(params, "conversation_urn", 240);
      const text = reqString(params, "text", 8000);
      const mailboxURN = reqString(params, "mailbox_urn", 200);
      const token = `link-${Date.now()}`;
      const headers = cloneHeaders(VOYAGER_HEADERS);
      headers["content-type"] = "application/json";
      return {
        method: "POST",
        url: `${ctx.baseUrl}/voyager/api/voyagerMessagingDashMessengerMessages?action=createMessage`,
        headers,
        body: JSON.stringify({
          message: {
            body: { attributes: [], text },
            originToken: token,
            renderContentUnions: [],
          },
          mailboxUrn: mailboxURN,
          trackingId: token,
          dedupeByClientGeneratedToken: false,
          hostRecipientUrns: [],
          conversationUrn: convUrn,
        }),
      };
    },
    parseResponse(res, params) {
      assertStatus(res);
      const convUrn = reqString(params, "conversation_urn", 240);
      const payload = res.body ? parseJSON(res.body) : {};
      return { sent: true, conversation_urn: convUrn, data: payload.data ?? payload };
    },
  },
  {
    name: "messaging.seen",
    auth: "user",
    description: "Mark all messages as seen (POST).",
    buildRequest(_params, ctx) {
      const headers = cloneHeaders(VOYAGER_HEADERS);
      headers["content-type"] = "application/json";
      return {
        method: "POST",
        url: `${ctx.baseUrl}/voyager/api/voyagerMessagingDashMessagingBadge?action=markAllMessagesAsSeen`,
        headers,
        body: "{}",
      };
    },
    parseResponse(res) {
      assertStatus(res);
      return { marked_seen: true };
    },
  },
  {
    name: "account.settings",
    auth: "user",
    description: "Fetch account settings for the authenticated user via Voyager GraphQL.",
    buildRequest(_params, ctx) {
      return {
        method: "GET",
        url: `${ctx.baseUrl}/voyager/api/graphql?includeWebMetadata=true&variables=()&queryId=${SETTINGS_QUERY_ID}`,
        headers: cloneHeaders(VOYAGER_HEADERS),
      };
    },
    parseResponse(res) {
      assertStatus(res);
      const payload = parseJSON(res.body);
      return {
        data: payload.data ?? payload,
        included_count: Array.isArray(payload.included) ? payload.included.length : 0,
      };
    },
  },
  {
    name: "account.alerts",
    auth: "user",
    description: "Fetch active global account alerts for the authenticated user.",
    buildRequest(_params, ctx) {
      return {
        method: "GET",
        url: `${ctx.baseUrl}/voyager/api/voyagerGlobalAlerts`,
        query: {
          adHocAlerts: "true",
          alertWithActions: "true",
          q: "findAlerts",
        },
        headers: cloneHeaders(VOYAGER_HEADERS),
      };
    },
    parseResponse(res) {
      assertStatus(res);
      const payload = parseJSON(res.body);
      const byUrn = indexIncluded(payload);
      const items = extractElements(payload, byUrn);
      return { items, count: items.length };
    },
  },
  {
    name: "messaging.create_conversation",
    auth: "user",
    description: "Start a new messaging conversation with one or more recipient profile URNs (POST).",
    buildRequest(params, ctx) {
      const mailboxURN = reqString(params, "mailbox_urn", 200);
      const text = reqString(params, "text", 8000);
      const rawRecipients = params.recipients;
      if (!Array.isArray(rawRecipients) || rawRecipients.length === 0) {
        throw new LinkError("invalid_params", "recipients must be a non-empty array of profile URNs");
      }
      const recipients: string[] = [];
      for (const r of rawRecipients) {
        if (typeof r !== "string" || !r.trim().startsWith("urn:li:fsd_profile:")) {
          throw new LinkError(
            "invalid_params",
            "every recipient must be a valid urn:li:fsd_profile: URN",
          );
        }
        recipients.push(r.trim());
      }
      const token = `link-${Date.now()}`;
      const headers = cloneHeaders(VOYAGER_HEADERS);
      headers["content-type"] = "application/json";
      return {
        method: "POST",
        url: `${ctx.baseUrl}/voyager/api/voyagerMessagingDashMessengerMessages?action=createMessage`,
        headers,
        body: JSON.stringify({
          message: {
            body: { attributes: [], text },
            originToken: token,
            renderContentUnions: [],
          },
          mailboxUrn: mailboxURN,
          trackingId: token,
          dedupeByClientGeneratedToken: false,
          hostRecipientUrns: recipients,
        }),
      };
    },
    parseResponse(res) {
      assertStatus(res);
      const payload = res.body ? parseJSON(res.body) : {};
      return { created: true, data: payload.data ?? payload };
    },
  },
  {
    name: "messaging.seen_receipts",
    auth: "user",
    description: "Fetch message seen receipts for a conversation via Voyager Messaging GraphQL.",
    buildRequest(params, ctx) {
      const convUrn = reqString(params, "conversation_urn", 240);
      if (!convUrn.startsWith("urn:li:msg_conversation:")) {
        throw new LinkError(
          "invalid_params",
          "conversation_urn must start with urn:li:msg_conversation:",
        );
      }
      return {
        method: "GET",
        url:
          `${ctx.baseUrl}/voyager/api/voyagerMessagingGraphQL/graphql` +
          `?queryId=messengerSeenReceipts.cf8308879a4c9fda117866cac4d163ea` +
          `&variables=(conversationUrn:${encodeURIComponent(convUrn)})`,
        headers: cloneHeaders(VOYAGER_HEADERS),
      };
    },
    parseResponse(res, params) {
      assertStatus(res);
      const convUrn = reqString(params, "conversation_urn", 240);
      const payload = parseJSON(res.body);
      return {
        conversation_urn: convUrn,
        data: payload.data ?? payload,
        included_count: Array.isArray(payload.included) ? payload.included.length : 0,
      };
    },
  },
  {
    name: "messaging.settings",
    auth: "user",
    description: "Fetch messaging settings for the authenticated user via Voyager GraphQL.",
    buildRequest(_params, ctx) {
      return {
        method: "GET",
        url: `${ctx.baseUrl}/voyager/api/graphql?includeWebMetadata=true&variables=()&queryId=voyagerMessagingDashMessagingSettings.a555e413ad439d1d3f58ceef31ff0728`,
        headers: cloneHeaders(VOYAGER_HEADERS),
      };
    },
    parseResponse(res) {
      assertStatus(res);
      const payload = parseJSON(res.body);
      return {
        data: payload.data ?? payload,
        included_count: Array.isArray(payload.included) ? payload.included.length : 0,
      };
    },
  },
  {
    name: "messaging.away_status",
    auth: "user",
    description: "Fetch away / out-of-office messaging status for the authenticated user.",
    buildRequest(_params, ctx) {
      return {
        method: "GET",
        url: `${ctx.baseUrl}/voyager/api/graphql?includeWebMetadata=true&queryId=voyagerMessagingDashAwayStatusV2.ee0ba3add6f8a58c35df3e08daa87b11`,
        headers: cloneHeaders(VOYAGER_HEADERS),
      };
    },
    parseResponse(res) {
      assertStatus(res);
      const payload = parseJSON(res.body);
      return {
        data: payload.data ?? payload,
        included_count: Array.isArray(payload.included) ? payload.included.length : 0,
      };
    },
  },
  {
    name: "messaging.presence",
    auth: "user",
    description: "Check online/presence statuses for one or more member profile URNs.",
    buildRequest(params, ctx) {
      const rawUrns = params.profile_urns;
      if (!Array.isArray(rawUrns) || rawUrns.length === 0 || rawUrns.length > 50) {
        throw new LinkError(
          "invalid_params",
          "profile_urns must be an array of 1..50 profile URNs",
        );
      }
      const encoded: string[] = [];
      for (const u of rawUrns) {
        if (typeof u !== "string" || !u.trim().startsWith("urn:li:fsd_profile:")) {
          throw new LinkError(
            "invalid_params",
            "every entry in profile_urns must start with urn:li:fsd_profile:",
          );
        }
        encoded.push(encodeURIComponent(u.trim()));
      }
      const headers = cloneHeaders(VOYAGER_HEADERS);
      headers["content-type"] = "application/x-www-form-urlencoded";
      headers["x-http-method-override"] = "GET";
      return {
        method: "POST",
        url: `${ctx.baseUrl}/voyager/api/messaging/dash/presenceStatuses`,
        headers,
        body: `ids=List(${encoded.join(",")})`,
      };
    },
    parseResponse(res) {
      assertStatus(res);
      const payload = parseJSON(res.body);
      return {
        data: payload.data ?? payload,
        included_count: Array.isArray(payload.included) ? payload.included.length : 0,
      };
    },
  },
];
