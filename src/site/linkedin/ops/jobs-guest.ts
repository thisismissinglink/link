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
  sanitizeExternalUrl,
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

interface HtmlTagToken {
  kind: "open" | "close";
  name: string;
  rawName: string;
  raw: string;
  selfClosing: boolean;
  start: number;
  end: number;
}

function findTagEnd(html: string, tagStart: number): number {
  let quote = "";
  for (let i = tagStart + 1; i < html.length; i++) {
    const ch = html[i]!;
    if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i + 1;
    }
  }
  return -1;
}

function findRawCloseEnd(html: string, tagName: string, contentStart: number): number {
  const closeRe = new RegExp(`</${tagName}(?:\\s[^>]*)?>`, "ig");
  closeRe.lastIndex = contentStart;
  const m = closeRe.exec(html);
  return m ? m.index + m[0].length : html.length;
}

function nextHtmlTag(html: string, startPos: number): HtmlTagToken | null {
  let pos = startPos;
  while (pos < html.length) {
    const lt = html.indexOf("<", pos);
    if (lt === -1) return null;

    if (html.startsWith("<!--", lt)) {
      const commentEnd = html.indexOf("-->", lt + 4);
      pos = commentEnd === -1 ? html.length : commentEnd + 3;
      continue;
    }

    const nextCh = html[lt + 1];
    if (nextCh === "!" || nextCh === "?") {
      const declEnd = findTagEnd(html, lt);
      pos = declEnd === -1 ? html.length : declEnd;
      continue;
    }

    const isClose = nextCh === "/";
    const nameStart = lt + (isClose ? 2 : 1);
    let nameEnd = nameStart;
    while (nameEnd < html.length && /[a-zA-Z0-9:-]/.test(html[nameEnd]!)) {
      nameEnd++;
    }
    const rawName = html.slice(nameStart, nameEnd);
    const boundary = html[nameEnd];
    if (
      !rawName ||
      !/[a-zA-Z]/.test(rawName[0]!) ||
      (boundary !== undefined && !/[\s/>]/.test(boundary))
    ) {
      pos = lt + 1;
      continue;
    }

    const tagEnd = findTagEnd(html, lt);
    if (tagEnd === -1) return null;

    const raw = html.slice(lt, tagEnd);
    const name = rawName.toLowerCase();
    const selfClosing = !isClose && /\/\s*>$/.test(raw);

    if (!isClose && !selfClosing && (name === "script" || name === "style")) {
      pos = findRawCloseEnd(html, name, tagEnd);
      continue;
    }

    return {
      kind: isClose ? "close" : "open",
      name,
      rawName,
      raw,
      selfClosing,
      start: lt,
      end: tagEnd,
    };
  }
  return null;
}

function findMatchingClose(
  html: string,
  targetName: string,
  startCursor: number,
): { innerEnd: number; outerEnd: number } | null {
  let cursor = startCursor;
  let depth = 1;
  while (cursor < html.length) {
    const token = nextHtmlTag(html, cursor);
    if (!token) break;
    cursor = token.end;
    if (token.name !== targetName) continue;
    if (token.kind === "open") {
      if (!token.selfClosing) depth++;
    } else {
      depth--;
      if (depth === 0) {
        return { innerEnd: token.start, outerEnd: token.end };
      }
    }
  }
  return null;
}

function extractAttr(tagHtml: string, attrName: string): string {
  if (!tagHtml) return "";
  const target = attrName.toLowerCase();
  const len = tagHtml.length;
  let i = tagHtml.startsWith("<") ? 1 : 0;
  while (i < len && !/[\s/>]/.test(tagHtml[i]!)) i++;

  while (i < len) {
    while (i < len && /[\s/]/.test(tagHtml[i]!)) i++;
    if (i >= len || tagHtml[i] === ">") break;

    const nameStart = i;
    while (i < len && !/[\s=/>]/.test(tagHtml[i]!)) i++;
    const name = tagHtml.slice(nameStart, i);

    while (i < len && /\s/.test(tagHtml[i]!)) i++;
    let val = "";
    if (tagHtml[i] === "=") {
      i++;
      while (i < len && /\s/.test(tagHtml[i]!)) i++;
      const quote = tagHtml[i];
      if (quote === '"' || quote === "'") {
        i++;
        const valStart = i;
        while (i < len && tagHtml[i] !== quote) i++;
        val = tagHtml.slice(valStart, i);
        if (i < len && tagHtml[i] === quote) i++;
      } else {
        const valStart = i;
        while (i < len && !/[\s/>]/.test(tagHtml[i]!)) i++;
        val = tagHtml.slice(valStart, i);
      }
    }

    if (name.toLowerCase() === target) {
      return decodeHTML(val).trim();
    }
  }
  return "";
}

function hasClass(openTag: string, className: string): boolean {
  const clsAttr = extractAttr(openTag, "class");
  if (!clsAttr) return false;
  return clsAttr.split(/\s+/).includes(className);
}

function extractElementByClass(
  html: string,
  className: string,
  startFrom = 0,
): HtmlElement | null {
  if (!html) return null;
  let cursor = startFrom;
  let openToken: HtmlTagToken | null = null;

  while (cursor < html.length) {
    const token = nextHtmlTag(html, cursor);
    if (!token) return null;
    cursor = token.end;
    if (token.kind === "open" && hasClass(token.raw, className)) {
      openToken = token;
      break;
    }
  }
  if (!openToken) return null;

  if (openToken.selfClosing) {
    return {
      tagName: openToken.rawName,
      openTag: openToken.raw,
      innerHTML: "",
      start: openToken.start,
      end: openToken.end,
    };
  }

  const closed = findMatchingClose(html, openToken.name, cursor);
  if (closed) {
    return {
      tagName: openToken.rawName,
      openTag: openToken.raw,
      innerHTML: html.slice(openToken.end, closed.innerEnd),
      start: openToken.start,
      end: closed.outerEnd,
    };
  }

  return {
    tagName: openToken.rawName,
    openTag: openToken.raw,
    innerHTML: html.slice(openToken.end),
    start: openToken.start,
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
  const target = tagName.toLowerCase();
  let cursor = 0;
  let openToken: HtmlTagToken | null = null;

  while (cursor < html.length) {
    const token = nextHtmlTag(html, cursor);
    if (!token) return null;
    cursor = token.end;
    if (token.kind === "open" && token.name === target) {
      openToken = token;
      break;
    }
  }
  if (!openToken) return null;

  if (openToken.selfClosing) {
    return { openTag: openToken.raw, innerHTML: "" };
  }

  const closed = findMatchingClose(html, target, cursor);
  if (!closed) return null;
  return { openTag: openToken.raw, innerHTML: html.slice(openToken.end, closed.innerEnd) };
}

function splitGuestJobCards(html: string): string[] {
  const cards: string[] = [];
  let cursor = 0;
  let liDepth = 0;
  let cardContentStart = -1;

  while (cursor < html.length) {
    const token = nextHtmlTag(html, cursor);
    if (!token) break;
    cursor = token.end;

    if (token.name !== "li") continue;
    if (token.kind === "open") {
      if (token.selfClosing) continue;
      if (liDepth === 0) {
        cardContentStart = token.end;
      }
      liDepth++;
    } else if (liDepth > 0) {
      liDepth--;
      if (liDepth === 0 && cardContentStart !== -1) {
        const inner = html.slice(cardContentStart, token.start);
        if (inner.includes("urn:li:jobPosting:") || inner.includes("base-search-card")) {
          cards.push(inner);
        }
        cardContentStart = -1;
      }
    }
  }
  if (cards.length > 0) return cards;

  for (const el of extractAllElementsByClass(html, "base-search-card")) {
    cards.push(el.openTag + el.innerHTML);
  }
  return cards;
}

function parseGuestSearchCard(cardHtml: string, baseUrl: string) {
  const origin = baseUrl.replace(/\/+$/, "");
  const urnMatch = /data-entity-urn\s*=\s*["']urn:li:jobPosting:(\d+)["']/i.exec(cardHtml);
  const fullLinkEl = extractElementByClass(cardHtml, "base-card__full-link");
  let url = fullLinkEl
    ? sanitizeExternalUrl(extractAttr(fullLinkEl.openTag, "href"), baseUrl)
    : "";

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
    if (compAnchor) {
      companyUrl = sanitizeExternalUrl(extractAttr(compAnchor.openTag, "href"), baseUrl);
    }
  }

  const locationEl = extractElementByClass(cardHtml, "job-search-card__location");
  const location = locationEl ? cleanText(stripTags(locationEl.innerHTML)) : "";

  const timeTag = extractFirstTag(cardHtml, "time");
  const postedAt = timeTag ? extractAttr(timeTag.openTag, "datetime") : "";
  const postedLabel = timeTag ? cleanText(stripTags(timeTag.innerHTML)) : "";

  if (!url) url = `${origin}/jobs/view/${id}/`;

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
    parseResponse(res, params, ctx) {
      assertStatus(res, { allowHtml: true });
      const start = optInt(params, "start", 0, 0, 975);
      const html = typeof res.body === "string" ? res.body : "";
      const items = [];
      for (const card of splitGuestJobCards(html)) {
        const parsed = parseGuestSearchCard(card, ctx.baseUrl);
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
      assertStatus(res, { allowHtml: true });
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
      const companyUrl = companyEl
        ? sanitizeExternalUrl(extractAttr(companyEl.openTag, "href"), ctx.baseUrl)
        : "";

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
      let url = topLinkEl
        ? sanitizeExternalUrl(extractAttr(topLinkEl.openTag, "href"), ctx.baseUrl)
        : "";
      if (!url) {
        const origin = (ctx?.baseUrl || "https://www.linkedin.com").replace(/\/+$/, "");
        url = `${origin}/jobs/view/${id}/`;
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
