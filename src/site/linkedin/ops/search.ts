import type { SiteOperation } from "../../contracts.js";
import {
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
  optInt,
  optNumericID,
  pagingInfo,
  parseJSON,
  reqString,
  resolveRef,
  strProp,
  textOf,
  urnID,
} from "../common.js";

interface SearchTarget {
  op: string;
  category: string;
  resultType: string;
  description: string;
  supportsPeopleFilters?: boolean;
}

const SEARCH_TARGETS: readonly SearchTarget[] = [
  {
    op: "search.people",
    category: "people",
    resultType: "PEOPLE",
    description: "Search LinkedIn people via Voyager GraphQL.",
    supportsPeopleFilters: true,
  },
  {
    op: "search.companies",
    category: "companies",
    resultType: "COMPANIES",
    description: "Search LinkedIn companies via Voyager GraphQL.",
  },
  {
    op: "search.posts",
    category: "posts",
    resultType: "CONTENT",
    description: "Search LinkedIn posts/content via Voyager GraphQL.",
  },
  {
    op: "search.schools",
    category: "schools",
    resultType: "SCHOOLS",
    description: "Search LinkedIn schools via Voyager GraphQL.",
  },
  {
    op: "search.groups",
    category: "groups",
    resultType: "GROUPS",
    description: "Search LinkedIn groups via Voyager GraphQL.",
  },
  {
    op: "search.events",
    category: "events",
    resultType: "EVENTS",
    description: "Search LinkedIn events via Voyager GraphQL.",
  },
  {
    op: "search.all",
    category: "all",
    resultType: "ALL",
    description: "Run a blended LinkedIn search across all entity types via Voyager GraphQL.",
  },
];

interface NormalizedSearchItem {
  urn: string;
  id: string;
  title: string;
  subtitle: string;
  secondary_subtitle: string;
  summary: string;
  url: string;
  image_url: string;
}

function normalizeEntityResult(
  raw: unknown,
  byUrn: Record<string, JsonRecord>,
  baseUrl: string,
): NormalizedSearchItem | null {
  let item = asRecord(resolveRef(raw, byUrn));
  if (!item) return null;

  const inner = asRecord(item.item);
  if (inner) {
    if (inner.entityResult) {
      item = asRecord(resolveRef(inner.entityResult, byUrn));
    } else if (inner["*entityResult"]) {
      item = asRecord(resolveRef(inner["*entityResult"], byUrn));
    }
  } else if (item["*entityResult"]) {
    item = asRecord(resolveRef(item["*entityResult"], byUrn));
  }
  if (!item) return null;

  const title = textOf(item.title);
  const rawUrl = strProp(item, "navigationUrl");
  const origin = baseUrl.replace(/\/+$/, "");
  const url =
    rawUrl.startsWith("/") && !rawUrl.startsWith("//") ? `${origin}${rawUrl}` : rawUrl;
  const urn = strProp(item, "trackingUrn") || strProp(item, "entityUrn");
  if (!title && !url && !urn) return null;

  return {
    urn,
    id: urnID(urn),
    title,
    subtitle: textOf(item.primarySubtitle),
    secondary_subtitle: textOf(item.secondarySubtitle),
    summary: textOf(item.summary),
    url,
    image_url: imageURL(item.image),
  };
}

function extractSearchItems(
  payload: JsonRecord,
  byUrn: Record<string, JsonRecord>,
  baseUrl: string,
): NormalizedSearchItem[] {
  const outerData = asRecord(payload.data);
  const innerData = asRecord(outerData?.data);
  const gqlRoot =
    asRecord(innerData?.searchDashClustersByAll) ??
    asRecord(innerData?.searchDashClustersByByAll);

  let clusters: unknown[];
  if (gqlRoot && Array.isArray(gqlRoot.elements)) {
    clusters = gqlRoot.elements;
  } else if (gqlRoot && Array.isArray(gqlRoot["*elements"])) {
    clusters = gqlRoot["*elements"].map((ref) => resolveRef(ref, byUrn));
  } else {
    clusters = extractElements(payload, byUrn);
  }

  const out: NormalizedSearchItem[] = [];
  const seen = new Set<string>();
  const pushNormalized = (n: NormalizedSearchItem | null) => {
    if (!n) return;
    const key = n.urn || n.url || n.title;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(n);
  };

  for (const rawCluster of clusters) {
    const el = asRecord(resolveRef(rawCluster, byUrn));
    if (!el) continue;
    if (Array.isArray(el.items)) {
      for (const it of el.items) {
        pushNormalized(normalizeEntityResult(it, byUrn, baseUrl));
      }
    } else {
      pushNormalized(normalizeEntityResult(el, byUrn, baseUrl));
    }
  }

  // Fallback: collect EntityResultViewModel entities directly from normalized included graph.
  if (out.length === 0) {
    for (const raw of asArray(payload.included)) {
      const inc = asRecord(raw);
      if (
        inc &&
        (inc.$type === "com.linkedin.voyager.dash.search.EntityResultViewModel" ||
          (inc.title && inc.navigationUrl))
      ) {
        pushNormalized(normalizeEntityResult(inc, byUrn, baseUrl));
      }
    }
  }

  return out;
}

export const searchOperations: SiteOperation[] = SEARCH_TARGETS.map((spec) => ({
  name: spec.op,
  auth: "pool",
  description: spec.description,
  buildRequest(params, ctx) {
    const q = reqString(params, "q", 240);
    const start = optInt(params, "start", 0, 0, 1000);
    optInt(params, "count", 10, 1, 50);

    const queryParts: string[] = [];
    if (spec.resultType !== "ALL") {
      queryParts.push(`(key:resultType,value:List(${spec.resultType}))`);
    }
    if (spec.supportsPeopleFilters) {
      const companyId = optNumericID(params, "current_company_id");
      const geoId = optNumericID(params, "geo_id");
      if (companyId !== null) {
        queryParts.push(`(key:currentCompany,value:List(${companyId}))`);
      }
      if (geoId !== null) {
        queryParts.push(`(key:geoUrn,value:List(${geoId}))`);
      }
    }

    let innerQuery = `(keywords:${encodeRestliValue(q)},flagshipSearchIntent:SEARCH_SRP`;
    if (queryParts.length > 0) {
      innerQuery += `,queryParameters:List(${queryParts.join(",")})`;
    }
    innerQuery += ",includeFiltersInResponse:false)";

    const variables = `(start:${start},origin:GLOBAL_SEARCH_HEADER,query:${innerQuery})`;

    return {
      method: "GET",
      url: `${ctx.baseUrl}/voyager/api/graphql?variables=${variables}&queryId=${SEARCH_QUERY_ID}`,
      headers: cloneHeaders(VOYAGER_HEADERS),
    };
  },
  parseResponse(res, params, ctx) {
    assertStatus(res);
    const q = reqString(params, "q", 240);
    const start = optInt(params, "start", 0, 0, 1000);
    const count = optInt(params, "count", 10, 1, 50);
    const payload = parseJSON(res.body);
    const byUrn = indexIncluded(payload);

    let items = extractSearchItems(payload, byUrn, ctx.baseUrl);
    if (items.length > count) items = items.slice(0, count);

    const paging = pagingInfo(payload, start, count);
    return {
      query: q,
      category: spec.category,
      items,
      start: paging.start,
      count: items.length,
      total: paging.total,
    };
  },
}));
