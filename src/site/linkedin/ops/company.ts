import { LinkError } from "../../../errors.js";
import type { SiteOperation } from "../../contracts.js";
import {
  JOBS_DECORATION_ID,
  type JsonRecord,
  SEARCH_QUERY_ID,
  VOYAGER_HEADERS,
  asArray,
  asRecord,
  assertStatus,
  cloneHeaders,
  encodeRestliValue,
  extractElements,
  imageURL,
  indexIncluded,
  normalizeJobCard,
  normalizePost,
  numProp,
  optInt,
  optString,
  pagingInfo,
  parseJSON,
  reqAliasNumericID,
  reqSlug,
  resolveRef,
  strProp,
  textOf,
  unwrapJobCardUnion,
  urnID,
} from "../common.js";

const ORG_DECORATION_ID = "com.linkedin.voyager.deco.organization.web.WebFullCompanyMain-12";

function findOrgEntity(
  payload: JsonRecord,
  byUrn: Record<string, JsonRecord>,
): JsonRecord | null {
  for (const raw of extractElements(payload, byUrn)) {
    const el = asRecord(raw);
    if (el && (el.name || el.universalName)) return el;
  }
  for (const raw of asArray(payload.included)) {
    const inc = asRecord(raw);
    if (
      inc?.$type === "com.linkedin.voyager.organization.Company" ||
      inc?.$type === "com.linkedin.voyager.organization.School"
    ) {
      return inc;
    }
  }
  return null;
}

function formatAddress(addrVal: unknown) {
  const addr = asRecord(addrVal);
  if (!addr) return null;
  return {
    city: strProp(addr, "city"),
    state: strProp(addr, "geographicArea"),
    country: strProp(addr, "country"),
    line1: strProp(addr, "line1"),
    postal_code: strProp(addr, "postalCode"),
  };
}

function makeOrgOp(name: string, kind: "company" | "school", description: string): SiteOperation {
  return {
    name,
    auth: "pool",
    description,
    buildRequest(params, ctx) {
      const slug = reqSlug(params, "slug");
      return {
        method: "GET",
        url: `${ctx.baseUrl}/voyager/api/organization/companies`,
        query: {
          q: "universalName",
          universalName: slug,
          decorationId: ORG_DECORATION_ID,
        },
        headers: cloneHeaders(VOYAGER_HEADERS),
      };
    },
    parseResponse(res, params, ctx) {
      assertStatus(res);
      const slug = reqSlug(params, "slug");
      const origin = ctx.baseUrl.replace(/\/+$/, "");
      const payload = parseJSON(res.body);
      const byUrn = indexIncluded(payload);
      const org = findOrgEntity(payload, byUrn);
      if (!org) {
        throw new LinkError("not_found", `${kind} '${slug}' not found`);
      }

      const urn = strProp(org, "entityUrn");
      const id = urnID(urn);
      const universalName = strProp(org, "universalName") || slug;

      const industries: string[] = [];
      for (const rawInd of asArray(org.companyIndustries)) {
        const ind = asRecord(resolveRef(rawInd, byUrn));
        if (ind && (ind.localizedName || ind.name)) {
          industries.push(textOf(ind.localizedName ?? ind.name));
        }
      }

      let followingInfo = org.followingInfo
        ? asRecord(resolveRef(org.followingInfo, byUrn))
        : null;
      if (!followingInfo && org["*followingInfo"]) {
        followingInfo = asRecord(resolveRef(org["*followingInfo"], byUrn));
      }

      const pathPrefix = kind === "school" ? "/school/" : "/company/";
      const foundedOn = asRecord(org.foundedOn);
      const logo = asRecord(org.logo);

      return {
        id,
        urn,
        slug: universalName,
        name: textOf(org.name),
        tagline: textOf(org.tagline),
        description: textOf(org.description),
        website: strProp(org, "companyPageUrl") || strProp(org, "websiteUrl"),
        industries,
        staff_count: numProp(org, "staffCount"),
        staff_range: org.staffCountRange ?? null,
        followers_count: numProp(followingInfo, "followerCount"),
        headquarters: formatAddress(org.headquarter),
        founded_year: numProp(foundedOn, "year"),
        specialities: Array.isArray(org.specialities) ? org.specialities : [],
        url: `${origin}${pathPrefix}${universalName}/`,
        logo_url: imageURL(logo?.image),
      };
    },
  };
}

function makeCompanyFollowOp(name: string, following: boolean, description: string): SiteOperation {
  return {
    name,
    auth: "user",
    description,
    buildRequest(params, ctx) {
      const companyId = reqAliasNumericID(params, "company_id", "id");
      const followUrn = `urn:li:fs_followingInfo:urn:li:company:${companyId}`;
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
      return { company_id: reqAliasNumericID(params, "company_id", "id"), following };
    },
  };
}

export const companyOperations: SiteOperation[] = [
  makeOrgOp("company.get", "company", "Fetch a company profile by universal name slug."),
  makeOrgOp("school.get", "school", "Fetch a school profile by universal name slug."),
  {
    name: "company.jobs",
    auth: "pool",
    description: "List open jobs posted by a company via Voyager JSON.",
    buildRequest(params, ctx) {
      const companyId = reqAliasNumericID(params, "company_id", "id");
      const count = optInt(params, "count", 25, 1, 50);
      const start = optInt(params, "start", 0, 0, 1000);
      return {
        method: "GET",
        url:
          `${ctx.baseUrl}/voyager/api/voyagerJobsDashJobCards?decorationId=${JOBS_DECORATION_ID}` +
          `&q=jobSearch&query=(origin:COMPANY_PAGE_JOBS_CLUSTER_EXPANSION,selectedFilters:(company:List(` +
          `${companyId})),spellCorrectionEnabled:true)&count=${count}&start=${start}`,
        headers: cloneHeaders(VOYAGER_HEADERS),
      };
    },
    parseResponse(res, params, ctx) {
      assertStatus(res);
      const companyId = reqAliasNumericID(params, "company_id", "id");
      const count = optInt(params, "count", 25, 1, 50);
      const start = optInt(params, "start", 0, 0, 1000);
      const payload = parseJSON(res.body);
      const byUrn = indexIncluded(payload);

      const items = [];
      for (const raw of extractElements(payload, byUrn)) {
        const el = asRecord(raw);
        const card = el ? unwrapJobCardUnion(el, byUrn) : undefined;
        const job = normalizeJobCard(card, byUrn, ctx.baseUrl);
        if (job) items.push(job);
      }
      const paging = pagingInfo(payload, start, count);
      return {
        company_id: companyId,
        items,
        start: paging.start,
        count: items.length,
        total: paging.total,
      };
    },
  },
  {
    name: "company.people",
    auth: "pool",
    description: "List people working at a company via Voyager GraphQL search.",
    buildRequest(params, ctx) {
      const companyId = reqAliasNumericID(params, "company_id", "id");
      const start = optInt(params, "start", 0, 0, 1000);
      optInt(params, "count", 10, 1, 50);
      const q = optString(params, "q", 120);
      const kwPart = q ? `keywords:${encodeRestliValue(q)},` : "";
      const variables =
        `(start:${start},origin:FACETED_SEARCH,query:(${kwPart}` +
        `flagshipSearchIntent:SEARCH_SRP,queryParameters:List((key:currentCompany,value:List(` +
        `${companyId})),(key:resultType,value:List(PEOPLE))),includeFiltersInResponse:false))`;
      return {
        method: "GET",
        url: `${ctx.baseUrl}/voyager/api/graphql?variables=${variables}&queryId=${SEARCH_QUERY_ID}`,
        headers: cloneHeaders(VOYAGER_HEADERS),
      };
    },
    parseResponse(res, params, ctx) {
      assertStatus(res);
      const companyId = reqAliasNumericID(params, "company_id", "id");
      const count = optInt(params, "count", 10, 1, 50);
      const start = optInt(params, "start", 0, 0, 1000);
      const payload = parseJSON(res.body);
      const origin = ctx.baseUrl.replace(/\/+$/, "");

      const items: Array<{
        urn: string;
        title: string;
        subtitle: string;
        location: string;
        url: string;
      }> = [];
      for (const raw of asArray(payload.included)) {
        if (items.length >= count) break;
        const inc = asRecord(raw);
        if (
          inc &&
          (inc.$type === "com.linkedin.voyager.dash.search.EntityResultViewModel" ||
            (inc.title && inc.navigationUrl))
        ) {
          const rawUrl = strProp(inc, "navigationUrl");
          const url =
            rawUrl.startsWith("/") && !rawUrl.startsWith("//") ? `${origin}${rawUrl}` : rawUrl;
          items.push({
            urn: strProp(inc, "trackingUrn") || strProp(inc, "entityUrn"),
            title: textOf(inc.title),
            subtitle: textOf(inc.primarySubtitle),
            location: textOf(inc.secondarySubtitle),
            url,
          });
        }
      }
      const paging = pagingInfo(payload, start, count);
      return {
        company_id: companyId,
        items,
        start: paging.start,
        count: items.length,
        total: paging.total,
      };
    },
  },
  {
    name: "company.posts",
    auth: "pool",
    description: "List recent posts published by a company.",
    buildRequest(params, ctx) {
      const slug = reqSlug(params, "slug");
      const count = optInt(params, "count", 10, 1, 30);
      const start = optInt(params, "start", 0, 0, 1000);
      return {
        method: "GET",
        url: `${ctx.baseUrl}/voyager/api/feed/updatesV2`,
        query: {
          q: "companyFeedByUniversalName",
          companyUniversalName: slug,
          moduleKey: "ORGANIZATION_MEMBER_FEED_DESKTOP",
          count: String(count),
          start: String(start),
        },
        headers: cloneHeaders(VOYAGER_HEADERS),
      };
    },
    parseResponse(res, params, ctx) {
      assertStatus(res);
      const slug = reqSlug(params, "slug");
      const count = optInt(params, "count", 10, 1, 30);
      const start = optInt(params, "start", 0, 0, 1000);
      const payload = parseJSON(res.body);
      const byUrn = indexIncluded(payload);

      const items = [];
      for (const raw of extractElements(payload, byUrn)) {
        const post = normalizePost(raw, byUrn, ctx.baseUrl);
        if (post) items.push(post);
      }
      const paging = pagingInfo(payload, start, count);
      return { slug, items, start: paging.start, count: items.length, total: paging.total };
    },
  },
  makeCompanyFollowOp("company.follow", true, "Follow a company (POST)."),
  makeCompanyFollowOp("company.unfollow", false, "Unfollow a company (POST)."),
];
