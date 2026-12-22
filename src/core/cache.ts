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
  hits: number;
  misses: number;
  stale_hits: number;
}

export interface CacheStore {
  getOrFetch(
    key: string,
    ttlMs: number,
    staleGraceMs: number,
    fetcher: () => Promise<string>,
  ): Promise<{ entry: CacheEntry; status: CacheStatus }>;
  stats(): CacheStats;
}

export interface MemoryLruCacheOptions {
  capacity?: number;
  now?: () => number;
}

const DEFAULT_CAPACITY = 1024;

/**
 * Bounded in-memory LRU cache with singleflight request coalescing,
 * stale-while-revalidate background refresh, and strong SHA-256 ETags.
 */
export class MemoryLruCache implements CacheStore {
  private readonly capacity: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, CacheEntry>();
  private readonly inflight = new Map<string, Promise<CacheEntry>>();

  private hits = 0;
  private misses = 0;
  private staleHits = 0;

  constructor(options: MemoryLruCacheOptions = {}) {
    this.capacity = Math.max(0, Math.floor(options.capacity ?? DEFAULT_CAPACITY));
    this.now = options.now ?? (() => Date.now());
  }

  async getOrFetch(
    key: string,
    ttlMs: number,
    staleGraceMs: number,
    fetcher: () => Promise<string>,
  ): Promise<{ entry: CacheEntry; status: CacheStatus }> {
    if (this.capacity === 0 || ttlMs <= 0) {
      const entry = await this.buildEntry(await fetcher(), 0, 0);
      return { entry, status: "bypass" };
    }

    const now = this.now();
    const existing = this.entries.get(key);

    if (existing) {
      if (now < existing.expiresAt) {
        this.touch(key, existing);
        this.hits += 1;
        return { entry: existing, status: "hit" };
      }

      if (now < existing.staleUntil) {
        this.touch(key, existing);
        this.staleHits += 1;
        if (!this.inflight.has(key)) {
          void this.refresh(key, ttlMs, staleGraceMs, fetcher).catch(() => {});
        }
        return { entry: existing, status: "stale" };
      }

      this.entries.delete(key);
    }

    this.misses += 1;
    const entry = await this.refresh(key, ttlMs, staleGraceMs, fetcher);
    return { entry, status: "miss" };
  }

  stats(): CacheStats {
    return {
      size: this.entries.size,
      capacity: this.capacity,
      hits: this.hits,
      misses: this.misses,
      stale_hits: this.staleHits,
    };
  }

  private touch(key: string, entry: CacheEntry): void {
    this.entries.delete(key);
    this.entries.set(key, entry);
  }

  private set(key: string, entry: CacheEntry): void {
    this.entries.delete(key);
    while (this.entries.size >= this.capacity) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }
    this.entries.set(key, entry);
  }

  private async buildEntry(data: string, ttlMs: number, staleGraceMs: number): Promise<CacheEntry> {
    const fetchedAt = this.now();
    const etag = `"${await sha256Hex(data)}"`;
    const expiresAt = fetchedAt + Math.max(0, ttlMs);
    const staleUntil = expiresAt + Math.max(0, staleGraceMs);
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

    const promise = (async () => {
      const data = await fetcher();
      const entry = await this.buildEntry(data, ttlMs, staleGraceMs);
      this.set(key, entry);
      return entry;
    })().finally(() => {
      if (this.inflight.get(key) === promise) {
        this.inflight.delete(key);
      }
    });

    this.inflight.set(key, promise);
    return promise;
  }
}
