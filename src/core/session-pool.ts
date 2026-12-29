import { LinkError } from "../errors.js";
import { type PoolSession, type SessionStore } from "../storage/types.js";

export type SessionOutcome = "ok" | "rate_limited" | "auth_failed" | "error" | "cancel";
export type LeaseOutcome = SessionOutcome;

export interface PoolHealth {
  sessions_total: number;
  sessions_healthy: number;
  sessions_cooldown: number;
  sessions_unhealthy: number;
  active_leases: number;
  last_sync_error?: string;
}

export interface SessionLease {
  readonly session: PoolSession;
  release(outcome: SessionOutcome): void;
}

/** Contract consumed by executors to lease, refresh, and inspect pooled sessions. */
export interface SessionPoolLike {
  acquire(excludeIds?: readonly string[]): Promise<SessionLease>;
  sync(): Promise<void>;
  health(): PoolHealth;
}

export interface SessionPoolOptions {
  store: SessionStore;
  /**
   * Minimum interval between background syncs in milliseconds (default 60_000).
   * Set to `0` to sync once on initial acquisition and disable periodic re-sync.
   */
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
const SYNC_ERROR_RETRY_MS = 10_000;

function validateNumberOption(
  value: number | undefined,
  fallback: number,
  name: string,
  options: { min: number; inclusive?: boolean; integer?: boolean },
): number {
  const resolved = value ?? fallback;
  const inclusive = options.inclusive ?? true;
  const outOfRange = inclusive ? resolved < options.min : resolved <= options.min;
  if (!Number.isFinite(resolved) || outOfRange || (options.integer && !Number.isInteger(resolved))) {
    const cmp = inclusive ? ">=" : ">";
    const kind = options.integer ? "integer" : "number";
    throw new RangeError(`${name} must be a finite ${kind} ${cmp} ${options.min}`);
  }
  return resolved;
}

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

function isExcludedId(
  id: string,
  excludeIds: readonly string[] | undefined,
  excludedSet: Set<string> | null,
): boolean {
  if (!excludeIds || excludeIds.length === 0) return false;
  if (excludedSet !== null) return excludedSet.has(id);
  return excludeIds.includes(id);
}

/**
 * Multi-replica-safe session pool backed by an anonymous SessionStore.
 *
 * Performs periodic/lazy sync against the store while preserving circuit-breaker
 * state for unchanged sessions, and selects the least-busy healthy session.
 */
export class SessionPool implements SessionPoolLike {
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
  private nextSyncAt = 0;
  private synced = false;
  private lastSyncError: string | undefined;
  private syncPromise: Promise<void> | null = null;
  private activeLeases = 0;
  private cursor = 0;

  constructor(options: SessionPoolOptions) {
    this.store = options.store;
    this.syncIntervalMs = validateNumberOption(
      options.syncIntervalMs,
      DEFAULT_SYNC_INTERVAL_MS,
      "syncIntervalMs",
      { min: 0 },
    );
    this.maxInFlightPerSession = validateNumberOption(
      options.maxInFlightPerSession,
      DEFAULT_MAX_IN_FLIGHT,
      "maxInFlightPerSession",
      { min: 1, integer: true },
    );
    this.baseCooldownMs = validateNumberOption(
      options.baseCooldownMs,
      DEFAULT_BASE_COOLDOWN_MS,
      "baseCooldownMs",
      { min: 0, inclusive: false },
    );
    this.maxRateLimitCooldownMs = validateNumberOption(
      options.maxRateLimitCooldownMs,
      DEFAULT_MAX_RATE_LIMIT_COOLDOWN_MS,
      "maxRateLimitCooldownMs",
      { min: 0, inclusive: false },
    );
    this.authCooldownMs = validateNumberOption(
      options.authCooldownMs,
      DEFAULT_AUTH_COOLDOWN_MS,
      "authCooldownMs",
      { min: 0, inclusive: false },
    );
    this.errorThreshold = validateNumberOption(
      options.errorThreshold,
      DEFAULT_ERROR_THRESHOLD,
      "errorThreshold",
      { min: 1, integer: true },
    );
    this.errorCooldownMs = validateNumberOption(
      options.errorCooldownMs,
      DEFAULT_ERROR_COOLDOWN_MS,
      "errorCooldownMs",
      { min: 0, inclusive: false },
    );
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
    try {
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
            inFlight: existing ? existing.inFlight : 0,
            consecutiveErrors: 0,
            rateLimitCount: 0,
            cooldownUntil: 0,
            status: "healthy",
          });
        }
      }

      this.slots = nextSlots;
      const syncedAt = this.now();
      this.nextSyncAt = this.syncIntervalMs > 0 ? syncedAt + this.syncIntervalMs : Infinity;
      this.synced = true;
      this.lastSyncError = undefined;
    } catch (err) {
      this.lastSyncError = err instanceof Error ? err.message : String(err);
      if (this.synced && this.syncIntervalMs > 0) {
        const retryDelay = Math.min(this.syncIntervalMs, SYNC_ERROR_RETRY_MS);
        this.nextSyncAt = this.now() + retryDelay;
      }
      if (err instanceof LinkError) {
        throw err;
      }
      throw new LinkError("session_store_error", "failed to load sessions from store", {
        status: 500,
        cause: err,
      });
    }
  }

  private needsSync(now: number): boolean {
    if (!this.synced) return true;
    return this.syncIntervalMs > 0 && now >= this.nextSyncAt;
  }

  /** Acquires a lease for the least-busy eligible session, syncing lazily when stale. */
  async acquire(excludeIds?: readonly string[]): Promise<SessionLease> {
    if (this.needsSync(this.now())) {
      try {
        await this.sync();
      } catch (err) {
        if (!this.synced || this.slots.size === 0) {
          throw err;
        }
      }
    }

    const total = this.slots.size;
    if (total === 0) {
      throw new LinkError("no_available_session", "no available session in pool");
    }

    const now = this.now();
    const excludedSet = excludeIds && excludeIds.length > 4 ? new Set(excludeIds) : null;
    const start = this.cursor % total;

    let best: Slot | null = null;
    let bestIndex = -1;
    let bestOrder = total;
    let idx = 0;

    for (const slot of this.slots.values()) {
      const currentIdx = idx++;
      if (isExcludedId(slot.session.id, excludeIds, excludedSet)) continue;
      if (slot.cooldownUntil > now) continue;
      if (slot.inFlight >= this.maxInFlightPerSession) continue;

      const order = currentIdx >= start ? currentIdx - start : currentIdx - start + total;
      if (!best || slot.inFlight < best.inFlight || (slot.inFlight === best.inFlight && order < bestOrder)) {
        best = slot;
        bestIndex = currentIdx;
        bestOrder = order;
        if (slot.inFlight === 0 && currentIdx >= start) break;
      }
    }

    if (!best) {
      throw new LinkError("no_available_session", "no available session in pool");
    }

    this.cursor = (bestIndex + 1) % total;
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

        const currentSlot = this.slots.get(leasedSlot.session.id);
        if (currentSlot === leasedSlot) {
          this.applyOutcome(leasedSlot, outcome, this.now());
        } else if (currentSlot) {
          currentSlot.inFlight = Math.max(0, currentSlot.inFlight - 1);
        }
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
      case "cancel":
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
      case "error": {
        if (slot.cooldownUntil <= now) {
          if (slot.consecutiveErrors >= this.errorThreshold) {
            slot.consecutiveErrors = 0;
          }
          if (slot.status !== "healthy") {
            slot.status = "healthy";
          }
        }
        slot.consecutiveErrors += 1;
        if (slot.consecutiveErrors >= this.errorThreshold) {
          const activeUnhealthy = slot.status === "unhealthy" && slot.cooldownUntil > now;
          slot.cooldownUntil = Math.max(slot.cooldownUntil, now + this.errorCooldownMs);
          if (!activeUnhealthy) {
            slot.status = "cooldown";
          }
        }
        break;
      }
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

    const snapshot: PoolHealth = {
      sessions_total: this.slots.size,
      sessions_healthy: healthy,
      sessions_cooldown: cooldown,
      sessions_unhealthy: unhealthy,
      active_leases: this.activeLeases,
    };
    if (this.lastSyncError !== undefined) {
      snapshot.last_sync_error = this.lastSyncError;
    }
    return snapshot;
  }
}
