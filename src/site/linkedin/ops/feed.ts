import { LinkError } from "../../../errors.js";
import type { SiteOperation } from "../../contracts.js";
import {
  type JsonRecord,
  VOYAGER_HEADERS,
  asArray,
  asRecord,
  assertStatus,
  cloneHeaders,
  extractActivityURN,
  extractElements,
  indexIncluded,
  miniProfileSummary,
  normalizePost,
  numProp,
  optEnum,
  optInt,
  optString,
  pagingInfo,
  parseJSON,
  reqString,
  resolveRef,
  strProp,
  textOf,
  urnID,
} from "../common.js";

const SORT_MAP: Readonly<Record<string, string>> = {
  top: "RELEVANCE",
  recent: "REV_CHRON",
};

const VISIBILITY_MAP: Readonly<Record<string, string>> = {
  anyone: "ANYONE",
  connections: "CONNECTIONS_ONLY",
};

const REACTION_TYPES: Readonly<Record<string, string>> = {
  like: "LIKE",
  praise: "PRAISE",
  celebrate: "PRAISE",
  empathy: "EMPATHY",
  love: "EMPATHY",
  interest: "INTEREST",
  insightful: "INTEREST",
  appreciation: "APPRECIATION",
  support: "APPRECIATION",
  entertainment: "ENTERTAINMENT",
  funny: "ENTERTAINMENT",
};

function normalizeComment(raw: unknown, byUrn: Record<string, JsonRecord>) {
  const c = asRecord(resolveRef(raw, byUrn));
  if (!c) return null;

  const commenter = c.commenter ? asRecord(resolveRef(c.commenter, byUrn)) : null;
  let author: unknown = null;
  if (commenter) {
    if (commenter["*miniProfile"] || commenter.miniProfile) {
      author = miniProfileSummary(commenter["*miniProfile"] ?? commenter.miniProfile, byUrn);
    } else {
      author = {
        name: textOf(commenter.name) || textOf(commenter.title),
        headline: textOf(commenter.subtitle),
      };
    }
  }

  const commentV2 = asRecord(c.commentV2);
  const text =
    (commentV2 && textOf(commentV2.text)) || textOf(c.comment) || textOf(c.message);
  const socialDetail = c["*socialDetail"]
    ? asRecord(resolveRef(c["*socialDetail"], byUrn))
    : asRecord(c.socialDetail);
  let counts =
    socialDetail && socialDetail.totalSocialActivityCounts
      ? asRecord(resolveRef(socialDetail.totalSocialActivityCounts, byUrn))
      : null;
  if (!counts && socialDetail && socialDetail["*totalSocialActivityCounts"]) {
    counts = asRecord(resolveRef(socialDetail["*totalSocialActivityCounts"], byUrn));
  }

  return {
    urn: strProp(c, "entityUrn") || strProp(c, "urn"),
    author,
    text,
    created_at: numProp(c, "createdAt"),
    likes_count: numProp(counts, "numLikes") ?? numProp(c, "numLikes") ?? 0,
  };
}

export const feedOperations: SiteOperation[] = [
  {
    name: "feed.list",
    auth: "user",
    description: "List home feed updates for the authenticated user.",
    buildRequest(params, ctx) {
      const count = optInt(params, "count", 20, 1, 30);
      const start = optInt(params, "start", 0, 0, 1000);
      const sortOrder = optEnum(params, "sort", SORT_MAP, "RELEVANCE");
      return {
        method: "GET",
        url: `${ctx.baseUrl}/voyager/api/feed/updatesV2`,
        query: {
          q: "feed",
          sortOrder,
          count: String(count),
          start: String(start),
        },
        headers: cloneHeaders(VOYAGER_HEADERS),
      };
    },
    parseResponse(res, params) {
      assertStatus(res);
      const count = optInt(params, "count", 20, 1, 30);
      const start = optInt(params, "start", 0, 0, 1000);
      const sort = optString(params, "sort", 32) ?? "top";
      const payload = parseJSON(res.body);
      const byUrn = indexIncluded(payload);

      const items = [];
      for (const raw of extractElements(payload, byUrn)) {
        const post = normalizePost(raw, byUrn);
        if (post) items.push(post);
      }
      const paging = pagingInfo(payload, start, count);
      return {
        sort: sort.toLowerCase(),
        items,
        start: paging.start,
        count: items.length,
        total: paging.total,
      };
    },
  },
  {
    name: "post.get",
    auth: "pool",
    description: "Fetch a single LinkedIn post by activity ID or URN.",
    buildRequest(params, ctx) {
      const urn = extractActivityURN(params, "id");
      return {
        method: "GET",
        url: `${ctx.baseUrl}/voyager/api/feed/updates/${encodeURIComponent(urn)}`,
        headers: cloneHeaders(VOYAGER_HEADERS),
      };
    },
    parseResponse(res, params) {
      assertStatus(res);
      const urn = extractActivityURN(params, "id");
      const payload = parseJSON(res.body);
      const byUrn = indexIncluded(payload);

      let candidate: unknown = asRecord(payload.data) ?? payload;
      const candObj = asRecord(candidate);
      const starEls = asArray(candObj?.["*elements"]);
      if (starEls.length > 0) {
        candidate = resolveRef(starEls[0], byUrn);
      } else if (Array.isArray(payload.elements) && payload.elements.length > 0) {
        candidate = resolveRef(payload.elements[0], byUrn);
      } else if (
        candObj &&
        !candObj.urn &&
        !candObj.entityUrn &&
        !candObj.commentary &&
        !candObj.actor
      ) {
        candidate = byUrn[urn] ?? null;
      }

      const post = normalizePost(candidate, byUrn);
      if (!post || (!post.urn && !post.text && !post.author.name)) {
        throw new LinkError("not_found", `post '${urn}' not found`);
      }
      if (!post.urn) {
        post.urn = urn;
        post.id = urnID(urn);
        post.url = `https://www.linkedin.com/feed/update/${urn}/`;
      }
      return post;
    },
  },
  {
    name: "post.comments",
    auth: "pool",
    description: "List comments on a LinkedIn post.",
    buildRequest(params, ctx) {
      const urn = extractActivityURN(params, "id");
      const count = optInt(params, "count", 20, 1, 50);
      const start = optInt(params, "start", 0, 0, 1000);
      return {
        method: "GET",
        url: `${ctx.baseUrl}/voyager/api/feed/comments`,
        query: {
          q: "comments",
          updateId: urn,
          count: String(count),
          start: String(start),
        },
        headers: cloneHeaders(VOYAGER_HEADERS),
      };
    },
    parseResponse(res, params) {
      assertStatus(res);
      const urn = extractActivityURN(params, "id");
      const count = optInt(params, "count", 20, 1, 50);
      const start = optInt(params, "start", 0, 0, 1000);
      const payload = parseJSON(res.body);
      const byUrn = indexIncluded(payload);

      const items = [];
      for (const raw of extractElements(payload, byUrn)) {
        const comment = normalizeComment(raw, byUrn);
        if (comment) items.push(comment);
      }
      const paging = pagingInfo(payload, start, count);
      return {
        post_id: urnID(urn),
        urn,
        items,
        start: paging.start,
        count: items.length,
        total: paging.total,
      };
    },
  },
  {
    name: "post.reactions",
    auth: "pool",
    description: "List reactions on a LinkedIn post.",
    buildRequest(params, ctx) {
      const urn = extractActivityURN(params, "id");
      const count = optInt(params, "count", 20, 1, 50);
      const start = optInt(params, "start", 0, 0, 1000);
      return {
        method: "GET",
        url: `${ctx.baseUrl}/voyager/api/voyagerSocialDashReactions`,
        query: {
          q: "reactionType",
          threadUrn: urn,
          count: String(count),
          start: String(start),
        },
        headers: cloneHeaders(VOYAGER_HEADERS),
      };
    },
    parseResponse(res, params) {
      assertStatus(res);
      const urn = extractActivityURN(params, "id");
      const count = optInt(params, "count", 20, 1, 50);
      const start = optInt(params, "start", 0, 0, 1000);
      const payload = parseJSON(res.body);
      const byUrn = indexIncluded(payload);

      const items = [];
      for (const raw of extractElements(payload, byUrn)) {
        const r = asRecord(raw);
        if (!r) continue;
        const lockup = asRecord(r.reactorLockup);
        const actor = lockup
          ? {
              name: textOf(lockup.title),
              headline: textOf(lockup.subtitle),
              url: strProp(lockup, "navigationUrl"),
            }
          : null;
        items.push({
          urn: strProp(r, "entityUrn"),
          reaction_type: strProp(r, "reactionType"),
          actor,
        });
      }
      const paging = pagingInfo(payload, start, count);
      return {
        post_id: urnID(urn),
        urn,
        items,
        start: paging.start,
        count: items.length,
        total: paging.total,
      };
    },
  },
  {
    name: "post.create",
    auth: "user",
    description: "Publish a new text post for the authenticated user (POST).",
    buildRequest(params, ctx) {
      const text = reqString(params, "text", 3000);
      const visibility = optEnum(params, "visibility", VISIBILITY_MAP, "ANYONE");
      const headers = cloneHeaders(VOYAGER_HEADERS);
      headers["content-type"] = "application/json";
      return {
        method: "POST",
        url: `${ctx.baseUrl}/voyager/api/contentcreation/normShares`,
        headers,
        body: JSON.stringify({
          visibleToConnectionsOnly: visibility === "CONNECTIONS_ONLY",
          externalAudienceProviders: [],
          commentaryV2: { text, attributes: [] },
          origin: "FEED",
          allowedCommentersScope: "ALL",
          postState: "PUBLISHED",
        }),
      };
    },
    parseResponse(res) {
      assertStatus(res);
      const payload = res.body ? parseJSON(res.body) : {};
      const data = asRecord(payload.data) ?? payload;
      const urn = strProp(data, "urn") || strProp(data, "entityUrn") || strProp(data, "value");
      return { created: true, urn, id: urn ? urnID(urn) : "" };
    },
  },
  {
    name: "post.delete",
    auth: "user",
    description: "Delete a post authored by the authenticated user (DELETE).",
    buildRequest(params, ctx) {
      const urn = extractActivityURN(params, "id");
      return {
        method: "DELETE",
        url: `${ctx.baseUrl}/voyager/api/contentcreation/normShares/${encodeURIComponent(urn)}`,
        headers: cloneHeaders(VOYAGER_HEADERS),
      };
    },
    parseResponse(res, params) {
      assertStatus(res);
      const urn = extractActivityURN(params, "id");
      return { deleted: true, urn, id: urnID(urn) };
    },
  },
  {
    name: "post.react",
    auth: "user",
    description: "Add a reaction to a LinkedIn post (POST).",
    buildRequest(params, ctx) {
      const urn = extractActivityURN(params, "id");
      const reactionType = optEnum(params, "type", REACTION_TYPES, "LIKE");
      const headers = cloneHeaders(VOYAGER_HEADERS);
      headers["content-type"] = "application/json";
      return {
        method: "POST",
        url: `${ctx.baseUrl}/voyager/api/voyagerSocialDashReactions?threadUrn=${encodeURIComponent(urn)}`,
        headers,
        body: JSON.stringify({ reactionType }),
      };
    },
    parseResponse(res, params) {
      assertStatus(res);
      const urn = extractActivityURN(params, "id");
      const reactionType = optEnum(params, "type", REACTION_TYPES, "LIKE");
      return { reacted: true, urn, type: reactionType };
    },
  },
  {
    name: "post.unreact",
    auth: "user",
    description: "Remove a reaction from a LinkedIn post (DELETE).",
    buildRequest(params, ctx) {
      const urn = extractActivityURN(params, "id");
      return {
        method: "DELETE",
        url: `${ctx.baseUrl}/voyager/api/voyagerSocialDashReactions/${encodeURIComponent(urn)}`,
        headers: cloneHeaders(VOYAGER_HEADERS),
      };
    },
    parseResponse(res, params) {
      assertStatus(res);
      const urn = extractActivityURN(params, "id");
      return { reacted: false, urn };
    },
  },
  {
    name: "post.comment",
    auth: "user",
    description: "Post a comment on a LinkedIn post (POST).",
    buildRequest(params, ctx) {
      const urn = extractActivityURN(params, "id");
      const text = reqString(params, "text", 1250);
      const headers = cloneHeaders(VOYAGER_HEADERS);
      headers["content-type"] = "application/json";
      return {
        method: "POST",
        url: `${ctx.baseUrl}/voyager/api/feed/comments`,
        headers,
        body: JSON.stringify({
          threadId: urn,
          commentV2: { text, attributes: [] },
        }),
      };
    },
    parseResponse(res, params) {
      assertStatus(res);
      const urn = extractActivityURN(params, "id");
      const payload = res.body ? parseJSON(res.body) : {};
      const data = asRecord(payload.data) ?? payload;
      return {
        created: true,
        post_urn: urn,
        comment_urn: strProp(data, "urn"),
      };
    },
  },
];
