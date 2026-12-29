import type { LinkAppConfig } from "../api/app.js";
import { LinkError } from "../errors.js";
import { D1SessionStore } from "../storage/d1.js";
import { JsonlSessionStore } from "../storage/jsonl.js";
import { MemorySessionStore } from "../storage/memory.js";
import { SupabaseSessionStore } from "../storage/supabase.js";
import type { D1DatabaseLike, SessionStore } from "../storage/types.js";

export interface LinkEnv {
  LINK_SESSION_SECRET?: string;
  LINK_MEDIA_SECRET?: string;
  LINK_CORS_ORIGINS?: string;
  LINK_CACHE_SIZE?: string;
  LINK_RATE_LIMIT?: string;
  LINK_POOL_SYNC_MS?: string;
  LINK_TRUST_PROXY?: string;
  LINK_SESSIONS_JSONL?: string;
  SUPABASE_URL?: string;
  SUPABASE_KEY?: string;
  SUPABASE_TABLE?: string;
  SUPABASE_SCHEMA?: string;
}

/** Structural getter interface (e.g. `Deno.env`) for reading env keys on demand. */
export interface EnvGetter {
  get(key: string): string | undefined;
}

export interface ConfigFromEnvOverrides extends LinkAppConfig {
  /** Optional Cloudflare D1 binding used when no explicit `sessionStore` override is given. */
  d1?: D1DatabaseLike;
  /** Optional table name for `D1SessionStore` (defaults to `"session_versions"`). */
  d1Table?: string;
}

export const LINK_ENV_KEYS: ReadonlyArray<keyof LinkEnv> = [
  "LINK_SESSION_SECRET",
  "LINK_MEDIA_SECRET",
  "LINK_CORS_ORIGINS",
  "LINK_CACHE_SIZE",
  "LINK_RATE_LIMIT",
  "LINK_POOL_SYNC_MS",
  "LINK_TRUST_PROXY",
  "LINK_SESSIONS_JSONL",
  "SUPABASE_URL",
  "SUPABASE_KEY",
  "SUPABASE_TABLE",
  "SUPABASE_SCHEMA",
];

function isEnvGetter(env: LinkEnv | EnvGetter): env is EnvGetter {
  return (
    typeof env === "object" &&
    env !== null &&
    "get" in env &&
    typeof (env as { get?: unknown }).get === "function"
  );
}

function getEnvValue(env: LinkEnv | EnvGetter, key: keyof LinkEnv): string | undefined {
  return isEnvGetter(env) ? env.get(key) : env[key];
}

function fingerprintValue(val: string | undefined): string {
  if (!val) return "";
  if (val.length <= 64) return val;
  return `${val.length}:${val.slice(0, 32)}:${val.slice(-32)}`;
}

/** Materializes a plain `LinkEnv` containing only recognized `LINK_ENV_KEYS`. */
export function readLinkEnv(source: LinkEnv | EnvGetter): LinkEnv {
  if (!isEnvGetter(source)) {
    return source;
  }
  const env: LinkEnv = {};
  for (const key of LINK_ENV_KEYS) {
    const val = source.get(key);
    if (val !== undefined) {
      env[key] = val;
    }
  }
  return env;
}

function readString(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readInt(value: string | undefined, min: number): number | undefined {
  const raw = readString(value);
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed >= min ? parsed : undefined;
}

function readList(value: string | undefined): string[] | undefined {
  const raw = readString(value);
  if (!raw) return undefined;
  const items = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return items.length > 0 ? items : undefined;
}

/**
 * Parses `LINK_TRUST_PROXY` into `true`, `false`, or `undefined` when unset.
 * Throws `LinkError("invalid_config", ...)` if set to an unrecognized value.
 */
export function parseTrustProxy(env: LinkEnv): boolean | undefined {
  const raw = readString(env.LINK_TRUST_PROXY);
  if (!raw) return undefined;
  const normalized = raw.toLowerCase();
  if (normalized === "1" || normalized === "true" || normalized === "yes") return true;
  if (normalized === "0" || normalized === "false" || normalized === "no") return false;
  throw new LinkError(
    "invalid_config",
    `Invalid LINK_TRUST_PROXY value: "${raw}" (expected "1", "true", "0", or "false")`,
  );
}

function resolveSessionStore(
  env: LinkEnv,
  overrides: ConfigFromEnvOverrides,
): SessionStore {
  if (overrides.sessionStore) {
    return overrides.sessionStore;
  }
  if (overrides.d1) {
    return new D1SessionStore(
      overrides.d1,
      overrides.d1Table ? { table: overrides.d1Table } : undefined,
    );
  }
  const supabaseUrl = readString(env.SUPABASE_URL);
  const supabaseKey = readString(env.SUPABASE_KEY);
  if (Boolean(supabaseUrl) !== Boolean(supabaseKey)) {
    throw new LinkError(
      "invalid_config",
      supabaseUrl
        ? "SUPABASE_URL is set without SUPABASE_KEY; both are required for SupabaseSessionStore"
        : "SUPABASE_KEY is set without SUPABASE_URL; both are required for SupabaseSessionStore",
    );
  }
  if (supabaseUrl && supabaseKey) {
    const table = readString(env.SUPABASE_TABLE);
    const schema = readString(env.SUPABASE_SCHEMA);
    return new SupabaseSessionStore({
      url: supabaseUrl,
      key: supabaseKey,
      ...(table ? { table } : {}),
      ...(schema ? { schema } : {}),
    });
  }
  const jsonl = readString(env.LINK_SESSIONS_JSONL);
  if (jsonl) {
    return new JsonlSessionStore(jsonl);
  }
  return new MemorySessionStore();
}

/** Computes a cheap O(1)-per-key string fingerprint of standard `LinkEnv` keys for adapter caching. */
export function envSignature(env: LinkEnv | EnvGetter): string {
  return LINK_ENV_KEYS.map((key) => fingerprintValue(getEnvValue(env, key))).join("\0");
}

/**
 * Builds a `LinkAppConfig` from standard environment variables with optional overrides.
 *
 * Session store selection order:
 * 1. `overrides.sessionStore`
 * 2. `D1SessionStore` when `overrides.d1` is provided
 * 3. `SupabaseSessionStore` when `SUPABASE_URL` and `SUPABASE_KEY` are set
 * 4. `JsonlSessionStore` when `LINK_SESSIONS_JSONL` is set
 * 5. `MemorySessionStore`
 */
export function configFromEnv(
  env: LinkEnv = {},
  overrides: ConfigFromEnvOverrides = {},
): LinkAppConfig {
  const { d1: _d1, d1Table: _d1Table, sessionStore: _store, ...appOverrides } = overrides;

  // Validate LINK_TRUST_PROXY early even though LinkAppConfig does not carry trustProxy directly.
  parseTrustProxy(env);

  const sessionSecret = readString(env.LINK_SESSION_SECRET);
  const mediaSecret = readString(env.LINK_MEDIA_SECRET);
  const corsOrigins = readList(env.LINK_CORS_ORIGINS);
  const cacheSize = readInt(env.LINK_CACHE_SIZE, 1);
  const rateLimit = readInt(env.LINK_RATE_LIMIT, 1);
  const poolSyncIntervalMs = readInt(env.LINK_POOL_SYNC_MS, 0);

  return {
    sessionStore: resolveSessionStore(env, overrides),
    ...(sessionSecret !== undefined ? { sessionSecret } : {}),
    ...(mediaSecret !== undefined ? { mediaSecret } : {}),
    ...(corsOrigins !== undefined ? { corsOrigins } : {}),
    ...(cacheSize !== undefined ? { cacheSize } : {}),
    ...(rateLimit !== undefined ? { rateLimit } : {}),
    ...(poolSyncIntervalMs !== undefined ? { poolSyncIntervalMs } : {}),
    ...appOverrides,
  };
}
