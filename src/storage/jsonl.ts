import type { PoolSession, SessionStore } from "./types.js";
import { parseJsonlSessions } from "./types.js";

/**
 * Read-only SessionStore backed by newline-delimited JSON (Nitter/workey style).
 * Accepts either a static JSONL string or an async loader function (e.g. fs.readFile,
 * R2/KV fetch, or env var).
 */
export class JsonlSessionStore implements SessionStore {
  private readonly load: () => Promise<string> | string;

  constructor(source: string | (() => Promise<string> | string)) {
    this.load = typeof source === "function" ? source : () => source;
  }

  async listActive(): Promise<PoolSession[]> {
    const raw = await this.load();
    return parseJsonlSessions(raw);
  }
}
