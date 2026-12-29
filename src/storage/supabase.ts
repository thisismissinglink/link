import { LinkError } from "../errors.js";
import type { PoolSession, SessionRowLike, SessionStore } from "./types.js";
import { parseSessionRows } from "./types.js";

const IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_ROWS = 1000;

export interface SupabaseSessionStoreOptions {
  /** Supabase project URL, e.g. `https://<project-ref>.supabase.co`. */
  url: string;
  /** Supabase API key (service role or scoped key with SELECT access). */
  key: string;
  /** Table name exposed by PostgREST. Defaults to `"session_versions"`. */
  table?: string;
  /** Optional Postgres schema sent via the `Accept-Profile` header. */
  schema?: string;
  /** Optional custom `fetch` implementation. Defaults to `globalThis.fetch`. */
  fetch?: typeof fetch;
  /** Request timeout in milliseconds. Defaults to `10_000`. */
  timeoutMs?: number;
  /** Maximum number of rows requested via the PostgREST `Range` header. Defaults to `1000`. */
  maxRows?: number;
}

/**
 * Read-only SessionStore backed by the Supabase PostgREST HTTP API using
 * standard `fetch` (zero external runtime dependencies).
 */
export class SupabaseSessionStore implements SessionStore {
  private readonly endpoint: string;
  private readonly headers: Record<string, string>;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxRows: number;

  constructor(options: SupabaseSessionStoreOptions) {
    const rawUrl = (options.url ?? "").trim().replace(/\/+$/, "");
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new LinkError("session_store_error", "invalid supabase url", { status: 500 });
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new LinkError("session_store_error", "invalid supabase url protocol", { status: 500 });
    }

    const key = (options.key ?? "").trim();
    if (key === "") {
      throw new LinkError("session_store_error", "supabase key is required", { status: 500 });
    }

    const table = options.table ?? "session_versions";
    if (!IDENTIFIER_PATTERN.test(table)) {
      throw new LinkError("session_store_error", "invalid supabase table name", { status: 500 });
    }

    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new LinkError("session_store_error", "supabase timeoutMs must be a positive number", {
        status: 500,
      });
    }

    const maxRows = options.maxRows ?? DEFAULT_MAX_ROWS;
    if (!Number.isInteger(maxRows) || maxRows < 1) {
      throw new LinkError("session_store_error", "supabase maxRows must be a positive integer", {
        status: 500,
      });
    }

    const headers: Record<string, string> = {
      apikey: key,
      Authorization: `Bearer ${key}`,
      Accept: "application/json",
      Range: `0-${maxRows - 1}`,
    };

    if (options.schema !== undefined && options.schema !== "") {
      if (!IDENTIFIER_PATTERN.test(options.schema)) {
        throw new LinkError("session_store_error", "invalid supabase schema name", { status: 500 });
      }
      headers["Accept-Profile"] = options.schema;
    }

    this.endpoint = `${rawUrl}/rest/v1/${table}?select=session_id,payload&valid=eq.true&order=version_id.asc`;
    this.headers = headers;
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.timeoutMs = timeoutMs;
    this.maxRows = maxRows;
  }

  async listActive(): Promise<PoolSession[]> {
    const fetchFn = this.fetchImpl;
    let body: unknown;
    try {
      const response = await fetchFn(this.endpoint, {
        method: "GET",
        headers: this.headers,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new LinkError(
          "session_store_error",
          `supabase session query failed (HTTP ${response.status})`,
          { status: 502 },
        );
      }
      body = await response.json();
    } catch (error) {
      if (error instanceof LinkError) throw error;
      throw new LinkError("session_store_error", "failed to read sessions from supabase", {
        status: 502,
        cause: error,
      });
    }

    if (!Array.isArray(body)) {
      throw new LinkError("session_store_error", "unexpected supabase session response", {
        status: 502,
      });
    }

    return parseSessionRows(body as SessionRowLike[]);
  }
}
