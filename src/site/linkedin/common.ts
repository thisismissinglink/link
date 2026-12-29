import { LinkError } from "../../errors.js";
import type { SiteResponse } from "../contracts.js";

export type JsonRecord = Record<string, unknown>;

export const SEARCH_QUERY_ID = "voyagerSearchDashClusters.52fec77d08aa4598c8a056ca6bce6c11";
export const JOBS_DECORATION_ID =
  "com.linkedin.voyager.dash.deco.jobs.search.JobSearchCardsCollection-220";

export const VOYAGER_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  accept: "application/vnd.linkedin.normalized+json+2.1",
  "x-restli-protocol-version": "2.0.0",
});

export const GUEST_HTML_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  accept: "text/html,application/xhtml+xml",
  "x-requested-with": "XMLHttpRequest",
});

const HTML_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "-",
  mdash: "--",
  hellip: "...",
  bull: "*",
  middot: "*",
  rsquo: "'",
  lsquo: "'",
  rdquo: '"',
  ldquo: '"',
  laquo: "\u00ab",
  raquo: "\u00bb",
  copy: "(c)",
  reg: "(R)",
  trade: "(TM)",
  deg: "\u00b0",
  pound: "\u00a3",
  euro: "\u20ac",
  yen: "\u00a5",
  aacute: "\u00e1",
  eacute: "\u00e9",
  egrave: "\u00e8",
  iacute: "\u00ed",
  oacute: "\u00f3",
  uacute: "\u00fa",
  ntilde: "\u00f1",
  uuml: "\u00fc",
  ccedil: "\u00e7",
};

export function hasOwn(obj: unknown, key: string): boolean {
  return !!obj && typeof obj === "object" && Object.prototype.hasOwnProperty.call(obj, key);
}

export function isRecord(val: unknown): val is JsonRecord {
  return !!val && typeof val === "object" && !Array.isArray(val);
}

export function asRecord(val: unknown): JsonRecord | null {
  return isRecord(val) ? val : null;
}

export function asArray(val: unknown): unknown[] {
  return Array.isArray(val) ? val : [];
}

export function strProp(obj: JsonRecord | null | undefined, key: string): string {
  const v = obj?.[key];
  return typeof v === "string" ? v : "";
}

export function numProp(obj: JsonRecord | null | undefined, key: string): number | null {
  const v = obj?.[key];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

export function cloneHeaders(base: Readonly<Record<string, string>>): Record<string, string> {
  return { ...base };
}

export function headerLookup(headers: Record<string, string> | undefined, name: string): string {
  if (!headers) return "";
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) {
      return v ?? "";
    }
  }
  return "";
}

export function encodeRestliValue(str: string): string {
  return encodeURIComponent(str.replace(/([():,\\])/g, "\\$1"));
}

function codePointToString(code: number): string {
  if (
    !Number.isInteger(code) ||
    code <= 0 ||
    code > 0x10ffff ||
    (code >= 0xd800 && code <= 0xdfff)
  ) {
    return "";
  }
  return String.fromCodePoint(code);
}

export function decodeHTML(str: unknown): string {
  if (str === null || str === undefined) return "";
  return String(str).replace(
    /&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]+);/g,
    (full, entity: string) => {
      if (entity.startsWith("#")) {
        const code =
          entity.charAt(1).toLowerCase() === "x"
            ? Number.parseInt(entity.slice(2), 16)
            : Number.parseInt(entity.slice(1), 10);
        return codePointToString(code) || full;
      }
      const lower = entity.toLowerCase();
      return hasOwn(HTML_ENTITIES, lower) ? (HTML_ENTITIES[lower] ?? full) : full;
    },
  );
}

export function stripTags(html: unknown): string {
  if (html === null || html === undefined) return "";
  let s = String(html);
  s = s.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ");
  s = s.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ");
  s = s.replace(/<br\s*\/?>/gi, "\n");
  s = s.replace(/<\/(p|div|li|h[1-6]|tr|section|article|ul|ol)>/gi, "\n");
  s = s.replace(/<li\b[^>]*>/gi, "- ");
  s = s.replace(/<\/?(p|div|h[1-6]|tr|td|th|section|article|ul|ol|hr)\b[^>]*>/gi, " ");
  s = s.replace(/<[^>]+>/g, "");
  return decodeHTML(s);
}

export function cleanText(str: unknown): string {
  if (str === null || str === undefined) return "";
  return decodeHTML(String(str))
    .replace(/[\s\u00a0]+/g, " ")
    .trim();
}

export function cleanMultiline(str: unknown): string {
  if (str === null || str === undefined) return "";
  const lines = String(str).replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  for (const raw of lines) {
    const line = raw.replace(/[ \t\u00a0]+/g, " ").trim();
    if (line !== "") out.push(line);
  }
  return out.join("\n");
}

function sanitizeRedirectPath(location: string): string {
  if (!location) return "";
  let s = location.trim();
  const qIdx = s.indexOf("?");
  if (qIdx !== -1) s = s.slice(0, qIdx);
  const hIdx = s.indexOf("#");
  if (hIdx !== -1) s = s.slice(0, hIdx);
  const schemeMatch = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.exec(s);
  if (schemeMatch) {
    const slashIdx = s.indexOf("/", schemeMatch[0].length);
    return slashIdx !== -1 ? s.slice(slashIdx) : "/";
  }
  if (s.startsWith("//")) {
    const protoRelSlash = s.indexOf("/", 2);
    return protoRelSlash !== -1 ? s.slice(protoRelSlash) : "/";
  }
  return s;
}

export interface AssertStatusOptions {
  allowHtml?: boolean;
}

function parseRetryAfter(headers: Record<string, string> | undefined): number | undefined {
  const raw = headerLookup(headers, "retry-after").trim();
  if (!raw) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const seconds = Math.ceil(Number(raw));
    return Number.isFinite(seconds) && seconds > 0 ? seconds : undefined;
  }
  const timestamp = Date.parse(raw);
  if (Number.isNaN(timestamp)) return undefined;
  const deltaSeconds = Math.ceil((timestamp - Date.now()) / 1000);
  return deltaSeconds > 0 ? deltaSeconds : undefined;
}

export function assertStatus(res: SiteResponse, options?: AssertStatusOptions): void {
  if (!res || typeof res.status !== "number") {
    throw new LinkError("contract_violation", "response missing numeric status");
  }
  const { status } = res;
  if (status === 401) {
    throw new LinkError("auth_required", "upstream returned HTTP 401");
  }
  if (status === 403) {
    const lowerBody = typeof res.body === "string" ? res.body.slice(0, 4096).toLowerCase() : "";
    if (
      lowerBody.includes("csrf") ||
      lowerBody.includes("expired") ||
      lowerBody.includes("unauthorized") ||
      lowerBody.includes("not logged in")
    ) {
      throw new LinkError("auth_required", "upstream returned HTTP 403");
    }
    throw new LinkError("forbidden", "upstream returned HTTP 403", {
      status: 403,
      retryable: false,
    });
  }
  if (status === 429 || status === 999) {
    const retryAfter = parseRetryAfter(res.headers);
    throw new LinkError(
      "rate_limited",
      `upstream returned HTTP ${status}`,
      retryAfter !== undefined ? { retryAfter } : {},
    );
  }
  if (status === 404) {
    throw new LinkError("not_found", "upstream returned HTTP 404");
  }
  if (status >= 300 && status < 400) {
    const rawLoc = headerLookup(res.headers, "location");
    const loc = rawLoc.toLowerCase();
    if (
      loc.includes("/login") ||
      loc.includes("/authwall") ||
      loc.includes("/checkpoint")
    ) {
      throw new LinkError("auth_required", "redirected to authentication wall");
    }
    const safePath = sanitizeRedirectPath(rawLoc);
    const suffix = safePath ? ` -> ${safePath}` : "";
    throw new LinkError(
      "contract_violation",
      `unexpected redirect HTTP ${status}${suffix}`,
    );
  }
  if (status >= 500) {
    const retryAfter = status === 503 ? parseRetryAfter(res.headers) : undefined;
    throw new LinkError("upstream_error", `upstream returned HTTP ${status}`, {
      status: 502,
      retryable: true,
      ...(retryAfter !== undefined ? { retryAfter } : {}),
    });
  }
  if (status < 200 || status >= 300) {
    throw new LinkError("contract_violation", `upstream returned HTTP ${status}`);
  }
  if (!options?.allowHtml && typeof res.body === "string") {
    const contentType = headerLookup(res.headers, "content-type").toLowerCase();
    const trimmedStart = res.body.slice(0, 64).trimStart();
    if (contentType.includes("text/html") || trimmedStart.startsWith("<")) {
      const lowerBody = res.body.slice(0, 8192).toLowerCase();
      if (
        lowerBody.includes("/authwall") ||
        lowerBody.includes("/uas/login") ||
        lowerBody.includes("session_redirect") ||
        lowerBody.includes("checkpoint/challenge")
      ) {
        throw new LinkError("auth_required", "authentication wall returned");
      }
    }
  }
}

export function parseJSON(body: string): JsonRecord {
  if (typeof body !== "string" || body.trim() === "") {
    throw new LinkError("contract_violation", "empty JSON response body");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new LinkError("contract_violation", `invalid JSON response: ${msg}`, { cause: error });
  }
  if (!isRecord(parsed)) {
    throw new LinkError("contract_violation", "expected JSON object response");
  }
  return parsed;
}

export function indexIncluded(payload: unknown): Record<string, JsonRecord> {
  const byUrn = Object.create(null) as Record<string, JsonRecord>;
  const obj = asRecord(payload);
  const inc = obj?.included;
  if (!Array.isArray(inc)) return byUrn;

  for (const item of inc) {
    if (!isRecord(item)) continue;
    if (typeof item.entityUrn === "string" && item.entityUrn !== "") {
      byUrn[item.entityUrn] = item;
    }
    if (typeof item.urn === "string" && item.urn !== "" && !hasOwn(byUrn, item.urn)) {
      byUrn[item.urn] = item;
    }
    if (typeof item.$id === "string" && item.$id !== "" && !hasOwn(byUrn, item.$id)) {
      byUrn[item.$id] = item;
    }
  }
  return byUrn;
}

export function resolveRef(val: unknown, byUrn: Record<string, JsonRecord>): unknown {
  if (typeof val === "string" && hasOwn(byUrn, val)) {
    return byUrn[val];
  }
  return val;
}

export function extractElements(
  payload: unknown,
  byUrn: Record<string, JsonRecord>,
): unknown[] {
  const obj = asRecord(payload);
  if (!obj) return [];

  let raw: unknown[] | null = null;
  if (Array.isArray(obj.elements)) {
    raw = obj.elements;
  } else {
    const data = asRecord(obj.data);
    if (data && Array.isArray(data.elements)) {
      raw = data.elements;
    } else if (data && Array.isArray(data["*elements"])) {
      raw = data["*elements"];
    }
  }
  if (!raw) return [];

  const out: unknown[] = [];
  for (const item of raw) {
    const resolved = resolveRef(item, byUrn);
    if (resolved !== null && resolved !== undefined) {
      out.push(resolved);
    }
  }
  return out;
}

export interface PagingInfo {
  start: number;
  count: number;
  total: number | null;
}

export function pagingInfo(
  payload: unknown,
  fallbackStart: number,
  fallbackCount: number,
): PagingInfo {
  const obj = asRecord(payload);
  const p = asRecord(obj?.paging) ?? asRecord(asRecord(obj?.data)?.paging);
  return {
    start: p && typeof p.start === "number" ? p.start : fallbackStart,
    count: p && typeof p.count === "number" ? p.count : fallbackCount,
    total: p && typeof p.total === "number" ? p.total : null,
  };
}

export function textOf(val: unknown): string {
  if (val === null || val === undefined) return "";
  if (typeof val === "string") return val.trim();
  if (isRecord(val)) {
    if (typeof val.text === "string") return val.text.trim();
    const inner = asRecord(val.text);
    if (inner && typeof inner.text === "string") return inner.text.trim();
    if (typeof val.value === "string") return val.value.trim();
  }
  return "";
}

export function urnID(urn: unknown): string {
  if (typeof urn !== "string" || urn === "") return "";
  const idx = urn.lastIndexOf(":");
  if (idx === -1 || idx + 1 >= urn.length) {
    return urn.replace(/[()]+/g, "");
  }
  let tail = urn.slice(idx + 1);
  if (tail.startsWith("(") && tail.endsWith(")")) {
    const inner = tail.slice(1, -1);
    const firstComma = inner.indexOf(",");
    tail = firstComma !== -1 ? inner.slice(0, firstComma) : inner;
  } else if (tail.includes(",")) {
    tail = tail.slice(0, tail.indexOf(","));
  }
  return tail.replace(/\)+$/, "");
}

export function imageURL(img: unknown): string {
  const obj = asRecord(img);
  if (!obj) return "";

  const attrs = asArray(obj.attributes);
  const firstAttr = asRecord(attrs[0]);
  const detailData = asRecord(firstAttr?.detailData);
  const nonEntity = asRecord(detailData?.nonEntityProfilePicture);
  const vec = asRecord(obj.vectorImage) ?? asRecord(nonEntity?.vectorImage) ?? obj;

  const rootUrl = vec.rootUrl;
  const artifacts = vec.artifacts;
  if (typeof rootUrl === "string" && Array.isArray(artifacts) && artifacts.length > 0) {
    let bestSegment = "";
    let bestWidth = -1;
    for (const rawArt of artifacts) {
      const art = asRecord(rawArt);
      if (!art || typeof art.fileIdentifyingUrlPathSegment !== "string") continue;
      const width = typeof art.width === "number" && Number.isFinite(art.width) ? art.width : 0;
      if (bestSegment === "" || width >= bestWidth) {
        bestWidth = width;
        bestSegment = art.fileIdentifyingUrlPathSegment;
      }
    }
    if (bestSegment !== "") {
      return rootUrl + bestSegment;
    }
  }
  if (typeof obj.url === "string") return obj.url;
  return "";
}

export interface MiniProfileSummary {
  urn: string;
  member_id: string;
  public_identifier: string;
  first_name: string;
  last_name: string;
  full_name: string;
  headline: string;
  profile_url: string;
  avatar_url: string;
  connected_at?: number | null;
}

export function miniProfileSummary(
  mp: unknown,
  byUrn: Record<string, JsonRecord>,
  baseUrl = "https://www.linkedin.com",
): MiniProfileSummary | null {
  const obj = asRecord(resolveRef(mp, byUrn));
  if (!obj) return null;

  const origin = baseUrl.replace(/\/+$/, "");
  const firstName = textOf(obj.firstName);
  const lastName = textOf(obj.lastName);
  const fullName =
    textOf(obj.fullName) || textOf(obj.name) || `${firstName} ${lastName}`.trim();
  const slug = strProp(obj, "publicIdentifier");
  const urn = strProp(obj, "entityUrn") || strProp(obj, "urn");
  const memberId = typeof obj.objectUrn === "string" ? urnID(obj.objectUrn) : urnID(urn);

  return {
    urn,
    member_id: memberId,
    public_identifier: slug,
    first_name: firstName,
    last_name: lastName,
    full_name: fullName,
    headline: textOf(obj.occupation) || textOf(obj.headline),
    profile_url: slug ? `${origin}/in/${slug}` : "",
    avatar_url: imageURL(obj.picture ?? obj.profilePicture),
  };
}

export function reqString(
  params: Record<string, unknown>,
  key: string,
  maxLen?: number,
): string {
  const val = params?.[key];
  if (typeof val !== "string") {
    throw new LinkError("invalid_params", `${key} must be a non-empty string`);
  }
  const trimmed = val.trim();
  if (trimmed === "") {
    throw new LinkError("invalid_params", `${key} must be a non-empty string`);
  }
  if (maxLen !== undefined && trimmed.length > maxLen) {
    throw new LinkError("invalid_params", `${key} exceeds max length ${maxLen}`);
  }
  return trimmed;
}

export function reqAliasString(
  params: Record<string, unknown>,
  primary: string,
  fallback: string,
  maxLen?: number,
): string {
  const hasPrimary =
    hasOwn(params, primary) && params[primary] !== undefined && params[primary] !== null && params[primary] !== "";
  return reqString(params, hasPrimary ? primary : fallback, maxLen);
}

export function optString(
  params: Record<string, unknown>,
  key: string,
  maxLen?: number,
): string | null {
  if (!hasOwn(params, key) || params[key] === undefined || params[key] === null) {
    return null;
  }
  const val = params[key];
  if (typeof val !== "string") {
    throw new LinkError("invalid_params", `${key} must be a string`);
  }
  const trimmed = val.trim();
  if (trimmed === "") return null;
  if (maxLen !== undefined && trimmed.length > maxLen) {
    throw new LinkError("invalid_params", `${key} exceeds max length ${maxLen}`);
  }
  return trimmed;
}

export function reqSlug(params: Record<string, unknown>, key: string): string {
  const val = reqString(params, key, 200).replace(/^\/+|\/+$/g, "");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(val) || val.includes("..")) {
    throw new LinkError("invalid_params", `${key} must be a valid slug`);
  }
  return val;
}

export function reqNumericID(params: Record<string, unknown>, key: string): string {
  if (!hasOwn(params, key) || params[key] === undefined || params[key] === null) {
    throw new LinkError("invalid_params", `${key} is required`);
  }
  const v = params[key];
  const raw = typeof v === "number" ? String(v) : typeof v === "string" ? v.trim() : "";
  if (!/^[1-9][0-9]{0,24}$/.test(raw)) {
    throw new LinkError("invalid_params", `${key} must be a positive numeric ID`);
  }
  return raw;
}

export function reqAliasNumericID(
  params: Record<string, unknown>,
  primary: string,
  fallback: string,
): string {
  const hasPrimary =
    hasOwn(params, primary) && params[primary] !== undefined && params[primary] !== null && params[primary] !== "";
  return reqNumericID(params, hasPrimary ? primary : fallback);
}

export function optNumericID(params: Record<string, unknown>, key: string): string | null {
  if (!hasOwn(params, key) || params[key] === undefined || params[key] === null || params[key] === "") {
    return null;
  }
  return reqNumericID(params, key);
}

export function optInt(
  params: Record<string, unknown>,
  key: string,
  defaultVal: number,
  min: number,
  max: number,
): number {
  if (!hasOwn(params, key) || params[key] === undefined || params[key] === null) {
    return defaultVal;
  }
  const v = params[key];
  if (typeof v !== "number" || !Number.isFinite(v) || Math.floor(v) !== v) {
    throw new LinkError("invalid_params", `${key} must be an integer`);
  }
  if (v < min || v > max) {
    throw new LinkError("invalid_params", `${key} must be between ${min} and ${max}`);
  }
  return v;
}

export function optEnum(
  params: Record<string, unknown>,
  key: string,
  mapping: Readonly<Record<string, string>>,
  defaultVal: string,
): string;
export function optEnum(
  params: Record<string, unknown>,
  key: string,
  mapping: Readonly<Record<string, string>>,
  defaultVal: null,
): string | null;
export function optEnum(
  params: Record<string, unknown>,
  key: string,
  mapping: Readonly<Record<string, string>>,
  defaultVal?: string | null,
): string | null {
  const raw = optString(params, key, 64);
  if (raw === null) {
    return defaultVal !== undefined ? defaultVal : null;
  }
  const norm = raw.toLowerCase();
  if (!hasOwn(mapping, norm)) {
    throw new LinkError("invalid_params", `invalid ${key} value '${raw}'`);
  }
  return mapping[norm] ?? null;
}

export function extractActivityURN(params: Record<string, unknown>, key: string): string {
  const raw = reqString(params, key, 256);
  if (/^urn:li:(activity|ugcPost|share):[A-Za-z0-9_-]+$/.test(raw)) {
    return raw;
  }
  if (/^[1-9][0-9]{0,29}$/.test(raw)) {
    return `urn:li:activity:${raw}`;
  }
  const m = /(activity|ugcPost|share)[:\-]([0-9]{5,30})/.exec(raw);
  if (m && m[1] && m[2]) {
    return `urn:li:${m[1]}:${m[2]}`;
  }
  throw new LinkError("invalid_params", `${key} must be a numeric activity ID or post URN`);
}

export interface SocialCounts {
  likes_count: number;
  comments_count: number;
  reposts_count: number;
}

/**
 * Extracts likes, comments, and repost counts from a Voyager `socialDetail` object,
 * resolving `*totalSocialActivityCounts` / `totalSocialActivityCounts` via `byUrn`.
 */
export function resolveSocialCounts(
  socialDetail: JsonRecord | null | undefined,
  byUrn: Record<string, JsonRecord>,
): SocialCounts {
  if (!socialDetail) {
    return { likes_count: 0, comments_count: 0, reposts_count: 0 };
  }
  const countsRef =
    socialDetail.totalSocialActivityCounts ?? socialDetail["*totalSocialActivityCounts"];
  const counts = countsRef ? asRecord(resolveRef(countsRef, byUrn)) : null;
  return {
    likes_count: numProp(counts, "numLikes") ?? numProp(socialDetail, "numLikes") ?? 0,
    comments_count: numProp(counts, "numComments") ?? numProp(socialDetail, "numComments") ?? 0,
    reposts_count: numProp(counts, "numShares") ?? numProp(socialDetail, "numShares") ?? 0,
  };
}

export interface NormalizedPost {
  id: string;
  urn: string;
  author: {
    name: string;
    headline: string;
    url: string;
  };
  text: string;
  created_at: string | number | null;
  likes_count: number;
  comments_count: number;
  reposts_count: number;
  url: string;
}

export function normalizePost(
  raw: unknown,
  byUrn: Record<string, JsonRecord>,
  baseUrl = "https://www.linkedin.com",
): NormalizedPost | null {
  const update = asRecord(resolveRef(raw, byUrn));
  if (!update) return null;

  const origin = baseUrl.replace(/\/+$/, "");
  const metadata = asRecord(update.metadata);
  const urn =
    strProp(update, "urn") ||
    strProp(update, "entityUrn") ||
    strProp(metadata, "backendUrn");
  const id = urnID(urn);

  const actor = update.actor ? asRecord(resolveRef(update.actor, byUrn)) : null;
  let authorName = "";
  let authorHeadline = "";
  let authorUrl = "";
  if (actor) {
    authorName = textOf(actor.name);
    authorHeadline = textOf(actor.description) || textOf(actor.subDescription);
    const navCtx = asRecord(actor.navigationContext);
    if (navCtx && typeof navCtx.actionTarget === "string") {
      authorUrl = navCtx.actionTarget;
    }
    if (!authorName && (actor["*miniProfile"] || actor.miniProfile)) {
      const mp = miniProfileSummary(actor["*miniProfile"] ?? actor.miniProfile, byUrn, origin);
      if (mp) {
        authorName = mp.full_name;
        authorHeadline = mp.headline;
        authorUrl = mp.profile_url;
      }
    }
  }

  const commentary = update.commentary ? asRecord(resolveRef(update.commentary, byUrn)) : null;
  const text =
    (commentary && textOf(commentary.text)) ||
    textOf(update.commentary) ||
    textOf(update.text) ||
    "";

  const socialDetail = update["*socialDetail"]
    ? asRecord(resolveRef(update["*socialDetail"], byUrn))
    : asRecord(update.socialDetail);
  const socialCounts = resolveSocialCounts(socialDetail, byUrn);

  const likesCount = socialCounts.likes_count || numProp(update, "numLikes") || 0;
  const commentsCount = socialCounts.comments_count || numProp(update, "numComments") || 0;
  const repostsCount = socialCounts.reposts_count || numProp(update, "numShares") || 0;

  let createdAt: string | number | null = null;
  const subDesc = asRecord(actor?.subDescription);
  if (subDesc && typeof subDesc.text === "string") {
    createdAt = subDesc.text;
  } else if (typeof update.createdAt === "number") {
    createdAt = update.createdAt;
  }

  return {
    id,
    urn,
    author: {
      name: authorName,
      headline: authorHeadline,
      url: authorUrl,
    },
    text,
    created_at: createdAt,
    likes_count: likesCount,
    comments_count: commentsCount,
    reposts_count: repostsCount,
    url: urn ? `${origin}/feed/update/${urn}/` : "",
  };
}

export interface NormalizedJobCard {
  id: string;
  urn: string;
  title: string;
  company: string;
  location: string;
  workplace: string;
  listed_at: number | null;
  url: string;
  stage?: string;
  updated_at?: number | null;
}

function workplaceLabelFromEntry(entry: unknown, byUrn: Record<string, JsonRecord>): string {
  const resolved = asRecord(resolveRef(entry, byUrn));
  if (!resolved) return "";
  return (
    textOf(resolved.localizedName) ||
    textOf(resolved.name) ||
    textOf(resolved.label) ||
    textOf(resolved.text) ||
    textOf(resolved.value)
  );
}

function extractWorkplaceType(jobPosting: JsonRecord, byUrn: Record<string, JsonRecord>): string {
  const candidates = [
    jobPosting.workplaceTypesResolutionResults,
    jobPosting["*workplaceTypes"],
    jobPosting.workplaceTypes,
  ];
  for (const raw of candidates) {
    if (!raw) continue;
    if (Array.isArray(raw)) {
      const labels: string[] = [];
      for (const item of raw) {
        const label = workplaceLabelFromEntry(item, byUrn);
        if (label) labels.push(label);
      }
      if (labels.length > 0) return labels.join(", ");
      continue;
    }
    const obj = asRecord(resolveRef(raw, byUrn));
    if (!obj) continue;
    const direct = workplaceLabelFromEntry(obj, byUrn);
    if (direct) return direct;

    const list = Array.isArray(obj.elements)
      ? obj.elements
      : Array.isArray(obj["*elements"])
        ? obj["*elements"]
        : null;
    const entries =
      list ??
      Object.entries(obj)
        .filter(([k]) => !k.startsWith("$"))
        .map(([, v]) => v);
    const labels: string[] = [];
    for (const item of entries) {
      const label = workplaceLabelFromEntry(item, byUrn);
      if (label) labels.push(label);
    }
    if (labels.length > 0) return labels.join(", ");
  }
  return "";
}

/**
 * Unwraps a Voyager `jobCardUnion` element into its resolved job posting card record.
 */
export function unwrapJobCardUnion(
  item: JsonRecord,
  byUrn: Record<string, JsonRecord>,
): JsonRecord | undefined {
  const union = asRecord(resolveRef(item.jobCardUnion, byUrn));
  const cardRef = union?.["*jobPostingCard"] ?? union?.jobPostingCard;
  const resolved = asRecord(cardRef ? resolveRef(cardRef, byUrn) : item);
  return resolved ?? undefined;
}

export function normalizeJobCard(
  raw: unknown,
  byUrn: Record<string, JsonRecord>,
  baseUrl = "https://www.linkedin.com",
): NormalizedJobCard | null {
  const card = asRecord(resolveRef(raw, byUrn));
  if (!card) return null;

  const origin = baseUrl.replace(/\/+$/, "");
  const jobPosting =
    (card["*jobPosting"] ? asRecord(resolveRef(card["*jobPosting"], byUrn)) : null) ??
    asRecord(card.jobPosting) ??
    card;

  const urn =
    strProp(jobPosting, "entityUrn") ||
    strProp(card, "entityUrn") ||
    strProp(jobPosting, "preDashNormalizedJobPostingUrn");
  const id = urnID(urn);
  const title =
    textOf(card.jobPostingTitle) || textOf(jobPosting.title) || textOf(card.title);
  let company = textOf(card.primaryDescription) || textOf(jobPosting.companyName) || "";
  if (!company) {
    const companyDetails = asRecord(jobPosting.companyDetails);
    if (companyDetails?.company) {
      const compObj = asRecord(resolveRef(companyDetails.company, byUrn));
      if (compObj) company = textOf(compObj.name);
    }
  }
  const location =
    textOf(card.secondaryDescription) || textOf(jobPosting.formattedLocation) || "";
  const workplace =
    textOf(card.tertiaryDescription) || extractWorkplaceType(jobPosting, byUrn) || "";
  const listedAt = numProp(jobPosting, "listedAt") ?? numProp(card, "listedAt");

  return {
    id,
    urn,
    title,
    company,
    location,
    workplace,
    listed_at: listedAt,
    url: id ? `${origin}/jobs/view/${id}/` : "",
  };
}

export interface GraphqlPassthroughResult {
  data: unknown;
  included_count: number;
}

/**
 * Shared parser for Voyager GraphQL passthrough operations.
 */
export function parseGraphqlPassthrough(
  res: SiteResponse,
  key?: string,
): GraphqlPassthroughResult {
  assertStatus(res);
  const payload = parseJSON(res.body);
  let data: unknown = payload.data ?? payload;
  if (key) {
    const outer = asRecord(data);
    if (outer && hasOwn(outer, key)) {
      data = outer[key];
    } else {
      const inner = asRecord(outer?.data);
      if (inner && hasOwn(inner, key)) {
        data = inner[key];
      }
    }
  }
  return {
    data,
    included_count: Array.isArray(payload.included) ? payload.included.length : 0,
  };
}

/**
 * Validates that an external href uses `https://` (or resolves a single-leading-slash
 * relative path against `baseUrl`), rejecting `javascript:`, `data:`, and `http:` schemes.
 */
export function sanitizeExternalUrl(
  href: string | undefined,
  baseUrl = "https://www.linkedin.com",
): string {
  if (typeof href !== "string") return "";
  const trimmed = href.trim();
  if (trimmed === "") return "";
  try {
    if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
      const resolved = new URL(trimmed, baseUrl);
      return resolved.protocol === "https:" ? resolved.toString() : "";
    }
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" ? parsed.toString() : "";
  } catch {
    return "";
  }
}
