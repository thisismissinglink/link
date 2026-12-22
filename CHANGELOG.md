# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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

[1.0.0]: https://github.com/thisismissinglink/link/releases/tag/v1.0.0
