export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSeconds: number;
}

export interface RateLimiter {
  allow(key: string): RateLimitResult | Promise<RateLimitResult>;
  readonly limit: number;
}

export interface TokenBucketRateLimiterOptions {
  requestsPerMinute?: number;
  burst?: number;
  pruneIntervalMs?: number;
  maxBuckets?: number;
  now?: () => number;
}

interface Bucket {
  tokens: number;
  lastRefillAt: number;
}

const DEFAULT_REQUESTS_PER_MINUTE = 60;
const DEFAULT_PRUNE_INTERVAL_MS = 60_000;
const DEFAULT_MAX_BUCKETS = 10_000;

function resolvePositiveFinite(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return value;
}

function resolveNonNegativeFinite(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(0, value);
}

/**
 * Per-key (e.g. per-IP) token bucket rate limiter with bounded memory
 * via periodic stale-bucket pruning and LRU overflow eviction.
 */
export class TokenBucketRateLimiter implements RateLimiter {
  readonly limit: number;

  private readonly burst: number;
  private readonly refillRatePerMs: number;
  private readonly pruneIntervalMs: number;
  private readonly maxBuckets: number;
  private readonly now: () => number;

  private readonly buckets = new Map<string, Bucket>();
  private lastPruneAt: number;

  constructor(options: TokenBucketRateLimiterOptions = {}) {
    this.limit = resolveNonNegativeFinite(
      options.requestsPerMinute,
      DEFAULT_REQUESTS_PER_MINUTE,
    );
    const defaultBurst = this.limit > 0 ? this.limit : 1;
    this.burst = Math.max(1, resolvePositiveFinite(options.burst, defaultBurst));
    this.refillRatePerMs = this.limit / 60_000;
    this.pruneIntervalMs = resolvePositiveFinite(
      options.pruneIntervalMs,
      DEFAULT_PRUNE_INTERVAL_MS,
    );
    this.maxBuckets = Math.max(
      1,
      Math.floor(resolvePositiveFinite(options.maxBuckets, DEFAULT_MAX_BUCKETS)),
    );
    this.now = options.now ?? (() => Date.now());
    this.lastPruneAt = this.now();
  }

  allow(key: string): RateLimitResult {
    if (this.limit <= 0) {
      return { allowed: false, limit: 0, remaining: 0, retryAfterSeconds: 60 };
    }

    const now = this.now();
    if (now - this.lastPruneAt >= this.pruneIntervalMs) {
      this.prune(now);
    }

    let bucket = this.buckets.get(key);
    if (!bucket) {
      while (this.buckets.size >= this.maxBuckets) {
        const oldestKey = this.buckets.keys().next().value;
        if (oldestKey === undefined) break;
        this.buckets.delete(oldestKey);
      }
      bucket = { tokens: this.burst, lastRefillAt: now };
    } else {
      const elapsed = Math.max(0, now - bucket.lastRefillAt);
      bucket.tokens = Math.min(this.burst, bucket.tokens + elapsed * this.refillRatePerMs);
      bucket.lastRefillAt = now;
      // Maintain LRU order so active clients stay at the tail of the Map.
      this.buckets.delete(key);
    }

    this.buckets.set(key, bucket);

    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return {
        allowed: true,
        limit: this.limit,
        remaining: Math.floor(bucket.tokens),
        retryAfterSeconds: 0,
      };
    }

    const needed = 1 - bucket.tokens;
    const retryAfterMs = needed / this.refillRatePerMs;
    const retryAfterSeconds = Number.isFinite(retryAfterMs)
      ? Math.max(1, Math.ceil(retryAfterMs / 1000))
      : 60;
    return {
      allowed: false,
      limit: this.limit,
      remaining: 0,
      retryAfterSeconds,
    };
  }

  private prune(now: number): void {
    this.lastPruneAt = now;
    for (const [key, bucket] of this.buckets) {
      const elapsed = Math.max(0, now - bucket.lastRefillAt);
      const refilled = bucket.tokens + elapsed * this.refillRatePerMs;
      if (refilled >= this.burst) {
        this.buckets.delete(key);
      }
    }
  }
}
