import { LinkError } from "../errors.js";
import type { PoolSession, SessionStore, SqlClient } from "./types.js";
import { parseSessionPayload } from "./types.js";

const TABLE_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$/;

interface PostgresSessionRow {
  session_id?: string | null;
  payload?: unknown;
}

export interface PostgresSessionStoreOptions {
  /** Table name (optionally schema-qualified). Defaults to `"session_versions"`. */
  table?: string;
}

/**
 * Read-only SessionStore backed by any PostgreSQL SqlClient
 * (`pg`, `postgres.js`, Neon, PGlite, Cloudflare Hyperdrive, etc.).
 * Reads rows where `valid = true` ordered by `version_id ASC`, matching the
 * existing `workey`/`worse` `session_versions` schema.
 */
export class PostgresSessionStore implements SessionStore {
  private readonly query: string;

  constructor(
    private readonly sql: SqlClient,
    options: PostgresSessionStoreOptions = {},
  ) {
    const table = options.table ?? "session_versions";
    if (!TABLE_NAME_PATTERN.test(table)) {
      throw new LinkError("session_store_error", "invalid postgres table name", { status: 500 });
    }
    this.query = `SELECT session_id, payload FROM ${table} WHERE valid = true ORDER BY version_id ASC`;
  }

  async listActive(): Promise<PoolSession[]> {
    let rows: PostgresSessionRow[];
    try {
      const result = await this.sql.query<PostgresSessionRow>(this.query);
      rows = result.rows ?? [];
    } catch (error) {
      throw new LinkError("session_store_error", "failed to read sessions from postgres", {
        status: 500,
        cause: error,
      });
    }

    const sessions: PoolSession[] = [];
    for (const row of rows) {
      const session = parseSessionPayload(row.payload, row.session_id ?? undefined);
      if (session) sessions.push(session);
    }
    return sessions;
  }
}
