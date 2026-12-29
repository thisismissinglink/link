# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.2.0] - 2026-12-29

### Added

- **Segment Radix Trie Router** (`src/api/router.ts`): replaced linear dynamic route scanning with `O(K)` trie lookup, static-over-param priority, deferred path parameter percent-decoding, automatic `HEAD` fallback to `GET` with body stripping, and accurate `Allow` aggregation across static and dynamic routes.
- **Modular API architecture** (`src/api/`): decoupled the monolithic `app.ts` into `validation.ts`, `execution.ts` (`AppContext`), and 8 domain route modules under `src/api/routes/` (`system`, `auth`, `profiles`, `orgs`, `jobs`, `posts`, `search`, `social`).
- **Stricter auth rate limiting & proxy trust controls**: added `authRateLimitPerMinute`, `authRateLimitBurst`, `trustProxy` (wired from `LINK_TRUST_PROXY`), and `LinkApp.close()`.
- **Enhanced OpenAPI 3.1.0 spec** (`src/api/openapi.ts`): added `CookieAuth`, unique `operationId`s across all 65 routes, typed request body schemas in `components.schemas`, complete query parameters and enums, `If-None-Match` / `304 Not Modified` responses on cacheable routes, and binary/JSON response schemas for raw routes.

### Changed

- **Cache-key pollution prevention**: every cached route now passes an explicit query parameter allowlist to `buildCacheKey()`, and `/v1/profiles/{slug}` normalizes `include` ordering so equivalent requests share cache entries; omitted empty `ETag` headers on cache bypass.
- **CORS compliance** (`src/api/cors.ts`): always emits `Vary: Origin` when CORS is enabled, allows disabling CORS with `corsOrigins: []`, supports `https://localhost`, and advertises accurate `ALLOW_METHODS` (`GET, HEAD, POST, DELETE, OPTIONS`).
- **Media endpoint hardening** (`/v1/media`): clamps `Cache-Control` `max-age` to remaining signature `exp` TTL, adds `X-Content-Type-Options: nosniff`, `Content-Security-Policy: sandbox`, and `Content-Disposition: attachment` for `application/pdf` and `application/octet-stream`.
- **Resilient job & profile handlers**: `GET /v1/jobs/{id}` now falls back to guest `jobs.get` on pooled `auth_required` and `rate_limited` errors; `GET /v1/profiles/{slug}?include=...` resolves `public_identifier` when invoked with a `urn:li:fsd_profile:` URN and forwards pagination params.

### Fixed

- **Security & HTTP compliance**: enforced `Content-Type: application/json` (`415`) and fatal UTF-8 decoding (`400`) in `readJsonBody()`, prevented prototype pollution in `parseQueryParams()`, stopped merging arbitrary query params into POST bodies, forced `session.mailboxUrn` on mailbox routes, cleared both `link_session` and legacy `wayfarer_session` on logout, bounded `ttl_seconds` to prevent `Date` overflow `500`s, emitted `WWW-Authenticate: Bearer` on `401` and `method_not_allowed` on `405`, moved `new URL()` inside the error boundary, and routed `OPTIONS` through the router before returning `204`/`404`.
- **OpenAPI accuracy**: fixed optional vs. required request body flags on `/v1/posts/{id}/reactions`, `/v1/network/invitations/{id}/respond`, and `/v1/messaging/seen`, and corrected `Problem.retry_after` type to `number`.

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

[1.2.0]: https://github.com/thisismissinglink/link/compare/v1.1.0...v1.2.0
[1.1.0]: https://github.com/thisismissinglink/link/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/thisismissinglink/link/releases/tag/v1.0.0
