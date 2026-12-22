import { LinkError } from "../errors.js";
import type { D1DatabaseLike, PoolSession, SessionStore } from "./types.js";
import { parseSessionPayload } from "./types.js";

const TABLE_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

interface D1SessionRow {
  session_id?: string | null;
  payload?: unknown;
}

export interface D1SessionStoreOptions {
  /** Table name storing session versions. Defaults to `"session_versions"`. */
  table?: string;
}

/**
 * Read-only SessionStore backed by Cloudflare D1 (SQLite).
 * Reads rows where `valid = 1` ordered by `version_id ASC`.
 */
export class D1SessionStore implements SessionStore {
  private readonly query: string;

  constructor(
    private readonly db: D1DatabaseLike,
    options: D1SessionStoreOptions = {},
  ) {
    const table = options.table ?? "session_versions";
    if (!TABLE_NAME_PATTERN.test(table)) {
      throw new LinkError("session_store_error", "invalid d1 table name", { status: 500 });
    }
    this.query = `SELECT session_id, payload FROM ${table} WHERE valid = 1 ORDER BY version_id ASC`;
  }

  async listActive(): Promise<PoolSession[]> {
    let rows: D1SessionRow[];
    try {
      const result = await this.db.prepare(this.query).all<D1SessionRow>();
      rows = result.results ?? [];
    } catch (error) {
      throw new LinkError("session_store_error", "failed to read sessions from d1", {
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
