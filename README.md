# link

Zero-browser, zero-runtime-dependency TypeScript LinkedIn RESTful API gateway and session pool.

`link` unifies the **Wayfarer v2 REST API**, **Workey browserless LinkedIn execution**, and a **DB-backed session pool** into a single Web-standard (`Request` / `Response`) package:

- **100% TypeScript** with **zero runtime dependencies** (`dependencies: {}`)
- **Zero browser** — pure HTTP (`fetch`) execution against LinkedIn guest HTML and Voyager REST/GraphQL endpoints
- **Deployment-agnostic** — runs on Cloudflare Workers, Supabase Edge Functions (Deno), Node.js 22+, Bun, or any runtime supporting Web Fetch and Web Crypto
- **Database-agnostic** — pluggable read-only `SessionStore` behind a single `listActive()` method
- **Horizontally scalable** — stateless AES-256-GCM user session tokens, HMAC-SHA256 media signing, and DB-backed pool sync allow running multiple replicas safely

## Architecture

Every layer communicates strictly through pure interfaces so site-contact logic, storage, and runtimes stay isolated and interchangeable:

```text
migrations/
  0001_d1_sessions.sql          # Cloudflare D1 / SQLite schema
  0001_postgres_sessions.sql    # PostgreSQL / Supabase schema

src/
  site/                         # Isolated, interchangeable site-contact layer
    contracts.ts                # HttpTransport, SiteProvider, SiteOperation,
                                # SiteAuthenticator, MediaRelay
    fetch-transport.ts          # Standard fetch HttpTransport
    media-relay.ts              # FetchMediaRelay + host allowlist helper
    linkedin/                   # 57 browserless LinkedIn operations (8 modules:
                                # auth, company, feed, jobs-guest, jobs-voyager,
                                # profile, search, social) + LinkedInAuthenticator
  storage/                      # Anonymous SessionStore contract
    types.ts                    # SessionStore, PoolSession, D1DatabaseLike, SqlClient
    d1.ts                       # D1SessionStore (Cloudflare D1 / SQLite)
    supabase.ts                 # SupabaseSessionStore (PostgREST via fetch)
    postgres.ts                 # PostgresSessionStore (any SqlClient)
    jsonl.ts                    # JsonlSessionStore (static string or async loader)
    memory.ts                   # MemorySessionStore (tests & local dev)
  core/                         # Runtime-agnostic orchestration & primitives
    session-pool.ts             # SessionPool (least-busy lease, circuit breaker, DB sync)
    executor.ts                 # SiteExecutor (none / pool / user auth + retry failover)
    user-sessions.ts            # Stateless AES-256-GCM UserSessionManager + RevocationStore
    cache.ts                    # CacheStore (MemoryLruCache: LRU, singleflight, SWR, ETags)
    ratelimit.ts                # RateLimiter (TokenBucketRateLimiter)
    media-signer.ts             # HMAC-SHA256 MediaSigner
  api/                          # Web-standard RESTful v1 API
    app.ts                      # createLinkApp(config) -> { fetch, executor, pool, cache, sessions, mediaSigner }
    router.ts                   # Lightweight pattern router
    response.ts                 # JSON envelopes, RFC 9457 problem+json, cookies, ETags
    cors.ts                     # CORS & preflight handling
    openapi.ts                  # /v1/openapi.json spec generator
  adapters/                     # Optional thin runtime adapters (package exports:
                                # ./cloudflare, ./supabase, ./node)
  crypto.ts                     # Web Crypto helpers (AES-256-GCM, HMAC-SHA256, SHA-256)
  errors.ts                     # LinkError & ProblemDetails
```

## Multi-Instance & Horizontal Scaling

`link` is designed to scale out across stateless replicas without sticky sessions or shared memory:

| Setting / Hook | Env Var Convention | Purpose |
| --- | --- | --- |
| `sessionSecret` | `LINK_SESSION_SECRET` | Derives the AES-256-GCM key used to encrypt/verify stateless `lk_tok_*` bearer/cookie tokens across all replicas. If omitted, a random ephemeral key is generated per instance. |
| `mediaSecret` | `LINK_MEDIA_SECRET` | Derives the HMAC-SHA256 key used to sign/verify `/v1/media` URLs across all replicas. If omitted, a random ephemeral key is generated per instance. |
| `sessionStore` + `poolSyncIntervalMs` | — | `SessionPool` lazily syncs active sessions from your DB (default `60_000` ms) while preserving circuit-breaker state for unchanged sessions. |
| `cache` | — | Defaults to per-instance `MemoryLruCache` (capacity `2048`). Implement `CacheStore` to share cache across replicas (e.g. Redis, KV). |
| `rateLimiter` | — | Defaults to per-instance `TokenBucketRateLimiter` (`120` req/min). Implement `RateLimiter` for distributed rate limiting. |
| `revocationStore` | — | Defaults to per-instance `MemoryRevocationStore`. Implement `RevocationStore` to propagate `DELETE /v1/auth/session` logouts across replicas. |

> Always configure stable, shared `sessionSecret` and `mediaSecret` values in multi-instance or serverless deployments.

## Manual Database Provisioning

`link` exposes **no session-provisioning or admin write routes**. The `SessionStore` contract is intentionally read-only:

```ts
export interface SessionStore {
  listActive(): Promise<PoolSession[]>;
}
```

Apply the SQL migration for your database and insert sessions manually using your own operational tooling:

- **Cloudflare D1 / SQLite:** [`migrations/0001_d1_sessions.sql`](migrations/0001_d1_sessions.sql)

  ```sql
  INSERT INTO session_versions (session_id, payload)
  VALUES (
    'acct-1',
    '{"id":"acct-1","li_at":"<li_at>","jsessionid":"<jsessionid>"}'
  );
  ```

- **PostgreSQL / Supabase:** [`migrations/0001_postgres_sessions.sql`](migrations/0001_postgres_sessions.sql)

  ```sql
  INSERT INTO session_versions (session_id, payload)
  VALUES (
    'acct-1',
    '{"id":"acct-1","li_at":"<li_at>","jsessionid":"<jsessionid>"}'::jsonb
  );
  ```

On Supabase, keep Row Level Security enabled (or restrict `SELECT` to a dedicated reader role) so session cookies are never publicly readable.

Optional `PoolSession` fields supported in `payload`: `bcookie`, `bscookie`, `proxy` (`http://`, `https://`, `socks5://`, `socks5h://`), and `user_agent`.

## Usage Examples

### Generic Web Fetch

```ts
import { createLinkApp } from "./src/api/index.js";
import { MemorySessionStore } from "./src/storage/index.js";

const app = createLinkApp({
  sessionStore: new MemorySessionStore([
    { id: "acct-1", li_at: process.env.LI_AT!, jsessionid: process.env.JSESSIONID! },
  ]),
  sessionSecret: process.env.LINK_SESSION_SECRET,
  mediaSecret: process.env.LINK_MEDIA_SECRET,
  corsOrigins: ["https://app.example.com"],
});

const response = await app.fetch(new Request("https://api.example.com/v1/jobs?keywords=typescript"));
```

### Cloudflare Workers + D1

```ts
import { createLinkApp } from "./src/api/index.js";
import { D1SessionStore, type D1DatabaseLike } from "./src/storage/index.js";

interface Env {
  DB: D1DatabaseLike;
  LINK_SESSION_SECRET: string;
  LINK_MEDIA_SECRET: string;
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    const app = createLinkApp({
      sessionStore: new D1SessionStore(env.DB),
      sessionSecret: env.LINK_SESSION_SECRET,
      mediaSecret: env.LINK_MEDIA_SECRET,
    });
    return app.fetch(request);
  },
};
```

### Supabase Edge Functions (Deno)

```ts
import { createLinkApp } from "./src/api/index.js";
import { SupabaseSessionStore } from "./src/storage/index.js";

const app = createLinkApp({
  sessionStore: new SupabaseSessionStore({
    url: Deno.env.get("SUPABASE_URL")!,
    key: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  }),
  sessionSecret: Deno.env.get("LINK_SESSION_SECRET"),
  mediaSecret: Deno.env.get("LINK_MEDIA_SECRET"),
});

Deno.serve((req) => app.fetch(req));
```

### Node.js 22+

With PostgreSQL (`pg`, `postgres.js`, Neon, PGlite, Hyperdrive, or any `SqlClient`):

```ts
import { createServer } from "node:http";
import { createLinkApp } from "./src/api/index.js";
import { PostgresSessionStore, type SqlClient } from "./src/storage/index.js";

const app = createLinkApp({
  sessionStore: new PostgresSessionStore(sqlClient satisfies SqlClient),
  sessionSecret: process.env.LINK_SESSION_SECRET,
  mediaSecret: process.env.LINK_MEDIA_SECRET,
});

// Or swap PostgresSessionStore for JsonlSessionStore(() => readFile("sessions.jsonl", "utf8"))
createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  const webReq = new Request(url, {
    method: req.method,
    headers: req.headers as HeadersInit,
    body: req.method === "GET" || req.method === "HEAD" ? undefined : (req as unknown as BodyInit),
    duplex: "half",
  } as RequestInit);
  const webRes = await app.fetch(webReq);
  res.writeHead(webRes.status, Object.fromEntries(webRes.headers));
  res.end(Buffer.from(await webRes.arrayBuffer()));
}).listen(Number(process.env.PORT ?? 8080));
```

> `package.json` defines subpath exports for `.` (`./src/index.ts`), `./cloudflare` (`./src/adapters/cloudflare.ts`), `./supabase` (`./src/adapters/supabase.ts`), and `./node` (`./src/adapters/node.ts`), plus `npm start` (`node --experimental-strip-types src/adapters/node.ts`).

## Scripts

```bash
npm run typecheck   # tsc --noEmit
npm run build       # tsc -p tsconfig.build.json
npm start           # node --experimental-strip-types src/adapters/node.ts
```

## REST API Reference

Successful responses return `{ "data": ..., "meta": { "fetched_at", "cache?", "duration_ms?" } }` (except `/healthz`, `/v1/openapi.json`, and binary `/v1/media`). Errors use `application/problem+json`.

Authenticated endpoints accept either `Authorization: Bearer lk_tok_...` or the `link_session` HttpOnly cookie (legacy `wayfarer_session` cookie is also read as fallback). Caller-authenticated requests bypass the shared cache to prevent cross-user leakage.

Auth modes:
- **Public** — no session required
- **Pool** — uses caller session if provided, otherwise leases from the DB-backed `SessionPool` (cached with `ETag` + SWR when unauthenticated)
- **User** — requires caller session (`401` otherwise)

### System

| Method | Path | Auth | Notes |
| --- | --- | --- | --- |
| `GET` | `/healthz` | Public | Liveness check (excluded from rate limiting) |
| `GET` | `/v1/status` | Public | Pool health, cache stats, registered operation count |
| `GET` | `/v1/openapi.json` | Public | Generated OpenAPI spec |
| `GET` | `/v1/media` | Signed | Proxies media for valid `?url=&exp=&sig=` HMAC signature |

### Auth & Account

| Method | Path | Auth | Notes |
| --- | --- | --- | --- |
| `POST` | `/v1/auth/login` | Public | Login with `{ username, password, proxy?, user_agent?, ttl_seconds? }` |
| `POST` | `/v1/auth/sessions` | Public | Issue token from `{ li_at, jsessionid, bcookie?, bscookie?, ... }` or `{ username, password, ... }` |
| `GET` | `/v1/auth/session` | User | Inspect current session token metadata & account |
| `DELETE` | `/v1/auth/session` | User | Revoke current token & clear `link_session` cookie |
| `GET` | `/v1/me` | User | Current authenticated member (`auth.me`) |
| `GET` | `/v1/me/settings` | User | Account settings (`account.settings`) |
| `GET` | `/v1/me/alerts` | User | Global account alerts (`account.alerts`) |

### Profiles

| Method | Path | Auth | Notes |
| --- | --- | --- | --- |
| `GET` | `/v1/profiles/{slug}` | Pool | Profile by vanity slug or `urn:li:fsd_profile:` URN; supports `?include=contact,network,skills,posts` |
| `GET` | `/v1/profiles/{slug}/sections/{section}` | Pool | Profile section details |
| `GET` | `/v1/profiles/{slug}/contact` | Pool | Contact info |
| `GET` | `/v1/profiles/{slug}/network` | Pool | Network info |
| `GET` | `/v1/profiles/{slug}/skills` | Pool | Skills |
| `GET` | `/v1/profiles/{slug}/posts` | Pool | Recent posts |
| `POST` | `/v1/profiles/{urn}/follow` | User | Follow member |
| `DELETE` | `/v1/profiles/{urn}/follow` | User | Unfollow member |

### Companies & Schools

| Method | Path | Auth | Notes |
| --- | --- | --- | --- |
| `GET` | `/v1/companies/{slug}` | Pool | Company profile |
| `GET` | `/v1/companies/{id}/jobs` | Pool | Company jobs |
| `GET` | `/v1/companies/{id}/people` | Pool | Company employees |
| `GET` | `/v1/companies/{slug}/posts` | Pool | Company posts |
| `POST` | `/v1/companies/{id}/follow` | User | Follow company |
| `DELETE` | `/v1/companies/{id}/follow` | User | Unfollow company |
| `GET` | `/v1/schools/{slug}` | Pool | School profile |

### Jobs

| Method | Path | Auth | Notes |
| --- | --- | --- | --- |
| `GET` | `/v1/jobs` | Public | Guest HTML job search (`jobs.search`) |
| `GET` | `/v1/jobs/recommended` | User | Recommended jobs |
| `GET` | `/v1/jobs/saved` | User | Saved jobs tracker (`stage=saved`) |
| `GET` | `/v1/jobs/applied` | User | Applied jobs tracker (`stage=applied`) |
| `GET` | `/v1/jobs/tracker` | User | Job tracker |
| `GET` | `/v1/jobs/preferences` | User | Job preferences |
| `GET` | `/v1/jobs/locations` | Pool | Job location typeahead |
| `GET` | `/v1/jobs/companies` | Pool | Job company typeahead |
| `GET` | `/v1/jobs/{id}` | Pool / Public | Tries Voyager `jobs.detail`; falls back to guest `jobs.get` if pool is empty |
| `POST` | `/v1/jobs/{id}/saved` | User | Save job |
| `DELETE` | `/v1/jobs/{id}/saved` | User | Unsave job |

### Feed & Posts

| Method | Path | Auth | Notes |
| --- | --- | --- | --- |
| `GET` | `/v1/feed` | User | Authenticated home feed |
| `POST` | `/v1/posts` | User | Create post (`201`) |
| `GET` | `/v1/posts/{id}` | Pool | Fetch post |
| `DELETE` | `/v1/posts/{id}` | User | Delete post |
| `GET` | `/v1/posts/{id}/comments` | Pool | List comments |
| `POST` | `/v1/posts/{id}/comments` | User | Add comment (`201`) |
| `GET` | `/v1/posts/{id}/reactions` | Pool | List reactions |
| `POST` | `/v1/posts/{id}/reactions` | User | Add reaction |
| `DELETE` | `/v1/posts/{id}/reactions` | User | Remove reaction |

### Search

| Method | Path | Auth | Notes |
| --- | --- | --- | --- |
| `GET` | `/v1/search/{vertical}` | Pool | `vertical`: `people`, `companies`, `posts`, `schools`, `groups`, `events`, `all` |

### Notifications, Network & Messaging

| Method | Path | Auth | Notes |
| --- | --- | --- | --- |
| `GET` | `/v1/notifications` | User | List notifications |
| `GET` | `/v1/notifications/badge` | User | Unread notification badge count |
| `POST` | `/v1/notifications/{urn}/read` | User | Mark notification read |
| `GET` | `/v1/network/connections` | User | List connections |
| `DELETE` | `/v1/network/connections/{urn}` | User | Remove connection |
| `GET` | `/v1/network/invitations` | User | List invitations |
| `POST` | `/v1/network/invitations` | User | Send invitation (`201`) |
| `POST` | `/v1/network/invitations/{id}/respond` | User | Accept/ignore invitation |
| `GET` | `/v1/messaging/conversations` | User | List conversations (auto-injects `mailbox_urn`) |
| `POST` | `/v1/messaging/conversations` | User | Start a new conversation (`201`, `{ recipients, text }`) |
| `GET` | `/v1/messaging/conversations/{urn}/messages` | User | List messages in conversation |
| `POST` | `/v1/messaging/conversations/{urn}/messages` | User | Send message (`201`, auto-injects `mailbox_urn`) |
| `GET` | `/v1/messaging/conversations/{urn}/seen-receipts` | User | Message seen receipts in conversation |
| `GET` | `/v1/messaging/counts` | User | Unread mailbox counts (auto-injects `mailbox_urn`) |
| `GET` | `/v1/messaging/settings` | User | Messaging settings |
| `GET` | `/v1/messaging/away` | User | Away / out-of-office status |
| `POST` | `/v1/messaging/presence` | User | Check online presence statuses (`{ profile_urns }`) |
| `POST` | `/v1/messaging/seen` | User | Mark all messages seen |
