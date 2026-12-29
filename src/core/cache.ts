import { sha256Hex } from "../crypto.js";

export type CacheStatus = "hit" | "miss" | "stale" | "bypass";

export interface CacheEntry {
  data: string;
  etag: string;
  fetchedAt: number;
  expiresAt: number;
  staleUntil: number;
}

export interface CacheStats {
  size: number;
  capacity: number;
  bytes: number;
  hits: number;
  misses: number;
  stale_hits: number;
}

export interface CacheFetchOptions {
  bypass?: boolean;
  waitUntil?: (promise: Promise<unknown>) => void;
}

export interface CacheStore {
  getOrFetch(
    key: string,
    ttlMs: number,
    staleGraceMs: number,
    fetcher: () => Promise<string>,
    options?: CacheFetchOptions,
  ): Promise<{ entry: CacheEntry; status: CacheStatus }>;
  delete?(key: string): boolean | void;
  clear?(): void;
  stats(): CacheStats;
}

export interface MemoryLruCacheOptions {
  capacity?: number;
  maxBytes?: number;
  staleRefreshCooldownMs?: number;
  waitUntil?: (promise: Promise<unknown>) => void;
  now?: () => number;
}

interface StoredCacheEntry {
  entry: CacheEntry;
  bytes: number;
}

const DEFAULT_CAPACITY = 1024;
const DEFAULT_MAX_BYTES = 32 * 1024 * 1024;
const DEFAULT_STALE_REFRESH_COOLDOWN_MS = 15_000;

function resolveNonNegativeInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(0, Math.floor(value));
}

function estimateEntryBytes(data: string): number {
  // JS strings use 2 bytes per UTF-16 code unit; O(1) without allocating a TextEncoder buffer.
  return data.length * 2;
}

/**
 * Bounded in-memory LRU cache with singleflight request coalescing,
 * stale-while-revalidate background refresh, and strong SHA-256 ETags.
 */
export class MemoryLruCache implements CacheStore {
  private readonly capacity: number;
  private readonly maxBytes: number;
  private readonly staleRefreshCooldownMs: number;
  private readonly waitUntil?: (promise: Promise<unknown>) => void;
  private readonly now: () => number;
  private readonly entries = new Map<string, StoredCacheEntry>();
  private readonly inflight = new Map<string, Promise<CacheEntry>>();
  private readonly invalidatedPromises = new Set<Promise<CacheEntry>>();
  private readonly staleRefreshFailures = new Map<string, number>();

  private totalBytes = 0;
  private epoch = 0;
  private hits = 0;
  private misses = 0;
  private staleHits = 0;

  constructor(options: MemoryLruCacheOptions = {}) {
    this.capacity = resolveNonNegativeInt(options.capacity, DEFAULT_CAPACITY);
    this.maxBytes = resolveNonNegativeInt(options.maxBytes, DEFAULT_MAX_BYTES);
    this.staleRefreshCooldownMs = resolveNonNegativeInt(
      options.staleRefreshCooldownMs,
      DEFAULT_STALE_REFRESH_COOLDOWN_MS,
    );
    this.waitUntil = options.waitUntil;
    this.now = options.now ?? (() => Date.now());
  }

  async getOrFetch(
    key: string,
    ttlMs: number,
    staleGraceMs: number,
    fetcher: () => Promise<string>,
    options?: CacheFetchOptions,
  ): Promise<{ entry: CacheEntry; status: CacheStatus }> {
    if (
      options?.bypass ||
      this.capacity <= 0 ||
      this.maxBytes <= 0 ||
      Number.isNaN(ttlMs) ||
      ttlMs <= 0
    ) {
      const data = await fetcher();
      return {
        entry: {
          data,
          etag: "",
          fetchedAt: this.now(),
          expiresAt: 0,
          staleUntil: 0,
        },
        status: "bypass",
      };
    }

    const now = this.now();
    const existing = this.entries.get(key);

    if (existing) {
      if (now < existing.entry.expiresAt) {
        this.touch(key, existing);
        this.hits += 1;
        return { entry: existing.entry, status: "hit" };
      }

      if (now < existing.entry.staleUntil) {
        this.touch(key, existing);
        this.staleHits += 1;
        this.maybeRefreshStale(key, ttlMs, staleGraceMs, fetcher, now, options?.waitUntil);
        return { entry: existing.entry, status: "stale" };
      }

      this.removeEntry(key, existing);
    }

    this.misses += 1;
    const entry = await this.refresh(key, ttlMs, staleGraceMs, fetcher);
    return { entry, status: "miss" };
  }

  delete(key: string): boolean {
    this.staleRefreshFailures.delete(key);
    const inflight = this.inflight.get(key);
    if (inflight) {
      this.invalidatedPromises.add(inflight);
      this.inflight.delete(key);
    }
    const existing = this.entries.get(key);
    if (!existing) {
      return false;
    }
    this.removeEntry(key, existing);
    return true;
  }

  clear(): void {
    this.epoch += 1;
    this.entries.clear();
    this.inflight.clear();
    this.invalidatedPromises.clear();
    this.staleRefreshFailures.clear();
    this.totalBytes = 0;
  }

  stats(): CacheStats {
    this.purgeExpired(this.now());
    return {
      size: this.entries.size,
      capacity: this.capacity,
      bytes: this.totalBytes,
      hits: this.hits,
      misses: this.misses,
      stale_hits: this.staleHits,
    };
  }

  private touch(key: string, stored: StoredCacheEntry): void {
    this.entries.delete(key);
    this.entries.set(key, stored);
  }

  private removeEntry(key: string, stored: StoredCacheEntry): void {
    this.entries.delete(key);
    this.totalBytes = Math.max(0, this.totalBytes - stored.bytes);
    this.staleRefreshFailures.delete(key);
  }

  private purgeExpired(now: number): void {
    for (const [key, stored] of this.entries) {
      if (now >= stored.entry.staleUntil) {
        this.removeEntry(key, stored);
      }
    }
  }

  private maybeRefreshStale(
    key: string,
    ttlMs: number,
    staleGraceMs: number,
    fetcher: () => Promise<string>,
    now: number,
    callWaitUntil?: (promise: Promise<unknown>) => void,
  ): void {
    if (this.inflight.has(key)) {
      return;
    }

    const failedAt = this.staleRefreshFailures.get(key);
    if (
      failedAt !== undefined &&
      this.staleRefreshCooldownMs > 0 &&
      now - failedAt < this.staleRefreshCooldownMs
    ) {
      return;
    }
    if (failedAt !== undefined) {
      this.staleRefreshFailures.delete(key);
    }

    const epoch = this.epoch;
    const refreshPromise = this.refresh(key, ttlMs, staleGraceMs, fetcher).catch(() => {
      if (this.epoch === epoch && this.entries.has(key)) {
        this.staleRefreshFailures.set(key, this.now());
      }
    });

    const waitUntil = callWaitUntil ?? this.waitUntil;
    if (waitUntil) {
      try {
        waitUntil(refreshPromise);
      } catch {
        // Ignore waitUntil hook errors so stale hits still resolve.
      }
    }
  }

  private set(key: string, entry: CacheEntry): void {
    if (this.capacity <= 0 || this.maxBytes <= 0) {
      return;
    }

    const entryBytes = estimateEntryBytes(entry.data);
    if (entryBytes > this.maxBytes) {
      return;
    }

    const existing = this.entries.get(key);
    if (existing) {
      this.removeEntry(key, existing);
    }

    while (
      this.entries.size >= this.capacity ||
      this.totalBytes + entryBytes > this.maxBytes
    ) {
      const oldest = this.entries.entries().next();
      if (oldest.done) break;
      const [oldestKey, oldestStored] = oldest.value;
      this.removeEntry(oldestKey, oldestStored);
    }

    this.entries.set(key, { entry, bytes: entryBytes });
    this.totalBytes += entryBytes;
  }

  private async buildEntry(data: string, ttlMs: number, staleGraceMs: number): Promise<CacheEntry> {
    const fetchedAt = this.now();
    const etag = `"${await sha256Hex(data)}"`;
    const safeTtl = Number.isNaN(ttlMs) ? 0 : Math.max(0, ttlMs);
    const safeGrace = Number.isNaN(staleGraceMs) ? 0 : Math.max(0, staleGraceMs);
    const expiresAt = fetchedAt + safeTtl;
    const staleUntil = expiresAt + safeGrace;
    return { data, etag, fetchedAt, expiresAt, staleUntil };
  }

  private refresh(
    key: string,
    ttlMs: number,
    staleGraceMs: number,
    fetcher: () => Promise<string>,
  ): Promise<CacheEntry> {
    const existing = this.inflight.get(key);
    if (existing) {
      return existing;
    }

    const epoch = this.epoch;
    let promise!: Promise<CacheEntry>;

    promise = (async () => {
      const data = await fetcher();
      const entry = await this.buildEntry(data, ttlMs, staleGraceMs);
      if (this.epoch === epoch && !this.invalidatedPromises.has(promise)) {
        this.staleRefreshFailures.delete(key);
        this.set(key, entry);
      }
      return entry;
    })().finally(() => {
      if (this.inflight.get(key) === promise) {
        this.inflight.delete(key);
      }
      this.invalidatedPromises.delete(promise);
    });

    this.inflight.set(key, promise);
    return promise;
  }
}
