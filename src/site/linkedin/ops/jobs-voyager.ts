import { LinkError } from "../../../errors.js";
import type { SiteOperation, SiteResponse } from "../../contracts.js";
import {
  VOYAGER_HEADERS,
  asRecord,
  assertStatus,
  cloneHeaders,
  encodeRestliValue,
  extractElements,
  indexIncluded,
  normalizeJobCard,
  numProp,
  optEnum,
  optInt,
  optString,
  pagingInfo,
  parseJSON,
  reqAliasNumericID,
  reqString,
  resolveRef,
  strProp,
  textOf,
  urnID,
} from "../common.js";

const STAGE_MAP: Readonly<Record<string, string>> = {
  saved: "SAVED",
  applied: "APPLIED",
  interview: "INTERVIEW",
  archived: "ARCHIVED",
};

const DECORATION_ID = "com.linkedin.voyager.dash.deco.jobs.search.JobSearchCardsCollection-220";
const PREFS_QUERY_ID = "voyagerJobsDashJobSeekerPreferences.53d4a0b454b82ce339abf8afc2c65190";

function parseJobCards(res: SiteResponse, start: number, count: number, stage: string) {
  assertStatus(res);
  const payload = parseJSON(res.body);
  const byUrn = indexIncluded(payload);
  const elements = extractElements(payload, byUrn);

  const items = [];
  for (const raw of elements) {
    const el = asRecord(raw);
    const union = asRecord(el?.jobCardUnion);
    const cardRef = union?.["*jobPostingCard"] ?? union?.jobPostingCard;
    const card = asRecord(cardRef ? resolveRef(cardRef, byUrn) : el);
    const job = normalizeJobCard(card, byUrn);
    if (!job) continue;

    if (stage) job.stage = stage;
    const savedAt = numProp(card, "savedAt");
    const appliedAt = numProp(card, "appliedAt");
    job.updated_at = savedAt ?? appliedAt ?? job.listed_at;
    items.push(job);
  }

  const paging = pagingInfo(payload, start, count);
  return {
    items,
    start: paging.start,
    count: items.length,
    total: paging.total,
  };
}

function makeTypeaheadOp(name: string, hitType: "GEO" | "COMPANY", description: string): SiteOperation {
  return {
    name,
    auth: "pool",
    description,
    buildRequest(params, ctx) {
      const q = reqString(params, "q", 120);
      return {
        method: "GET",
        url: `${ctx.baseUrl}/voyager/api/typeahead/hitsV2`,
        query: { keywords: q, origin: "OTHER", q: "type", type: hitType },
        headers: cloneHeaders(VOYAGER_HEADERS),
      };
    },
    parseResponse(res, params) {
      assertStatus(res);
      const q = reqString(params, "q", 120);
      const payload = parseJSON(res.body);
      const byUrn = indexIncluded(payload);
      const items = [];
      for (const raw of extractElements(payload, byUrn)) {
        const hit = asRecord(raw);
        if (!hit) continue;
        const hitInfo = asRecord(hit.hitInfo);
        const urn = strProp(hit, "targetUrn") || strProp(hit, "entityUrn") || strProp(hitInfo, "id");
        items.push({
          id: urnID(urn),
          urn,
          text: textOf(hit.text),
          subtext: textOf(hit.subtext),
        });
      }
      return { query: q, items, count: items.length };
    },
  };
}

export const jobsVoyagerOperations: SiteOperation[] = [
  {
    name: "jobs.tracker",
    auth: "user",
    description: "List saved or applied jobs for the authenticated user via Voyager JSON.",
    buildRequest(params, ctx) {
      const stageCode = optEnum(params, "stage", STAGE_MAP, "SAVED");
      const count = optInt(params, "count", 20, 1, 50);
      const start = optInt(params, "start", 0, 0, 1000);
      const filterKey = stageCode === "APPLIED" ? "appliedJobs" : "savedJobs";
      return {
        method: "GET",
        url:
          `${ctx.baseUrl}/voyager/api/voyagerJobsDashJobCards?decorationId=${DECORATION_ID}` +
          `&count=${count}&q=jobSearch&query=(origin:JOB_SEARCH_PAGE_JOB_FILTER,selectedFilters:(` +
          `${filterKey}:List(true)))&start=${start}`,
        headers: cloneHeaders(VOYAGER_HEADERS),
      };
    },
    parseResponse(res, params) {
      const stage = (optString(params, "stage", 32) ?? "saved").toLowerCase();
      const count = optInt(params, "count", 20, 1, 50);
      const start = optInt(params, "start", 0, 0, 1000);
      return { ...parseJobCards(res, start, count, stage), stage };
    },
  },
  {
    name: "jobs.recommended",
    auth: "user",
    description: "List recommended job cards for the authenticated user via Voyager JSON.",
    buildRequest(params, ctx) {
      const count = optInt(params, "count", 20, 1, 50);
      const start = optInt(params, "start", 0, 0, 1000);
      return {
        method: "GET",
        url:
          `${ctx.baseUrl}/voyager/api/voyagerJobsDashJobCards?decorationId=${DECORATION_ID}` +
          `&count=${count}&q=jobSearch&query=(origin:JOBS_HOME_JYMBII)&start=${start}`,
        headers: cloneHeaders(VOYAGER_HEADERS),
      };
    },
    parseResponse(res, params) {
      const count = optInt(params, "count", 20, 1, 50);
      const start = optInt(params, "start", 0, 0, 1000);
      return parseJobCards(res, start, count, "");
    },
  },
  {
    name: "jobs.detail",
    auth: "pool",
    description: "Fetch full job posting JSON via the authenticated Voyager API.",
    buildRequest(params, ctx) {
      const id = reqAliasNumericID(params, "id", "job_id");
      return {
        method: "GET",
        url: `${ctx.baseUrl}/voyager/api/jobs/jobPostings/${id}`,
        headers: cloneHeaders(VOYAGER_HEADERS),
      };
    },
    parseResponse(res, params) {
      assertStatus(res);
      const id = reqAliasNumericID(params, "id", "job_id");
      const payload = parseJSON(res.body);
      const byUrn = indexIncluded(payload);
      const data = asRecord(payload.data) ?? payload;
      if (!data) {
        throw new LinkError("not_found", `job '${id}' not found`);
      }

      let companyName = "";
      const companyDetails = asRecord(data.companyDetails) ?? {};
      const postingCompany = asRecord(companyDetails["com.linkedin.voyager.jobs.JobPostingCompany"]);
      const companyRef = companyDetails["*company"] ?? postingCompany?.["*company"];
      if (companyRef) {
        const co = asRecord(resolveRef(companyRef, byUrn));
        if (co) companyName = textOf(co.name);
      }
      if (!companyName) {
        const postingCompanyName = asRecord(
          companyDetails["com.linkedin.voyager.jobs.JobPostingCompanyName"],
        );
        if (postingCompanyName) companyName = textOf(postingCompanyName.companyName);
      }

      return {
        id,
        urn: strProp(data, "entityUrn") || `urn:li:fsd_jobPosting:${id}`,
        title: textOf(data.title),
        company: companyName,
        location: textOf(data.formattedLocation),
        description: textOf(data.description),
        work_remote_allowed: data.workRemoteAllowed === true,
        listed_at: numProp(data, "listedAt"),
        expire_at: numProp(data, "expireAt"),
        applies: numProp(data, "applies"),
        views: numProp(data, "views"),
        url: `https://www.linkedin.com/jobs/view/${id}/`,
      };
    },
  },
  makeTypeaheadOp(
    "jobs.locations",
    "GEO",
    "Autocomplete job locations (geoIds) via Voyager typeahead JSON.",
  ),
  makeTypeaheadOp(
    "jobs.companies",
    "COMPANY",
    "Autocomplete companies (organization IDs) via Voyager typeahead JSON.",
  ),
  {
    name: "jobs.preferences",
    auth: "user",
    description: "Fetch job seeker preferences for the authenticated user via Voyager GraphQL.",
    buildRequest(_params, ctx) {
      return {
        method: "GET",
        url: `${ctx.baseUrl}/voyager/api/graphql?includeWebMetadata=true&variables=()&queryId=${PREFS_QUERY_ID}`,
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
    name: "jobs.save",
    auth: "user",
    description: "Save a job posting for the authenticated user (POST).",
    buildRequest(params, ctx) {
      const id = reqAliasNumericID(params, "id", "job_id");
      const saveUrn = `urn:li:fsd_saveState:(SAVE,urn:li:fsd_jobPosting:${id})`;
      const headers = cloneHeaders(VOYAGER_HEADERS);
      headers["content-type"] = "application/json";
      return {
        method: "POST",
        url: `${ctx.baseUrl}/voyager/api/voyagerFeedDashSaveStates/${encodeRestliValue(saveUrn)}`,
        headers,
        body: JSON.stringify({ saved: true }),
      };
    },
    parseResponse(res, params) {
      assertStatus(res);
      return { id: reqAliasNumericID(params, "id", "job_id"), saved: true };
    },
  },
  {
    name: "jobs.unsave",
    auth: "user",
    description: "Remove a saved job posting for the authenticated user (DELETE).",
    buildRequest(params, ctx) {
      const id = reqAliasNumericID(params, "id", "job_id");
      const saveUrn = `urn:li:fsd_saveState:(SAVE,urn:li:fsd_jobPosting:${id})`;
      return {
        method: "DELETE",
        url: `${ctx.baseUrl}/voyager/api/voyagerFeedDashSaveStates/${encodeRestliValue(saveUrn)}`,
        headers: cloneHeaders(VOYAGER_HEADERS),
      };
    },
    parseResponse(res, params) {
      assertStatus(res);
      return { id: reqAliasNumericID(params, "id", "job_id"), saved: false };
    },
  },
];
