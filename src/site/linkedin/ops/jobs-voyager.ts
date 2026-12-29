import { LinkError } from "../../../errors.js";
import type { SiteOperation, SiteResponse } from "../../contracts.js";
import {
  JOBS_DECORATION_ID,
  type JsonRecord,
  type NormalizedJobCard,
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
  pagingInfo,
  parseGraphqlPassthrough,
  parseJSON,
  reqAliasNumericID,
  reqString,
  resolveRef,
  strProp,
  textOf,
  unwrapJobCardUnion,
  urnID,
} from "../common.js";

const STAGE_MAP: Readonly<Record<string, string>> = {
  saved: "SAVED",
  applied: "APPLIED",
  interview: "INTERVIEW",
  archived: "ARCHIVED",
};

const PREFS_QUERY_ID = "voyagerJobsDashJobSeekerPreferences.53d4a0b454b82ce339abf8afc2c65190";

interface ParsedCardEntry {
  job: NormalizedJobCard;
  state: string;
  closed: boolean;
}

function readCardState(card: JsonRecord | undefined, byUrn: Record<string, JsonRecord>): {
  state: string;
  closed: boolean;
} {
  if (!card) return { state: "", closed: false };
  const jobPosting =
    (card["*jobPosting"] ? asRecord(resolveRef(card["*jobPosting"], byUrn)) : null) ??
    asRecord(card.jobPosting);
  const rawState =
    strProp(card, "jobState") ||
    strProp(card, "applicationState") ||
    strProp(card, "state") ||
    strProp(card, "stage") ||
    strProp(card, "status") ||
    strProp(jobPosting, "jobState") ||
    strProp(jobPosting, "applicationState") ||
    strProp(jobPosting, "state") ||
    strProp(jobPosting, "status");
  const closed = card.closed === true || jobPosting?.closed === true;
  return { state: rawState.trim().toUpperCase(), closed };
}

function matchesTrackerStage(entry: ParsedCardEntry, stageCode: string): boolean {
  if (stageCode === "INTERVIEW") {
    return entry.state.includes("INTERVIEW");
  }
  if (stageCode === "ARCHIVED") {
    return (
      entry.closed ||
      entry.state.includes("ARCHIV") ||
      entry.state.includes("CLOSED") ||
      entry.state.includes("EXPIRED")
    );
  }
  return true;
}

function parseJobCardEntries(
  res: SiteResponse,
  start: number,
  count: number,
  baseUrl: string,
): { entries: ParsedCardEntry[]; start: number; total: number | null } {
  assertStatus(res);
  const payload = parseJSON(res.body);
  const byUrn = indexIncluded(payload);
  const elements = extractElements(payload, byUrn);

  const entries: ParsedCardEntry[] = [];
  for (const raw of elements) {
    const el = asRecord(raw);
    const card = el ? unwrapJobCardUnion(el, byUrn) : undefined;
    const job = normalizeJobCard(card, byUrn, baseUrl);
    if (!job) continue;

    const savedAt = numProp(card, "savedAt");
    const appliedAt = numProp(card, "appliedAt");
    job.updated_at = savedAt ?? appliedAt ?? job.listed_at;

    const meta = readCardState(card, byUrn);
    entries.push({ job, state: meta.state, closed: meta.closed });
  }

  const paging = pagingInfo(payload, start, count);
  return {
    entries,
    start: paging.start,
    total: paging.total,
  };
}

function parseJobCards(
  res: SiteResponse,
  start: number,
  count: number,
  stage: string,
  baseUrl: string,
) {
  const parsed = parseJobCardEntries(res, start, count, baseUrl);
  const items = parsed.entries.map((entry) => {
    if (stage) entry.job.stage = stage;
    return entry.job;
  });
  return {
    items,
    start: parsed.start,
    count: items.length,
    total: parsed.total,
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
    description:
      "List tracked jobs for the authenticated user via Voyager JSON (supports saved and applied collections; interview/archived map from appliedJobs and filter when state metadata is present).",
    buildRequest(params, ctx) {
      const stageCode = optEnum(params, "stage", STAGE_MAP, "SAVED");
      const count = optInt(params, "count", 20, 1, 50);
      const start = optInt(params, "start", 0, 0, 1000);
      // LinkedIn's JOB_SEARCH_PAGE_JOB_FILTER only exposes savedJobs and appliedJobs.
      // Route post-application stages (applied/interview/archived) to appliedJobs instead of savedJobs.
      const filterKey = stageCode === "SAVED" ? "savedJobs" : "appliedJobs";
      return {
        method: "GET",
        url:
          `${ctx.baseUrl}/voyager/api/voyagerJobsDashJobCards?decorationId=${JOBS_DECORATION_ID}` +
          `&count=${count}&q=jobSearch&query=(origin:JOB_SEARCH_PAGE_JOB_FILTER,selectedFilters:(` +
          `${filterKey}:List(true)))&start=${start}`,
        headers: cloneHeaders(VOYAGER_HEADERS),
      };
    },
    parseResponse(res, params, ctx) {
      const stageCode = optEnum(params, "stage", STAGE_MAP, "SAVED");
      const count = optInt(params, "count", 20, 1, 50);
      const start = optInt(params, "start", 0, 0, 1000);
      const parsed = parseJobCardEntries(res, start, count, ctx.baseUrl);

      if (stageCode === "SAVED" || stageCode === "APPLIED") {
        const stage = stageCode.toLowerCase();
        const items = parsed.entries.map((entry) => {
          entry.job.stage = stage;
          return entry.job;
        });
        return {
          items,
          start: parsed.start,
          count: items.length,
          total: parsed.total,
          stage,
        };
      }

      const hasStateMetadata = parsed.entries.some((e) => e.state !== "" || e.closed);
      if (hasStateMetadata) {
        const stage = stageCode.toLowerCase();
        const items = parsed.entries
          .filter((entry) => matchesTrackerStage(entry, stageCode))
          .map((entry) => {
            entry.job.stage = stage;
            return entry.job;
          });
        return {
          items,
          start: parsed.start,
          count: items.length,
          total: items.length,
          stage,
        };
      }

      // When Voyager returns appliedJobs without granular state metadata, report the honest collection.
      const items = parsed.entries.map((entry) => {
        entry.job.stage = "applied";
        return entry.job;
      });
      return {
        items,
        start: parsed.start,
        count: items.length,
        total: parsed.total,
        stage: "applied",
      };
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
          `${ctx.baseUrl}/voyager/api/voyagerJobsDashJobCards?decorationId=${JOBS_DECORATION_ID}` +
          `&count=${count}&q=jobSearch&query=(origin:JOBS_HOME_JYMBII)&start=${start}`,
        headers: cloneHeaders(VOYAGER_HEADERS),
      };
    },
    parseResponse(res, params, ctx) {
      const count = optInt(params, "count", 20, 1, 50);
      const start = optInt(params, "start", 0, 0, 1000);
      return parseJobCards(res, start, count, "", ctx.baseUrl);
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
    parseResponse(res, params, ctx) {
      assertStatus(res);
      const id = reqAliasNumericID(params, "id", "job_id");
      const origin = ctx.baseUrl.replace(/\/+$/, "");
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
        url: `${origin}/jobs/view/${id}/`,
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
      return parseGraphqlPassthrough(res);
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
