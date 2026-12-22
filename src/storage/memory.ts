import type { PoolSession, SessionStore } from "./types.js";
import { validateSessions } from "./types.js";

/**
 * In-memory SessionStore for tests, local development, and static configs.
 */
export class MemorySessionStore implements SessionStore {
  private sessions: PoolSession[] = [];

  constructor(initialSessions: PoolSession[] = []) {
    if (initialSessions.length > 0) {
      this.setSessions(initialSessions);
    }
  }

  /** Replace all active sessions (passing an empty array clears the store). */
  setSessions(sessions: PoolSession[]): void {
    if (sessions.length === 0) {
      this.sessions = [];
      return;
    }
    validateSessions(sessions);
    this.sessions = sessions.map((session) => ({ ...session, id: session.id.trim() }));
  }

  async listActive(): Promise<PoolSession[]> {
    return this.sessions.map((session) => ({ ...session }));
  }
}
