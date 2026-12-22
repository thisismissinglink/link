import { LinkError } from "../../../errors.js";
import type { SiteOperation } from "../../contracts.js";
import {
  GUEST_HTML_HEADERS,
  assertStatus,
  cleanMultiline,
  cleanText,
  cloneHeaders,
  decodeHTML,
  optEnum,
  optInt,
  optNumericID,
  optString,
  reqNumericID,
  stripTags,
} from "../common.js";

const WORKPLACE_MAP: Readonly<Record<string, string>> = {
  onsite: "1",
  remote: "2",
  hybrid: "3",
};

const POSTED_WITHIN_MAP: Readonly<Record<string, string>> = {
  "24h": "r86400",
  week: "r604800",
  month: "r2592000",
};

const EXPERIENCE_MAP: Readonly<Record<string, string>> = {
  "1": "1",
  "2": "2",
  "3": "3",
  "4": "4",
  "5": "5",
  "6": "6",
  internship: "1",
  entry: "2",
  associate: "3",
  mid_senior: "4",
  senior: "4",
  manager: "5",
  director: "5",
  executive: "6",
};

const EMPLOYMENT_TYPE_MAP: Readonly<Record<string, string>> = {
  f: "F",
  p: "P",
  c: "C",
  t: "T",
  i: "I",
  v: "V",
  o: "O",
  full_time: "F",
  part_time: "P",
  contract: "C",
  temporary: "T",
  internship: "I",
  volunteer: "V",
  other: "O",
};

interface HtmlElement {
  tagName: string;
  openTag: string;
  innerHTML: string;
  start: number;
  end: number;
}

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractAttr(tagHtml: string, attrName: string): string {
  if (!tagHtml) return "";
  const re = new RegExp(`\\b${escapeRegex(attrName)}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i");
  const m = re.exec(tagHtml);
  if (!m) return "";
  return decodeHTML(m[1] !== undefined ? m[1] : (m[2] ?? "")).trim();
}

function extractElementByClass(
  html: string,
  className: string,
  startFrom = 0,
): HtmlElement | null {
  if (!html) return null;
  const cls = escapeRegex(className);
  const openRe = new RegExp(
    `<([a-zA-Z][a-zA-Z0-9]*)\\b[^>]*\\bclass\\s*=\\s*(?:"[^"]*\\b${cls}\\b[^"]*"|'[^']*\\b${cls}\\b[^']*')[^>]*>`,
    "ig",
  );
  openRe.lastIndex = startFrom;
  const openMatch = openRe.exec(html);
  if (!openMatch || !openMatch[1]) return null;

  const tagName = openMatch[1];
  const openTag = openMatch[0];
  const contentStart = openMatch.index + openTag.length;

  if (/\/\s*>$/.test(openTag)) {
    return { tagName, openTag, innerHTML: "", start: openMatch.index, end: contentStart };
  }

  const tagRe = new RegExp(`<(/?)(${escapeRegex(tagName)})\\b[^>]*>`, "ig");
  tagRe.lastIndex = contentStart;
  let depth = 1;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(html)) !== null) {
    const isClose = m[1] === "/";
    const fullTag = m[0];
    if (!isClose && /\/\s*>$/.test(fullTag)) continue;
    if (isClose) {
      depth--;
      if (depth === 0) {
        return {
          tagName,
          openTag,
          innerHTML: html.slice(contentStart, m.index),
          start: openMatch.index,
          end: m.index + fullTag.length,
        };
      }
    } else {
      depth++;
    }
  }

  return {
    tagName,
    openTag,
    innerHTML: html.slice(contentStart),
    start: openMatch.index,
    end: html.length,
  };
}

function extractAllElementsByClass(html: string, className: string): HtmlElement[] {
  const results: HtmlElement[] = [];
  let cursor = 0;
  while (cursor < html.length) {
    const found = extractElementByClass(html, className, cursor);
    if (!found) break;
    results.push(found);
    cursor = found.end > cursor ? found.end : cursor + 1;
  }
  return results;
}

function extractFirstTag(
  html: string,
  tagName: string,
): { openTag: string; innerHTML: string } | null {
  if (!html) return null;
  const re = new RegExp(
    `<${escapeRegex(tagName)}\\b([^>]*)>([\\s\\S]*?)<\\/${escapeRegex(tagName)}\\s*>`,
    "i",
  );
  const m = re.exec(html);
  if (!m) return null;
  return { openTag: `<${tagName}${m[1] ?? ""}>`, innerHTML: m[2] ?? "" };
}

function splitGuestJobCards(html: string): string[] {
  const cards: string[] = [];
  const liRe = /<li\b[^>]*>([\s\S]*?)<\/li>/gi;
  let m: RegExpExecArray | null;
  while ((m = liRe.exec(html)) !== null) {
    const inner = m[1] ?? "";
    if (inner.includes("urn:li:jobPosting:") || inner.includes("base-search-card")) {
      cards.push(inner);
    }
  }
  if (cards.length > 0) return cards;

  for (const el of extractAllElementsByClass(html, "base-search-card")) {
    cards.push(el.openTag + el.innerHTML);
  }
  return cards;
}

function parseGuestSearchCard(cardHtml: string) {
  const urnMatch = /data-entity-urn\s*=\s*["']urn:li:jobPosting:(\d+)["']/i.exec(cardHtml);
  const fullLinkEl = extractElementByClass(cardHtml, "base-card__full-link");
  let url = fullLinkEl ? extractAttr(fullLinkEl.openTag, "href") : "";

  let id = urnMatch?.[1] ?? "";
  if (!id && url) {
    const urlIdMatch = /\/jobs\/view\/(?:[^/?#]*-)?(\d+)(?:[/?#]|$)/i.exec(url);
    if (urlIdMatch?.[1]) id = urlIdMatch[1];
  }
  if (!id) return null;

  const titleEl = extractElementByClass(cardHtml, "base-search-card__title");
  let title = titleEl ? cleanText(stripTags(titleEl.innerHTML)) : "";
  if (!title && fullLinkEl) {
    title = cleanText(stripTags(fullLinkEl.innerHTML));
  }

  const subtitleEl = extractElementByClass(cardHtml, "base-search-card__subtitle");
  const company = subtitleEl ? cleanText(stripTags(subtitleEl.innerHTML)) : "";
  let companyUrl = "";
  if (subtitleEl) {
    const compAnchor = extractFirstTag(subtitleEl.innerHTML, "a");
    if (compAnchor) companyUrl = extractAttr(compAnchor.openTag, "href");
  }

  const locationEl = extractElementByClass(cardHtml, "job-search-card__location");
  const location = locationEl ? cleanText(stripTags(locationEl.innerHTML)) : "";

  const timeTag = extractFirstTag(cardHtml, "time");
  const postedAt = timeTag ? extractAttr(timeTag.openTag, "datetime") : "";
  const postedLabel = timeTag ? cleanText(stripTags(timeTag.innerHTML)) : "";

  if (!url) url = `https://www.linkedin.com/jobs/view/${id}/`;

  return {
    id,
    title,
    company,
    company_url: companyUrl,
    location,
    posted_at: postedAt,
    posted_label: postedLabel,
    url,
  };
}

export const jobsGuestOperations: SiteOperation[] = [
  {
    name: "jobs.search",
    auth: "none",
    description: "Search public LinkedIn job postings using the unauthenticated guest endpoint.",
    buildRequest(params, ctx) {
      const q = optString(params, "q", 240);
      const location = optString(params, "location", 200);
      const geoId = optNumericID(params, "geo_id");
      const start = optInt(params, "start", 0, 0, 975);
      const workplace = optEnum(params, "workplace", WORKPLACE_MAP, null);
      const experience = optEnum(params, "experience", EXPERIENCE_MAP, null);
      const employmentType = optEnum(params, "employment_type", EMPLOYMENT_TYPE_MAP, null);
      const postedWithin = optEnum(params, "posted_within", POSTED_WITHIN_MAP, null);

      const query: Record<string, string> = { start: String(start) };
      if (q !== null) query.keywords = q;
      if (location !== null) query.location = location;
      if (geoId !== null) query.geoId = geoId;
      if (workplace !== null) query.f_WT = workplace;
      if (experience !== null) query.f_E = experience;
      if (employmentType !== null) query.f_JT = employmentType;
      if (postedWithin !== null) query.f_TPR = postedWithin;

      return {
        method: "GET",
        url: `${ctx.baseUrl}/jobs-guest/jobs/api/seeMoreJobPostings/search`,
        query,
        headers: cloneHeaders(GUEST_HTML_HEADERS),
      };
    },
    parseResponse(res, params) {
      assertStatus(res);
      const start = optInt(params, "start", 0, 0, 975);
      const html = typeof res.body === "string" ? res.body : "";
      const items = [];
      for (const card of splitGuestJobCards(html)) {
        const parsed = parseGuestSearchCard(card);
        if (parsed) items.push(parsed);
      }
      return { items, start, count: items.length };
    },
  },
  {
    name: "jobs.get",
    auth: "none",
    description: "Fetch a public job posting by numeric ID via the guest endpoint.",
    buildRequest(params, ctx) {
      const id = reqNumericID(params, "id");
      return {
        method: "GET",
        url: `${ctx.baseUrl}/jobs-guest/jobs/api/jobPosting/${id}`,
        headers: cloneHeaders(GUEST_HTML_HEADERS),
      };
    },
    parseResponse(res, params, ctx) {
      assertStatus(res);
      const id = reqNumericID(params, "id");
      const html = typeof res.body === "string" ? res.body : "";
      if (html.trim() === "") {
        throw new LinkError("not_found", `job posting ${id} returned empty response`);
      }

      const titleEl =
        extractElementByClass(html, "top-card-layout__title") ??
        extractElementByClass(html, "topcard__title");
      const title = titleEl ? cleanText(stripTags(titleEl.innerHTML)) : "";

      const companyEl = extractElementByClass(html, "topcard__org-name-link");
      let company = companyEl ? cleanText(stripTags(companyEl.innerHTML)) : "";
      const companyUrl = companyEl ? extractAttr(companyEl.openTag, "href") : "";

      if (!company) {
        const sublineEl = extractElementByClass(html, "top-card-layout__first-subline");
        if (sublineEl) {
          const subFlavor = extractElementByClass(sublineEl.innerHTML, "topcard__flavor");
          if (subFlavor) company = cleanText(stripTags(subFlavor.innerHTML));
        }
      }

      const locationEl = extractElementByClass(html, "topcard__flavor--bullet");
      const location = locationEl ? cleanText(stripTags(locationEl.innerHTML)) : "";

      const postedEl = extractElementByClass(html, "posted-time-ago__text");
      const postedLabel = postedEl ? cleanText(stripTags(postedEl.innerHTML)) : "";

      const applicantsEl = extractElementByClass(html, "num-applicants__caption");
      const applicantsLabel = applicantsEl ? cleanText(stripTags(applicantsEl.innerHTML)) : "";

      const criteria: Array<{ name: string; value: string }> = [];
      for (const item of extractAllElementsByClass(html, "description__job-criteria-item")) {
        const headerEl = extractElementByClass(item.innerHTML, "description__job-criteria-subheader");
        const valEl = extractElementByClass(item.innerHTML, "description__job-criteria-text");
        const name = headerEl ? cleanText(stripTags(headerEl.innerHTML)) : "";
        const value = valEl ? cleanText(stripTags(valEl.innerHTML)) : "";
        if (name || value) criteria.push({ name, value });
      }

      const descEl =
        extractElementByClass(html, "show-more-less-html__markup") ??
        extractElementByClass(html, "description__text");
      const description = descEl ? cleanMultiline(stripTags(descEl.innerHTML)) : "";

      if (!title && !description) {
        throw new LinkError("not_found", `job posting ${id} not found`);
      }

      const topLinkEl = extractElementByClass(html, "topcard__link");
      let url = topLinkEl ? extractAttr(topLinkEl.openTag, "href") : "";
      if (!url) {
        const base = ctx?.baseUrl || "https://www.linkedin.com";
        url = `${base}/jobs/view/${id}/`;
      }

      return {
        id,
        title,
        company,
        company_url: companyUrl,
        location,
        posted_label: postedLabel,
        applicants_label: applicantsLabel,
        criteria,
        description,
        url,
      };
    },
  },
];
