import { LinkError } from "../../../errors.js";
import type { SiteOperation, SiteRequest } from "../../contracts.js";
import {
  type JsonRecord,
  VOYAGER_HEADERS,
  asArray,
  asRecord,
  assertStatus,
  cloneHeaders,
  indexIncluded,
  numProp,
  parseGraphqlPassthrough,
  parseJSON,
  reqString,
  resolveRef,
  strProp,
  textOf,
} from "../common.js";

const CONVERSATIONS_QUERY_ID = "messengerConversations.05bbed349f58585b3270fc478e2fc81c";
const MESSAGES_QUERY_ID = "messengerMessages.b88ffdf26effae7a346a4df9ee0e764c";
const MAILBOX_COUNTS_QUERY_ID = "messengerMailboxCounts.fc528a5a81a76dff212a4a3d2d48e84b";
const SEEN_RECEIPTS_QUERY_ID = "messengerSeenReceipts.cf8308879a4c9fda117866cac4d163ea";
const MESSAGING_SETTINGS_QUERY_ID =
  "voyagerMessagingDashMessagingSettings.a555e413ad439d1d3f58ceef31ff0728";
const AWAY_STATUS_QUERY_ID = "voyagerMessagingDashAwayStatusV2.ee0ba3add6f8a58c35df3e08daa87b11";

const FSD_PROFILE_URN_RE = /^urn:li:fsd_profile:[^\s/?#]+$/;
const MSG_CONVERSATION_URN_RE = /^urn:li:msg_conversation:[^\s/?#]+$/;

function reqMailboxUrn(
  params: Record<string, unknown>,
  errorMessage = "mailbox_urn must start with urn:li:fsd_profile:",
): string {
  const mailboxUrn = reqString(params, "mailbox_urn", 200);
  if (!FSD_PROFILE_URN_RE.test(mailboxUrn)) {
    throw new LinkError("invalid_params", errorMessage);
  }
  return mailboxUrn;
}

function reqConversationUrn(params: Record<string, unknown>): string {
  const convUrn = reqString(params, "conversation_urn", 240);
  if (!MSG_CONVERSATION_URN_RE.test(convUrn)) {
    throw new LinkError("invalid_params", "conversation_urn must start with urn:li:msg_conversation:");
  }
  return convUrn;
}

function buildCreateMessageRequest(
  baseUrl: string,
  options: {
    mailboxUrn: string;
    text: string;
    hostRecipientUrns: string[];
    conversationUrn?: string;
  },
): SiteRequest {
  const token = crypto.randomUUID();
  const headers = cloneHeaders(VOYAGER_HEADERS);
  headers["content-type"] = "application/json";
  const body: JsonRecord = {
    message: {
      body: { attributes: [], text: options.text },
      originToken: token,
      renderContentUnions: [],
    },
    mailboxUrn: options.mailboxUrn,
    trackingId: token,
    dedupeByClientGeneratedToken: false,
    hostRecipientUrns: options.hostRecipientUrns,
  };
  if (options.conversationUrn !== undefined) {
    body.conversationUrn = options.conversationUrn;
  }
  return {
    method: "POST",
    url: `${baseUrl}/voyager/api/voyagerMessagingDashMessengerMessages?action=createMessage`,
    headers,
    body: JSON.stringify(body),
  };
}

export const messagingOps: SiteOperation[] = [
  {
    name: "messaging.conversations",
    auth: "user",
    description:
      "List messaging conversations for the authenticated user via Voyager Messaging GraphQL.",
    buildRequest(params, ctx) {
      const mailboxURN = reqMailboxUrn(
        params,
        "mailbox_urn must start with urn:li:fsd_profile: (see auth.me fsd_profile_urn)",
      );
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
      const convUrn = reqConversationUrn(params);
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
      const convUrn = reqConversationUrn(params);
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
      const mailboxURN = reqMailboxUrn(params);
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
      const mailboxURN = reqMailboxUrn(params);
      const payload = parseJSON(res.body);
      return { mailbox_urn: mailboxURN, data: payload.data ?? payload };
    },
  },
  {
    name: "messaging.send",
    auth: "user",
    description: "Send a text message in an existing conversation (POST).",
    buildRequest(params, ctx) {
      const convUrn = reqConversationUrn(params);
      const text = reqString(params, "text", 8000);
      const mailboxURN = reqMailboxUrn(params);
      return buildCreateMessageRequest(ctx.baseUrl, {
        mailboxUrn: mailboxURN,
        text,
        hostRecipientUrns: [],
        conversationUrn: convUrn,
      });
    },
    parseResponse(res, params) {
      assertStatus(res);
      const convUrn = reqConversationUrn(params);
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
    name: "messaging.create_conversation",
    auth: "user",
    description: "Start a new messaging conversation with one or more recipient profile URNs (POST).",
    buildRequest(params, ctx) {
      const mailboxURN = reqMailboxUrn(params);
      const text = reqString(params, "text", 8000);
      const rawRecipients = params.recipients;
      if (!Array.isArray(rawRecipients) || rawRecipients.length === 0) {
        throw new LinkError("invalid_params", "recipients must be a non-empty array of profile URNs");
      }
      const recipients: string[] = [];
      for (const r of rawRecipients) {
        if (typeof r !== "string" || !FSD_PROFILE_URN_RE.test(r.trim())) {
          throw new LinkError(
            "invalid_params",
            "every recipient must be a valid urn:li:fsd_profile: URN",
          );
        }
        recipients.push(r.trim());
      }
      return buildCreateMessageRequest(ctx.baseUrl, {
        mailboxUrn: mailboxURN,
        text,
        hostRecipientUrns: recipients,
      });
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
      const convUrn = reqConversationUrn(params);
      return {
        method: "GET",
        url:
          `${ctx.baseUrl}/voyager/api/voyagerMessagingGraphQL/graphql` +
          `?queryId=${SEEN_RECEIPTS_QUERY_ID}` +
          `&variables=(conversationUrn:${encodeURIComponent(convUrn)})`,
        headers: cloneHeaders(VOYAGER_HEADERS),
      };
    },
    parseResponse(res, params) {
      const result = parseGraphqlPassthrough(res);
      const convUrn = reqConversationUrn(params);
      return {
        conversation_urn: convUrn,
        ...result,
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
        url: `${ctx.baseUrl}/voyager/api/graphql?includeWebMetadata=true&variables=()&queryId=${MESSAGING_SETTINGS_QUERY_ID}`,
        headers: cloneHeaders(VOYAGER_HEADERS),
      };
    },
    parseResponse(res) {
      return parseGraphqlPassthrough(res);
    },
  },
  {
    name: "messaging.away_status",
    auth: "user",
    description: "Fetch away / out-of-office messaging status for the authenticated user.",
    buildRequest(_params, ctx) {
      return {
        method: "GET",
        url: `${ctx.baseUrl}/voyager/api/graphql?includeWebMetadata=true&queryId=${AWAY_STATUS_QUERY_ID}`,
        headers: cloneHeaders(VOYAGER_HEADERS),
      };
    },
    parseResponse(res) {
      return parseGraphqlPassthrough(res);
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
        if (typeof u !== "string" || !FSD_PROFILE_URN_RE.test(u.trim())) {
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
      return parseGraphqlPassthrough(res);
    },
  },
];
