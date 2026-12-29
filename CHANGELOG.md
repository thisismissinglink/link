# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.1.0] - 2026-12-29

### Added

- **HKDF-SHA256 domain-separated key derivation** in `src/crypto.ts` (`deriveAesGcmKey`, `deriveHmacKey`) so session encryption (`link:user-session:v1`) and media signing (`link:media-signer:v1`) never share raw key bytes even when configured with the same secret; exposed `ephemeralSecret` on `UserSessionManager` and `MediaSigner`.
- **Byte-bounded LRU cache & lifecycle controls** in `MemoryLruCache`: `maxBytes` budget (default 32 MiB), `delete()`/`clear()` on `CacheStore`, `waitUntil` hook for edge runtimes, and per-key stale-while-revalidate failure cooldown backoff.
- **SessionPool & SiteExecutor decoupling**: exported `SessionPoolLike` interface, `"cancel"` lease outcome, configurable `loginUrl` on `SiteExecutor`, and optional `close()` lifecycle hook on `SessionStore` and `SqlClient`.
- **Shared DB session row validator** (`parseSessionRows`) across D1, PostgreSQL, and Supabase stores, plus `timeoutMs` (`AbortSignal.timeout`) and `maxRows` (`Range` header) on `SupabaseSessionStore`.
- **Node.js server hardening options**: `requestTimeoutMs`, `headersTimeoutMs`, `keepAliveTimeoutMs`, and `shutdownTimeoutMs` with `closeIdleConnections()` + deadline `closeAllConnections()` + double-signal force exit.
- **Edge adapter ergonomics**: `EnvGetter` / `SupabaseEnvGetter` support to avoid copying full `Deno.env.toObject()` per request, and `parseTrustProxy` helper.

### Changed

- **Performance**: eliminated `O(n)` rate-limiter pruning on the hot path under cardinality floods; optimized `bytesToBase64` with 8 KiB chunking; removed redundant `Uint8Array` copies via zero-copy `toBufferSource`; eliminated `Array.from`/`Set` allocations in `SessionPool.acquire()`; skipped SHA-256 ETag hashing on cache bypass; fingerprinted large env values in `envSignature()`.
- **Failover resilience**: `SiteExecutor` now retries alternate pool sessions on soft `rate_limited`/`auth_required` parse errors and retryable transport failures, clones `headers`/`query` per attempt, and avoids penalizing healthy sessions on caller cancellation; `SessionPool` survives transient DB sync failures when healthy slots remain.
- **Database migrations**: added `ALTER TABLE session_versions ENABLE ROW LEVEL SECURITY` to Postgres migration, `CHECK (payload IS NULL OR json_valid(payload))` to D1 migration, and `(valid, version_id ASC)` composite indexes to both.

### Fixed

- **Security**: removed arbitrary prefix-parsing regex in `toLinkError` that could leak internal driver/FS error messages to clients; preserved `{ cause }` on fallback `internal_error`.
- **Crypto & Sessions**: fixed `decryptSecret` rejecting valid encrypted empty strings (`< 16` tag check), strict hex validation in `hexToBytes`, bounded `MemoryRevocationStore` with LRU eviction and throttled pruning, finite/clamped TTL validation in `UserSessionManager` and `MediaSigner`, and compact account serialization to stay below 4 KiB cookie limits.
- **Storage & JSONL**: rejected empty quoted `jsessionid` (`'""'`) and non-string optional fields during parsing; preserved exact 1-based JSONL line numbers in validation errors; cancelled unread Supabase error response bodies.
- **Node.js & Edge adapters**: fixed unbracketed IPv6 and empty bracketed host parsing in `parseListenAddress`, octet/IPv6 validation in `isLoopbackHost`, untrusted `Host` header and absolute-form/protocol-relative `req.url` spoofing, unread request/HEAD response stream leaks, missing `req`/`res` error listeners, ephemeral `:0` port `baseUrl` resolution, symlink-safe `isMainModule`, and RFC 9457 error boundaries for invalid edge env configs.

## [1.0.0] - 2026-12-22

### Added

- **Zero-dependency TypeScript core** built exclusively on Web Standard APIs (`fetch`, `Request`, `Response`, `Headers`, `URL`, `crypto.subtle`).
- **RESTful v1 API** (`src/api/`) exposing 65 routes across system, auth, account, profiles, companies, schools, jobs, feed, posts, search, notifications, network, and messaging:
  - Uniform `{ data, meta }` response envelope and RFC 9457 `application/problem+json` error responses.
  - Strict separation between public read-only endpoints and authenticated personal/write endpoints (`401 auth_required` on all personal and mutation routes when unauthenticated).
  - Embedded OpenAPI 3.1.0 specification at `GET /v1/openapi.json`.
  - HMAC-SHA256 signed, SSRF-safe media relay at `GET /v1/media`.
  - Parallel profile composition (`GET /v1/profiles/{slug}?include=contact,network,skills,posts`) and profile lookup by vanity slug or `urn:li:fsd_profile:` URN.
- **Isolated, interchangeable site layer** (`src/site/`) behind pure contracts (`HttpTransport`, `SiteProvider`, `SiteOperation`, `SiteAuthenticator`, `MediaRelay`):
  - Browserless LinkedIn authentication (`POST /v1/auth/login`) and cookie validation (`POST /v1/auth/sessions`).
  - 63 modularized LinkedIn operations across `auth`, `jobs-guest`, `jobs-voyager`, `profile`, `company`, `feed`, `search`, and `social`.
- **Database-agnostic session storage** (`src/storage/`) behind the minimal `SessionStore` contract (`listActive(): Promise<PoolSession[]>`) with providers for D1, Supabase PostgREST, PostgreSQL (`SqlClient`), JSONL, and in-memory, plus manual SQL schema migrations in `migrations/`.
- **Horizontally scalable core infrastructure** (`src/core/`):
  - Stateless AES-256-GCM encrypted user session tokens (`lk_tok_...`) verifiable across replicas sharing `LINK_SESSION_SECRET`, with pluggable `RevocationStore`.
  - DB-synced `SessionPool` with least-busy selection, failover across up to 3 accounts, and circuit breaker (exponential backoff on `429`/`999`, quarantine on `401`/`403`).
  - Pluggable `CacheStore` (`MemoryLruCache` with singleflight coalescing, stale-while-revalidate, and strong `ETag`/`304`), `RateLimiter` (`TokenBucketRateLimiter`), and `MediaSigner`.
- **Optional runtime adapters** (`src/adapters/`) for Edge Fetch runtimes and Node.js 22+.
- **CI/CD workflows** (`.github/workflows/ci.yml`, `.github/workflows/deploy.yml`) for continuous verification and automated deployment.

[1.1.0]: https://github.com/thisismissinglink/link/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/thisismissinglink/link/releases/tag/v1.0.0
