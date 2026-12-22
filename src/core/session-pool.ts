import { LinkError } from "../errors.js";
import { type PoolSession, type SessionStore } from "../storage/types.js";

export type SessionOutcome = "ok" | "rate_limited" | "auth_failed" | "error";

export interface PoolHealth {
  sessions_total: number;
  sessions_healthy: number;
  sessions_cooldown: number;
  sessions_unhealthy: number;
  active_leases: number;
}

export interface SessionLease {
  readonly session: PoolSession;
  release(outcome: SessionOutcome): void;
}

export interface SessionPoolOptions {
  store: SessionStore;
  syncIntervalMs?: number;
  maxInFlightPerSession?: number;
  baseCooldownMs?: number;
  maxRateLimitCooldownMs?: number;
  authCooldownMs?: number;
  errorThreshold?: number;
  errorCooldownMs?: number;
  now?: () => number;
}

type SlotStatus = "healthy" | "cooldown" | "unhealthy";

interface Slot {
  session: PoolSession;
  fingerprint: string;
  inFlight: number;
  consecutiveErrors: number;
  rateLimitCount: number;
  cooldownUntil: number;
  status: SlotStatus;
}

const DEFAULT_SYNC_INTERVAL_MS = 60_000;
const DEFAULT_MAX_IN_FLIGHT = 4;
const DEFAULT_BASE_COOLDOWN_MS = 60_000;
const DEFAULT_MAX_RATE_LIMIT_COOLDOWN_MS = 30 * 60_000;
const DEFAULT_AUTH_COOLDOWN_MS = 15 * 60_000;
const DEFAULT_ERROR_THRESHOLD = 3;
const DEFAULT_ERROR_COOLDOWN_MS = 15_000;

function sessionFingerprint(session: PoolSession): string {
  return JSON.stringify([
    session.id.trim(),
    session.li_at,
    session.jsessionid,
    session.bcookie ?? "",
    session.bscookie ?? "",
    session.proxy ?? "",
    session.user_agent ?? "",
  ]);
}

/**
 * Multi-replica-safe session pool backed by an anonymous SessionStore.
 *
 * Performs periodic/lazy sync against the store while preserving circuit-breaker
 * state for unchanged sessions, and selects the least-busy healthy session.
 */
export class SessionPool {
  private readonly store: SessionStore;
  private readonly syncIntervalMs: number;
  private readonly maxInFlightPerSession: number;
  private readonly baseCooldownMs: number;
  private readonly maxRateLimitCooldownMs: number;
  private readonly authCooldownMs: number;
  private readonly errorThreshold: number;
  private readonly errorCooldownMs: number;
  private readonly now: () => number;

  private slots = new Map<string, Slot>();
  private lastSyncAt = 0;
  private synced = false;
  private syncPromise: Promise<void> | null = null;
  private activeLeases = 0;
  private cursor = 0;

  constructor(options: SessionPoolOptions) {
    this.store = options.store;
    this.syncIntervalMs = options.syncIntervalMs ?? DEFAULT_SYNC_INTERVAL_MS;
    this.maxInFlightPerSession = options.maxInFlightPerSession ?? DEFAULT_MAX_IN_FLIGHT;
    this.baseCooldownMs = options.baseCooldownMs ?? DEFAULT_BASE_COOLDOWN_MS;
    this.maxRateLimitCooldownMs = options.maxRateLimitCooldownMs ?? DEFAULT_MAX_RATE_LIMIT_COOLDOWN_MS;
    this.authCooldownMs = options.authCooldownMs ?? DEFAULT_AUTH_COOLDOWN_MS;
    this.errorThreshold = options.errorThreshold ?? DEFAULT_ERROR_THRESHOLD;
    this.errorCooldownMs = options.errorCooldownMs ?? DEFAULT_ERROR_COOLDOWN_MS;
    this.now = options.now ?? (() => Date.now());
  }

  /** Pulls active sessions from the backing store, preserving breaker state for unchanged sessions. */
  sync(): Promise<void> {
    if (this.syncPromise) {
      return this.syncPromise;
    }
    const promise = this.performSync().finally(() => {
      if (this.syncPromise === promise) {
        this.syncPromise = null;
      }
    });
    this.syncPromise = promise;
    return promise;
  }

  private async performSync(): Promise<void> {
    const active = await this.store.listActive();
    const nextSlots = new Map<string, Slot>();

    for (const session of active) {
      const fingerprint = sessionFingerprint(session);
      const existing = this.slots.get(session.id);
      if (existing && existing.fingerprint === fingerprint) {
        nextSlots.set(session.id, existing);
      } else {
        nextSlots.set(session.id, {
          session,
          fingerprint,
          inFlight: 0,
          consecutiveErrors: 0,
          rateLimitCount: 0,
          cooldownUntil: 0,
          status: "healthy",
        });
      }
    }

    this.slots = nextSlots;
    this.lastSyncAt = this.now();
    this.synced = true;
  }

  private needsSync(now: number): boolean {
    if (!this.synced) return true;
    return this.syncIntervalMs > 0 && now - this.lastSyncAt >= this.syncIntervalMs;
  }

  /** Acquires a lease for the least-busy eligible session, syncing lazily when stale. */
  async acquire(excludeIds?: readonly string[]): Promise<SessionLease> {
    if (this.needsSync(this.now())) {
      await this.sync();
    }

    const now = this.now();
    const list = Array.from(this.slots.values());
    if (list.length === 0) {
      throw new LinkError("no_available_session", "no available session in pool");
    }

    const excluded = excludeIds && excludeIds.length > 0 ? new Set(excludeIds) : null;
    let best: Slot | null = null;
    let bestIndex = -1;
    const start = this.cursor % list.length;

    for (let offset = 0; offset < list.length; offset++) {
      const idx = (start + offset) % list.length;
      const slot = list[idx];
      if (!slot) continue;
      if (excluded?.has(slot.session.id)) continue;
      if (slot.cooldownUntil > now) continue;
      if (slot.inFlight >= this.maxInFlightPerSession) continue;

      if (!best || slot.inFlight < best.inFlight) {
        best = slot;
        bestIndex = idx;
        if (slot.inFlight === 0) break;
      }
    }

    if (!best) {
      throw new LinkError("no_available_session", "no available session in pool");
    }

    this.cursor = (bestIndex + 1) % list.length;
    best.inFlight += 1;
    this.activeLeases += 1;

    const leasedSlot = best;
    let released = false;
    return {
      session: leasedSlot.session,
      release: (outcome: SessionOutcome): void => {
        if (released) return;
        released = true;
        leasedSlot.inFlight = Math.max(0, leasedSlot.inFlight - 1);
        this.activeLeases = Math.max(0, this.activeLeases - 1);
        this.applyOutcome(leasedSlot, outcome, this.now());
      },
    };
  }

  private applyOutcome(slot: Slot, outcome: SessionOutcome, now: number): void {
    switch (outcome) {
      case "ok":
        slot.consecutiveErrors = 0;
        slot.rateLimitCount = 0;
        slot.cooldownUntil = 0;
        slot.status = "healthy";
        break;
      case "rate_limited": {
        slot.consecutiveErrors = 0;
        slot.rateLimitCount += 1;
        const backoff = Math.min(
          this.maxRateLimitCooldownMs,
          this.baseCooldownMs * 2 ** (slot.rateLimitCount - 1),
        );
        slot.cooldownUntil = Math.max(slot.cooldownUntil, now + backoff);
        slot.status = "cooldown";
        break;
      }
      case "auth_failed":
        slot.consecutiveErrors = 0;
        slot.cooldownUntil = Math.max(slot.cooldownUntil, now + this.authCooldownMs);
        slot.status = "unhealthy";
        break;
      case "error":
        slot.consecutiveErrors += 1;
        if (slot.consecutiveErrors >= this.errorThreshold) {
          slot.cooldownUntil = Math.max(slot.cooldownUntil, now + this.errorCooldownMs);
          if (slot.status !== "unhealthy") {
            slot.status = "cooldown";
          }
        }
        break;
    }
  }

  /** Returns a snapshot of pool health counts at the current instant. */
  health(): PoolHealth {
    const now = this.now();
    let healthy = 0;
    let cooldown = 0;
    let unhealthy = 0;

    for (const slot of this.slots.values()) {
      if (slot.cooldownUntil > now) {
        if (slot.status === "unhealthy") {
          unhealthy += 1;
        } else {
          cooldown += 1;
        }
      } else {
        healthy += 1;
      }
    }

    return {
      sessions_total: this.slots.size,
      sessions_healthy: healthy,
      sessions_cooldown: cooldown,
      sessions_unhealthy: unhealthy,
      active_leases: this.activeLeases,
    };
  }
}
