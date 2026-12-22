import { LinkError } from "../errors.js";

/**
 * Authenticated LinkedIn session stored in a SessionStore
 * and leased for pooled LinkedIn queries.
 */
export interface PoolSession {
  id: string;
  li_at: string;
  jsessionid: string;
  bcookie?: string;
  bscookie?: string;
  proxy?: string;
  user_agent?: string;
}

/**
 * Minimal database-agnostic contract for reading active LinkedIn sessions.
 *
 * Any backend (Cloudflare D1, PostgreSQL, Supabase, JSONL, in-memory, or a
 * custom adapter) can implement this single method.
 */
export interface SessionStore {
  /** Return all currently valid/active sessions available to the pool. */
  listActive(): Promise<PoolSession[]>;
}

/** Structural interface matching Cloudflare D1 (zero dependency on @cloudflare/workers-types). */
export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  first?<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results?: T[] }>;
  run?(): Promise<{ meta?: { changes?: number; last_row_id?: number } }>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
  exec?(query: string): Promise<unknown>;
  batch?<T = unknown>(statements: D1PreparedStatementLike[]): Promise<T[]>;
}

/** Generic SQL client interface (compatible with pg, postgres.js, Neon, PGlite, Hyperdrive). */
export interface SqlResult<T = Record<string, unknown>> {
  rows: T[];
  rowCount?: number | null;
}

export interface SqlClient {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<SqlResult<T>>;
}

// --- Session Validation & Parsing ---

const ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const PROXY_SCHEMES = new Set(["http:", "https:", "socks5:", "socks5h:"]);

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

export function isValidProxyUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return PROXY_SCHEMES.has(url.protocol) && url.hostname !== "";
  } catch {
    return false;
  }
}

export function normalizeJsessionid(value: string): string {
  return value.trim().replace(/^"+|"+$/g, "");
}

export function validateSessions(sessions: PoolSession[]): void {
  if (sessions.length === 0) {
    throw new LinkError("empty_sessions", "at least one session is required");
  }
  const seen = new Set<string>();
  sessions.forEach((session, index) => {
    const label = `session ${index + 1}`;
    if (!nonEmpty(session.id) || !ID_PATTERN.test(session.id.trim())) {
      throw new LinkError("invalid_session", `${label}: invalid id`);
    }
    if (!nonEmpty(session.li_at)) {
      throw new LinkError("invalid_session", `${label}: missing li_at`);
    }
    if (!nonEmpty(session.jsessionid)) {
      throw new LinkError("invalid_session", `${label}: missing jsessionid`);
    }
    const id = session.id.trim();
    if (seen.has(id)) {
      throw new LinkError("invalid_session", `${label}: duplicate id`);
    }
    seen.add(id);
    if (session.proxy && !isValidProxyUrl(session.proxy)) {
      throw new LinkError("invalid_session", `${label}: invalid proxy url`);
    }
  });
}

/**
 * Parses a raw session payload (JSON string or object) into a PoolSession.
 * Uses `fallbackId` when the payload omits `id` (e.g. sourced from a `session_id` column).
 */
export function parseSessionPayload(raw: unknown, fallbackId?: string): PoolSession | null {
  let obj: unknown = raw;
  if (typeof raw === "string") {
    try {
      obj = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return null;
  }
  const rec = obj as Record<string, unknown>;
  const id = nonEmpty(rec.id) ? rec.id : fallbackId;
  if (!nonEmpty(id) || !nonEmpty(rec.li_at) || !nonEmpty(rec.jsessionid)) {
    return null;
  }
  const session: PoolSession = {
    id: id.trim(),
    li_at: rec.li_at,
    jsessionid: rec.jsessionid,
  };
  if (nonEmpty(rec.bcookie)) session.bcookie = rec.bcookie;
  if (nonEmpty(rec.bscookie)) session.bscookie = rec.bscookie;
  if (nonEmpty(rec.proxy)) session.proxy = rec.proxy;
  if (nonEmpty(rec.user_agent)) session.user_agent = rec.user_agent;
  return session;
}

/** Parses newline-delimited JSON sessions, ignoring blank lines and `#` comments. */
export function parseJsonlSessions(content: string): PoolSession[] {
  const lines = content.split(/\r?\n/);
  const sessions: PoolSession[] = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = (lines[i] ?? "").trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new LinkError("invalid_session", `line ${i + 1}: invalid json`);
    }
    const sess = parseSessionPayload(parsed);
    if (!sess) {
      throw new LinkError(
        "invalid_session",
        `line ${i + 1}: missing required fields (id, li_at, jsessionid)`,
      );
    }
    sessions.push(sess);
  }
  if (sessions.length > 0) {
    validateSessions(sessions);
  }
  return sessions;
}
