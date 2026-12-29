import { LinkError } from "../../errors.js";
import type {
  HttpTransport,
  LoginCredentials,
  LoginResult,
  SiteAuthenticator,
  SiteCredentials,
  SiteRequest,
  SiteResponse,
} from "../contracts.js";
import { asRecord, headerLookup } from "./common.js";
import { validateSessionOp } from "./ops/auth.js";

const DEFAULT_BASE_URL = "https://www.linkedin.com";

// RFC 6265 Section 4.1.1 cookie-name = token (RFC 2616 Section 2.2)
const SET_COOKIE_SPLIT_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+=/;
const SET_COOKIE_WEEKDAY_RE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), /;
const SET_COOKIE_NAME_VAL_RE = /^([!#$%&'*+\-.^_`|~0-9A-Za-z]+)=([^;]*)/;

const CHALLENGE_LOGIN_RESULTS = new Set([
  "CHALLENGE",
  "CAPTCHA",
  "TWO_STEP_VERIFICATION",
  "LOCKED",
  "CHANGE_PASSWORD",
]);

/**
 * Browserless LinkedIn authenticator implementing the two-step UAS mobile
 * authentication flow (bootstrap GET for guest JSESSIONID -> credential POST
 * with LIAuthLibrary headers -> Set-Cookie extraction -> auth.validate check).
 */
export class LinkedInAuthenticator implements SiteAuthenticator {
  private readonly transport: HttpTransport;
  private readonly baseUrl: string;

  constructor(transport: HttpTransport, baseUrl: string = DEFAULT_BASE_URL) {
    this.transport = transport;
    this.baseUrl = baseUrl.replace(/\/+$/, "");
  }

  async login(input: LoginCredentials, signal?: AbortSignal): Promise<LoginResult> {
    const username = input.username.trim();
    if (username === "" || input.password === "") {
      throw new LinkError("invalid_params", "username and password are required");
    }

    const uasUrl = `${this.baseUrl}/uas/authenticate`;

    // Step 1: Bootstrap guest cookies (JSESSIONID, bcookie, lidc, bscookie).
    const bootReq: SiteRequest = {
      method: "GET",
      url: uasUrl,
      headers: uasLoginHeaders(false),
    };
    if (input.proxy) bootReq.proxy = input.proxy;

    const boot = await this.transport.send(bootReq, signal);
    const bootCookies = extractResponseCookies(boot);
    const bootJsession = bootCookies.get("JSESSIONID");
    if (bootJsession === "") {
      throw new LinkError("upstream_error", "login bootstrap did not return JSESSIONID");
    }

    // Step 2: POST credentials with the bootstrap JSESSIONID (raw quoted value)
    // and forward the bootstrap cookies (stateless fetch has no implicit cookie jar).
    const form = new URLSearchParams();
    form.set("session_key", username);
    form.set("session_password", input.password);
    form.set("JSESSIONID", bootCookies.getRaw("JSESSIONID"));

    const postHeaders = uasLoginHeaders(true);
    const bootCookieHeader = bootCookies.toCookieHeader();
    if (bootCookieHeader !== "") {
      postHeaders.cookie = bootCookieHeader;
    }

    const loginReq: SiteRequest = {
      method: "POST",
      url: uasUrl,
      headers: postHeaders,
      body: form.toString(),
    };
    if (input.proxy) loginReq.proxy = input.proxy;

    const resp = await this.transport.send(loginReq, signal);
    const { result, challengeUrl } = parseUASLoginBody(resp.body);
    const redirectLocation =
      resp.status === 302 || resp.status === 303
        ? headerLookup(resp.headers, "location").trim()
        : "";
    const isCheckpointRedirect = isCheckpointLocation(redirectLocation, this.baseUrl);

    if (resp.status === 200 && result === "PASS") {
      // Success: cookies are on the response.
    } else if (isCheckpointRedirect || CHALLENGE_LOGIN_RESULTS.has(result)) {
      const loginUrl = resolveChallengeUrl(
        isCheckpointRedirect ? redirectLocation : challengeUrl,
        this.baseUrl,
      );
      const detail = result
        ? `LinkedIn requested a login challenge (${result})`
        : "LinkedIn requested a login challenge";
      throw new LinkError("login_challenge", detail, { loginUrl });
    } else if (resp.status === 401 || result === "BAD_USERNAME_OR_PASSWORD") {
      throw new LinkError(
        "login_failed",
        `LinkedIn rejected the credentials (status ${resp.status})`,
      );
    } else {
      const detail = result
        ? `unexpected UAS login response (status ${resp.status}, result ${result})`
        : `unexpected UAS login response (status ${resp.status})`;
      throw new LinkError("upstream_error", detail);
    }

    const cookies = extractResponseCookies(resp);
    const liAt = cookies.get("li_at");
    const jsessionid = cookies.get("JSESSIONID") || bootJsession;
    if (liAt === "") {
      throw new LinkError("upstream_error", "login reported PASS but returned no li_at cookie");
    }

    const credentials: SiteCredentials = {
      liAt,
      jsessionid,
    };
    const bcookie = cookies.getRaw("bcookie") || bootCookies.getRaw("bcookie");
    if (bcookie !== "") credentials.bcookie = bcookie;
    const bscookie = cookies.getRaw("bscookie") || bootCookies.getRaw("bscookie");
    if (bscookie !== "") credentials.bscookie = bscookie;
    if (input.userAgent && input.userAgent.trim() !== "") {
      credentials.userAgent = input.userAgent.trim();
    }

    const account = await this.validate(credentials, input.proxy, signal);
    return { credentials, account, result };
  }

  async validate(
    credentials: SiteCredentials,
    proxy?: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const ctx = { baseUrl: this.baseUrl };
    const req = validateSessionOp.buildRequest({}, ctx);
    req.auth = credentials;
    if (proxy) req.proxy = proxy;

    const res = await this.transport.send(req, signal);
    const parsed = validateSessionOp.parseResponse(res, {}, ctx);
    return asRecord(parsed) ?? {};
  }
}

/**
 * Mobile LIAuthLibrary headers required by LinkedIn's UAS endpoints.
 * Sending Accept: application/json on the bootstrap GET causes LinkedIn to
 * return JSON and omit the JSESSIONID cookie, so only the credential POST requests JSON.
 */
function uasLoginHeaders(withJson: boolean): Record<string, string> {
  const h: Record<string, string> = {
    "x-li-user-agent": "LIAuthLibrary:3.2.4 com.linkedin.LinkedIn:8.8.1 iPhone:8.3",
    "user-agent": "LinkedIn/8.8.1 CFNetwork/711.3.18 Darwin/14.0.0",
    "x-user-language": "en",
    "x-user-locale": "en_US",
    "accept-language": "en-us",
  };
  if (withJson) {
    h.accept = "application/json";
    h["content-type"] = "application/x-www-form-urlencoded";
  }
  return h;
}

interface UASLoginBody {
  result: string;
  challengeUrl: string;
}

function parseUASLoginBody(body: string): UASLoginBody {
  try {
    const parsed: unknown = JSON.parse(body);
    const obj = asRecord(parsed);
    if (obj) {
      const result = typeof obj.login_result === "string" ? obj.login_result : "";
      const challengeUrl =
        firstNonEmptyString(obj.challenge_url, obj.checkpoint_url, obj.login_url) ?? "";
      if (result !== "" || challengeUrl !== "") {
        return { result, challengeUrl };
      }
    }
  } catch {
    // Fall back to substring extraction below.
  }

  const marker = `"login_result"`;
  const idx = body.indexOf(marker);
  if (idx < 0) return { result: "", challengeUrl: "" };
  let rest = body.slice(idx + marker.length);
  const colon = rest.indexOf(":");
  if (colon >= 0) rest = rest.slice(colon + 1);
  rest = rest.trimStart();
  if (rest.startsWith(`"`)) rest = rest.slice(1);
  const endQuote = rest.indexOf(`"`);
  return {
    result: endQuote >= 0 ? rest.slice(0, endQuote) : "",
    challengeUrl: "",
  };
}

function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const v of values) {
    if (typeof v === "string" && v.trim() !== "") {
      return v.trim();
    }
  }
  return undefined;
}

function isCheckpointLocation(location: string, baseUrl: string): boolean {
  if (location === "") return false;
  try {
    const parsed = new URL(location, baseUrl);
    return parsed.pathname === "/checkpoint" || parsed.pathname.startsWith("/checkpoint/");
  } catch {
    return location.includes("/checkpoint/");
  }
}

function resolveChallengeUrl(candidate: string, baseUrl: string): string {
  const defaultUrl = `${baseUrl}/checkpoint/lg/login`;
  if (candidate === "") return defaultUrl;
  try {
    return new URL(candidate, baseUrl).toString();
  } catch {
    return defaultUrl;
  }
}

function extractResponseCookies(res: SiteResponse): ParsedSetCookies {
  if (res.setCookies !== undefined) {
    return parseSetCookieEntries(res.setCookies);
  }
  return parseSetCookieHeader(headerLookup(res.headers, "set-cookie"));
}

interface ParsedSetCookies {
  get(name: string): string;
  getRaw(name: string): string;
  toCookieHeader(): string;
}

/**
 * Parses comma-joined Set-Cookie response headers back into name/value pairs.
 * Cookie expiration dates contain ", " sequences ("Wed, 23 Dec 2026 ..."), so a
 * comma only starts a new cookie when not inside quotes and the following token
 * looks like an RFC 6265 "name=" and not a weekday abbreviation.
 */
export function parseSetCookieHeader(joined: string): ParsedSetCookies {
  const entries: string[] = [];
  if (joined.trim() !== "") {
    let start = 0;
    let inQuotes = false;
    for (let i = 0; i < joined.length; i++) {
      const ch = joined[i];
      if (ch === `"`) {
        inQuotes = !inQuotes;
        continue;
      }
      if (ch === ";") {
        inQuotes = false;
        continue;
      }
      if (ch !== "," || inQuotes) continue;

      const seg = joined.slice(start, i);
      const afterComma = joined.slice(i + 1);
      const rest = afterComma.trimStart();
      if (
        start !== i &&
        SET_COOKIE_SPLIT_RE.test(rest) &&
        !SET_COOKIE_WEEKDAY_RE.test(rest)
      ) {
        entries.push(seg.trim());
        start = i + 1 + (afterComma.length - rest.length);
      }
    }
    entries.push(joined.slice(start).trim());
  }

  return parseSetCookieEntries(entries);
}

function parseSetCookieEntries(entries: readonly string[]): ParsedSetCookies {
  const pairs: Array<[string, string]> = [];
  for (const entry of entries) {
    const m = SET_COOKIE_NAME_VAL_RE.exec(entry.trim());
    if (m?.[1] !== undefined && m[2] !== undefined) {
      pairs.push([m[1], m[2].trim()]);
    }
  }

  const getRaw = (name: string): string => {
    for (const [k, v] of pairs) {
      if (k === name) return v;
    }
    return "";
  };

  return {
    getRaw,
    get: (name: string) => stripOuterQuotes(getRaw(name)),
    toCookieHeader: () => {
      const seen = new Map<string, string>();
      for (const [k, v] of pairs) {
        seen.set(k, v);
      }
      return Array.from(seen.entries())
        .map(([k, v]) => `${k}=${v}`)
        .join("; ");
    },
  };
}

function stripOuterQuotes(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === `"`) start++;
  while (end > start && value[end - 1] === `"`) end--;
  return value.slice(start, end);
}
