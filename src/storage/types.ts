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
  /** Optional cleanup hook (e.g. closing database pools or clients). */
  close?(): Promise<void> | void;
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
  close?(): Promise<void> | void;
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
  return value.trim().replace(/^"+|"+$/g, "").trim();
}

function validateSessionsWithLabels(
  sessions: readonly PoolSession[],
  getLabel: (index: number) => string = (index) => `session ${index + 1}`,
): void {
  if (sessions.length === 0) {
    throw new LinkError("empty_sessions", "at least one session is required");
  }
  const seen = new Set<string>();
  sessions.forEach((session, index) => {
    const label = getLabel(index);
    if (!nonEmpty(session.id) || !ID_PATTERN.test(session.id.trim())) {
      throw new LinkError("invalid_session", `${label}: invalid id`);
    }
    if (!nonEmpty(session.li_at)) {
      throw new LinkError("invalid_session", `${label}: missing li_at`);
    }
    const jsessionid =
      typeof session.jsessionid === "string" ? normalizeJsessionid(session.jsessionid) : "";
    if (!nonEmpty(jsessionid)) {
      throw new LinkError("invalid_session", `${label}: missing jsessionid`);
    }
    const id = session.id.trim();
    if (seen.has(id)) {
      throw new LinkError("invalid_session", `${label}: duplicate id`);
    }
    seen.add(id);
    if (session.proxy !== undefined && session.proxy !== null && session.proxy !== "") {
      if (typeof session.proxy !== "string" || !isValidProxyUrl(session.proxy.trim())) {
        throw new LinkError("invalid_session", `${label}: invalid proxy url`);
      }
    }
  });
}

export function validateSessions(sessions: PoolSession[]): void {
  validateSessionsWithLabels(sessions);
}

const OPTIONAL_SESSION_STRING_FIELDS = [
  "bcookie",
  "bscookie",
  "proxy",
  "user_agent",
] as const;

function readOptionalSessionString(
  rec: Record<string, unknown>,
  field: (typeof OPTIONAL_SESSION_STRING_FIELDS)[number],
): string | undefined {
  const value = rec[field];
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new LinkError("invalid_session", `invalid ${field}: expected string`);
  }
  const trimmed = value.trim();
  if (trimmed === "") {
    return undefined;
  }
  if (field === "proxy" && !isValidProxyUrl(trimmed)) {
    throw new LinkError("invalid_session", "invalid proxy url");
  }
  return trimmed;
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
  const jsessionid =
    typeof rec.jsessionid === "string" ? normalizeJsessionid(rec.jsessionid) : "";
  if (!nonEmpty(id) || !nonEmpty(rec.li_at) || !nonEmpty(jsessionid)) {
    return null;
  }
  const session: PoolSession = {
    id: id.trim(),
    li_at: rec.li_at.trim(),
    jsessionid,
  };
  for (const field of OPTIONAL_SESSION_STRING_FIELDS) {
    const value = readOptionalSessionString(rec, field);
    if (value !== undefined) {
      session[field] = value;
    }
  }
  return session;
}

export interface SessionRowLike {
  session_id?: string | null;
  payload?: unknown;
}

export interface ParseSessionRowsOptions {
  onInvalidRow?: (err: unknown, index: number) => void;
  strict?: boolean;
}

/**
 * Parses and validates database session rows (typically ordered `version_id ASC`).
 * By default (`strict: false`), skips invalid rows cleanly via `onInvalidRow` and keeps
 * the latest row per `session.id`. When `strict: true`, throws on invalid or duplicate rows.
 */
export function parseSessionRows(
  rows: readonly SessionRowLike[],
  options: ParseSessionRowsOptions = {},
): PoolSession[] {
  const { onInvalidRow, strict = false } = options;
  const parsed: PoolSession[] = [];

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    try {
      if (!row || typeof row !== "object") {
        throw new LinkError("invalid_session", `row ${i + 1}: invalid row object`);
      }
      const session = parseSessionPayload(row.payload, row.session_id ?? undefined);
      if (!session) {
        throw new LinkError(
          "invalid_session",
          `row ${i + 1}: missing required fields (id, li_at, jsessionid)`,
        );
      }
      validateSessionsWithLabels([session], () => `row ${i + 1}`);
      parsed.push(session);
    } catch (error) {
      if (strict) {
        if (
          error instanceof LinkError &&
          error.code === "invalid_session" &&
          !error.message.startsWith(`row ${i + 1}:`)
        ) {
          throw new LinkError("invalid_session", `row ${i + 1}: ${error.message}`, {
            cause: error,
          });
        }
        throw error;
      }
      onInvalidRow?.(error, i);
    }
  }

  if (parsed.length === 0) {
    return [];
  }

  if (strict) {
    validateSessionsWithLabels(parsed);
    return parsed;
  }

  const byId = new Map<string, PoolSession>();
  for (const session of parsed) {
    byId.delete(session.id);
    byId.set(session.id, session);
  }
  const deduped = Array.from(byId.values());
  validateSessionsWithLabels(deduped);
  return deduped;
}

/** Parses newline-delimited JSON sessions, ignoring blank lines and `#` comments. */
export function parseJsonlSessions(content: string): PoolSession[] {
  const lines = content.split(/\r?\n/);
  const sessions: PoolSession[] = [];
  const lineNumbers: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = (lines[i] ?? "").trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new LinkError("invalid_session", `line ${i + 1}: invalid json`);
    }
    let sess: PoolSession | null;
    try {
      sess = parseSessionPayload(parsed);
    } catch (error) {
      if (error instanceof LinkError && error.code === "invalid_session") {
        throw new LinkError("invalid_session", `line ${i + 1}: ${error.message}`, {
          cause: error,
        });
      }
      throw error;
    }
    if (!sess) {
      throw new LinkError(
        "invalid_session",
        `line ${i + 1}: missing required fields (id, li_at, jsessionid)`,
      );
    }
    sessions.push(sess);
    lineNumbers.push(i + 1);
  }
  if (sessions.length > 0) {
    validateSessionsWithLabels(sessions, (index) => `line ${lineNumbers[index] ?? index + 1}`);
  }
  return sessions;
}
