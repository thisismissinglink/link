<div align="center">
  <img src="./assets/icon.svg" width="96" height="96" alt="link icon" />
  <h1>link</h1>
  <p>Zero-browser, zero-dependency, deployment-agnostic TypeScript LinkedIn RESTful v1 API gateway and session pool.</p>

  <p>
    <a href="https://github.com/thisismissinglink/link/actions/workflows/ci.yml"><img src="https://github.com/thisismissinglink/link/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <a href="https://github.com/thisismissinglink/link/releases/tag/v1.0.0"><img src="https://img.shields.io/github/v/release/thisismissinglink/link?color=6366F1&label=release" alt="Release" /></a>
    <img src="https://img.shields.io/badge/TypeScript-100%25-3178C6?logo=typescript&logoColor=white" alt="TypeScript" />
    <img src="https://img.shields.io/badge/dependencies-0-10B981" alt="Zero Dependencies" />
    <img src="https://img.shields.io/badge/OpenAPI-3.1.0-38BDF8" alt="OpenAPI 3.1.0" />
  </p>
</div>

---

## Highlights

- **Zero runtime dependencies** — built exclusively on Web Standard APIs (`fetch`, `Request`, `Response`, `Headers`, `URL`, `crypto.subtle`).
- **Zero browser** — talks directly to LinkedIn over HTTP, including browserless credential login (`POST /v1/auth/login`) and cookie validation (`POST /v1/auth/sessions`).
- **Isolated site layer** — all site contact lives behind pure, interchangeable contracts (`HttpTransport`, `SiteProvider`, `SiteAuthenticator`, `MediaRelay`).
- **Database-agnostic** — reads pre-authenticated pool sessions through a single minimal contract (`SessionStore.listActive()`) with built-in providers for SQLite/D1, Supabase PostgREST, PostgreSQL, JSONL, and in-memory.
- **Horizontally scalable** — stateless AES-256-GCM encrypted user tokens (`lk_tok_...`), shared-secret HMAC media signing, and periodic DB-backed session pool syncing across replicas.
- **Strict access control** — unauthenticated callers can only access public read-only endpoints; all personal and write endpoints return `401 auth_required`.

---

## Architecture

```text
src/
├── api/           # Web-standard Request/Response RESTful v1 API, router, CORS, OpenAPI 3.1.0
├── core/          # SessionPool (circuit breaker), SiteExecutor, UserSessionManager, Cache, RateLimiter, MediaSigner
├── site/          # Pure site contracts + FetchHttpTransport + FetchMediaRelay
│   └── linkedin/  # Browserless authenticator + 63 modularized operations across 8 domains
├── storage/       # Minimal SessionStore contract + D1, Supabase, Postgres, JSONL, Memory providers
└── adapters/      # Optional thin runtime adapters (Edge Fetch, Node.js 22+)
```

### Pluggable Database Contract

`link` never exposes provisioning routes. Provision your database manually using the SQL schemas in [`migrations/`](./migrations/), and pass any `SessionStore` implementation:

```ts
export interface SessionStore {
  listActive(): Promise<PoolSession[]>;
}
```

### Multi-Instance Deployment

Set the same `sessionSecret` (`LINK_SESSION_SECRET`) and `mediaSecret` (`LINK_MEDIA_SECRET`) across all replicas so encrypted user tokens and signed `/v1/media` URLs validate identically on every instance.

---

## Quick Start

### Generic Web Fetch Handler

```ts
import { createLinkApp, MemorySessionStore } from "link";

const app = createLinkApp({
  sessionStore: new MemorySessionStore([
    { id: "acct-01", li_at: "AQED...", jsessionid: "ajax:1234567890" },
  ]),
  sessionSecret: process.env.LINK_SESSION_SECRET,
  mediaSecret: process.env.LINK_MEDIA_SECRET,
});

const response = await app.fetch(request);
```

### Node.js 22+

```bash
npm install
npm run typecheck
npm run build

LINK_LISTEN=127.0.0.1:8765 \
LINK_SESSION_SECRET="$(openssl rand -hex 32)" \
LINK_MEDIA_SECRET="$(openssl rand -hex 32)" \
LINK_SESSIONS_FILE=./sessions.jsonl \
npm start
```

### Edge Runtimes

Use [`createLinkApp`](./src/api/app.ts) directly with any runtime that speaks Web Standard `Request` / `Response`, or import the optional adapters in [`src/adapters/`](./src/adapters/).

---

## RESTful v1 API

All JSON responses use a uniform envelope (`{ "data": ..., "meta": { "fetched_at", "cache"?, "duration_ms"? } }`), and all errors follow [RFC 9457](https://www.rfc-editor.org/rfc/rfc9457) (`application/problem+json`). The machine-readable OpenAPI 3.1.0 schema is served at `GET /v1/openapi.json`.

Authenticated endpoints accept `Authorization: Bearer <token>` or the `HttpOnly` `link_session` cookie issued by `POST /v1/auth/login` or `POST /v1/auth/sessions`.

### System

| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| `GET` | `/healthz` | Public | Liveness check (rate-limit exempt) |
| `GET` | `/v1/status` | Public | Pool health, cache stats, and operation count |
| `GET` | `/v1/openapi.json` | Public | Embedded OpenAPI 3.1.0 specification |
| `GET` | `/v1/media` | Signed | HMAC-verified, SSRF-safe media relay |

### Auth & Account

| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| `POST` | `/v1/auth/login` | Public | Browserless username/password login (`201`) |
| `POST` | `/v1/auth/sessions` | Public | Create session from cookies or credentials (`201`) |
| `GET` | `/v1/auth/session` | User | Inspect active session metadata |
| `DELETE` | `/v1/auth/session` | User | Revoke session and clear cookie |
| `GET` | `/v1/me` | User | Authenticated member profile |
| `GET` | `/v1/me/settings` | User | Account settings |
| `GET` | `/v1/me/alerts` | User | Global account alerts |

### Profiles

| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| `GET` | `/v1/profiles/{slug}` | Pool | Profile by slug or `urn:li:fsd_profile:` URN (`?include=contact,network,skills,posts`) |
| `GET` | `/v1/profiles/{slug}/sections/{section}` | Pool | Profile section details |
| `GET` | `/v1/profiles/{slug}/contact` | Pool | Contact information |
| `GET` | `/v1/profiles/{slug}/network` | Pool | Network summary |
| `GET` | `/v1/profiles/{slug}/skills` | Pool | Skills list |
| `GET` | `/v1/profiles/{slug}/posts` | Pool | Recent posts |
| `POST` | `/v1/profiles/{urn}/follow` | User | Follow member |
| `DELETE` | `/v1/profiles/{urn}/follow` | User | Unfollow member |

### Companies & Schools

| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| `GET` | `/v1/companies/{slug}` | Pool | Company profile |
| `GET` | `/v1/companies/{id}/jobs` | Pool | Company job listings |
| `GET` | `/v1/companies/{id}/people` | Pool | Company employees |
| `GET` | `/v1/companies/{slug}/posts` | Pool | Company posts |
| `POST` | `/v1/companies/{id}/follow` | User | Follow company |
| `DELETE` | `/v1/companies/{id}/follow` | User | Unfollow company |
| `GET` | `/v1/schools/{slug}` | Pool | School profile |

### Jobs

| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| `GET` | `/v1/jobs` | Public | Guest job search |
| `GET` | `/v1/jobs/recommended` | User | Recommended jobs |
| `GET` | `/v1/jobs/saved` | User | Saved jobs |
| `GET` | `/v1/jobs/applied` | User | Applied jobs |
| `GET` | `/v1/jobs/tracker` | User | Tracked jobs (`?stage=saved\|applied\|interview\|archived`) |
| `GET` | `/v1/jobs/preferences` | User | Job seeker preferences |
| `GET` | `/v1/jobs/locations` | Pool | Location autocomplete |
| `GET` | `/v1/jobs/companies` | Pool | Company autocomplete |
| `GET` | `/v1/jobs/{id}` | Pool / Public | Job detail (automatic guest fallback if pool is empty) |
| `POST` | `/v1/jobs/{id}/saved` | User | Save job |
| `DELETE` | `/v1/jobs/{id}/saved` | User | Unsave job |

### Feed, Posts & Search

| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| `GET` | `/v1/feed` | User | Authenticated home feed |
| `POST` | `/v1/posts` | User | Create post (`201`) |
| `GET` | `/v1/posts/{id}` | Pool | Post detail |
| `DELETE` | `/v1/posts/{id}` | User | Delete post |
| `GET` | `/v1/posts/{id}/comments` | Pool | List comments |
| `POST` | `/v1/posts/{id}/comments` | User | Add comment (`201`) |
| `GET` | `/v1/posts/{id}/reactions` | Pool | List reactions |
| `POST` | `/v1/posts/{id}/reactions` | User | Add reaction |
| `DELETE` | `/v1/posts/{id}/reactions` | User | Remove reaction |
| `GET` | `/v1/search/{vertical}` | Pool | Search (`people`, `companies`, `posts`, `schools`, `groups`, `events`, `all`) |

### Notifications, Network & Messaging

| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| `GET` | `/v1/notifications` | User | List notifications |
| `GET` | `/v1/notifications/badge` | User | Unread notification count |
| `POST` | `/v1/notifications/{urn}/read` | User | Mark notification read |
| `GET` | `/v1/network/connections` | User | List connections |
| `DELETE` | `/v1/network/connections/{urn}` | User | Remove connection |
| `GET` | `/v1/network/invitations` | User | List invitations (`?direction=received\|sent`) |
| `POST` | `/v1/network/invitations` | User | Send invitation (`201`) |
| `POST` | `/v1/network/invitations/{id}/respond` | User | Accept or ignore invitation |
| `GET` | `/v1/messaging/conversations` | User | List conversations |
| `POST` | `/v1/messaging/conversations` | User | Start a new conversation (`201`) |
| `GET` | `/v1/messaging/conversations/{urn}/messages` | User | List messages in conversation |
| `POST` | `/v1/messaging/conversations/{urn}/messages` | User | Send message (`201`) |
| `GET` | `/v1/messaging/conversations/{urn}/seen-receipts` | User | List seen receipts in conversation |
| `GET` | `/v1/messaging/counts` | User | Unread mailbox counts |
| `GET` | `/v1/messaging/settings` | User | Messaging settings |
| `GET` | `/v1/messaging/away` | User | Away / out-of-office status |
| `POST` | `/v1/messaging/presence` | User | Check member online presence |
| `POST` | `/v1/messaging/seen` | User | Mark all messages seen |
