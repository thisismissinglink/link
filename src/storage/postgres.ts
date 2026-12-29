import { LinkError } from "../errors.js";
import type { PoolSession, SessionRowLike, SessionStore, SqlClient } from "./types.js";
import { parseSessionRows } from "./types.js";

const TABLE_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$/;

export interface PostgresSessionStoreOptions {
  /** Table name (optionally schema-qualified). Defaults to `"session_versions"`. */
  table?: string;
  /** Optional cleanup callback invoked by `close()`, overriding `sql.close()`. */
  close?: () => Promise<void> | void;
}

/**
 * Read-only SessionStore backed by any PostgreSQL SqlClient
 * (`pg`, `postgres.js`, Neon, PGlite, Cloudflare Hyperdrive, etc.).
 * Reads rows where `valid = true` ordered by `version_id ASC`, matching the
 * existing `workey`/`worse` `session_versions` schema.
 */
export class PostgresSessionStore implements SessionStore {
  private readonly query: string;
  private readonly onClose?: () => Promise<void> | void;

  constructor(
    private readonly sql: SqlClient,
    options: PostgresSessionStoreOptions = {},
  ) {
    const table = options.table ?? "session_versions";
    if (!TABLE_NAME_PATTERN.test(table)) {
      throw new LinkError("session_store_error", "invalid postgres table name", { status: 500 });
    }
    this.query = `SELECT session_id, payload FROM ${table} WHERE valid = true ORDER BY version_id ASC`;
    this.onClose = options.close;
  }

  async listActive(): Promise<PoolSession[]> {
    let rows: SessionRowLike[];
    try {
      const result = await this.sql.query<SessionRowLike>(this.query);
      rows = result.rows ?? [];
    } catch (error) {
      throw new LinkError("session_store_error", "failed to read sessions from postgres", {
        status: 500,
        cause: error,
      });
    }

    return parseSessionRows(rows);
  }

  async close(): Promise<void> {
    if (this.onClose) {
      await this.onClose();
      return;
    }
    await this.sql.close?.();
  }
}
