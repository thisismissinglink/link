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
    const rpm = options.requestsPerMinute ?? DEFAULT_REQUESTS_PER_MINUTE;
    this.limit = Math.max(0, rpm);
    this.burst = Math.max(1, options.burst ?? (this.limit > 0 ? this.limit : 1));
    this.refillRatePerMs = this.limit / 60_000;
    this.pruneIntervalMs = options.pruneIntervalMs ?? DEFAULT_PRUNE_INTERVAL_MS;
    this.maxBuckets = Math.max(1, options.maxBuckets ?? DEFAULT_MAX_BUCKETS);
    this.now = options.now ?? (() => Date.now());
    this.lastPruneAt = this.now();
  }

  allow(key: string): RateLimitResult {
    if (this.limit <= 0) {
      return { allowed: false, limit: 0, remaining: 0, retryAfterSeconds: 60 };
    }

    const now = this.now();
    if (now - this.lastPruneAt >= this.pruneIntervalMs || this.buckets.size >= this.maxBuckets) {
      this.prune(now);
    }

    let bucket = this.buckets.get(key);
    if (!bucket) {
      if (this.buckets.size >= this.maxBuckets) {
        const oldestKey = this.buckets.keys().next().value;
        if (oldestKey !== undefined) this.buckets.delete(oldestKey);
      }
      bucket = { tokens: this.burst, lastRefillAt: now };
    } else {
      const elapsed = Math.max(0, now - bucket.lastRefillAt);
      bucket.tokens = Math.min(this.burst, bucket.tokens + elapsed * this.refillRatePerMs);
      bucket.lastRefillAt = now;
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
    return {
      allowed: false,
      limit: this.limit,
      remaining: 0,
      retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)),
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
