import {
  base64UrlToBytes,
  bytesToBase64Url,
  deriveAesGcmKey,
  randomBytes,
  randomHex,
} from "../crypto.js";
import { LinkError } from "../errors.js";

const TOKEN_PREFIX = "lk_tok_";
const IV_BYTES = 12;
const TAG_BYTES = 16;
const DEFAULT_TTL_SECONDS = 7 * 24 * 3600;
const MAX_SESSION_TTL_SECONDS = 365 * 24 * 3600;
const TOKEN_AAD = "lk.session.v1";
const USER_SESSION_KEY_DOMAIN = "link:user-session:v1";
const DEFAULT_MAX_REVOCATIONS = 100_000;
const DEFAULT_PRUNE_INTERVAL_MS = 60_000;
const MAX_ACCOUNT_FIELD_CHARS = 512;
const MAX_ACCOUNT_JSON_CHARS = 1536;

const COMPACT_ACCOUNT_FIELDS = [
  "authenticated",
  "id",
  "member_id",
  "urn",
  "fsd_profile_urn",
  "mailboxUrn",
  "mailbox_urn",
  "publicIdentifier",
  "public_identifier",
  "firstName",
  "first_name",
  "lastName",
  "last_name",
  "fullName",
  "full_name",
  "headline",
  "pictureUrl",
  "picture_url",
  "avatar_url",
  "profileUrl",
  "profile_url",
] as const;

const CORE_ACCOUNT_FIELDS = new Set<string>([
  "authenticated",
  "id",
  "member_id",
  "urn",
  "fsd_profile_urn",
  "mailboxUrn",
  "mailbox_urn",
  "publicIdentifier",
  "public_identifier",
]);

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface UserCredentials {
  liAt: string;
  jsessionid: string;
  bcookie?: string;
  bscookie?: string;
  proxy?: string;
  userAgent?: string;
}

export interface UserSession extends UserCredentials {
  mailboxUrn: string;
  account: Record<string, unknown>;
  /** Epoch milliseconds when the token was issued. */
  issuedAt: number;
  /** Epoch milliseconds when the token expires. */
  expiresAt: number;
  /** Unique token identifier for optional revocation. */
  jti: string;
}

export interface RevocationStore {
  revoke(jti: string, expiresAt: number): Promise<void>;
  isRevoked(jti: string): Promise<boolean>;
}

export interface MemoryRevocationStoreOptions {
  now?: () => number;
  maxEntries?: number;
  pruneIntervalMs?: number;
}

/**
 * Default in-memory revocation store with throttled expiry pruning and
 * O(1) LRU eviction when bounded capacity is reached.
 */
export class MemoryRevocationStore implements RevocationStore {
  private readonly revoked = new Map<string, number>();
  private readonly now: () => number;
  private readonly maxEntries: number;
  private readonly pruneIntervalMs: number;
  private lastPruneAt: number;

  constructor(options: MemoryRevocationStoreOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.maxEntries = Math.max(0, Math.floor(options.maxEntries ?? DEFAULT_MAX_REVOCATIONS));
    this.pruneIntervalMs = Math.max(
      0,
      Math.floor(options.pruneIntervalMs ?? DEFAULT_PRUNE_INTERVAL_MS),
    );
    this.lastPruneAt = this.now();
  }

  private prune(now: number): void {
    for (const [jti, expiresAt] of this.revoked) {
      if (expiresAt <= now) {
        this.revoked.delete(jti);
      }
    }
  }

  async revoke(jti: string, expiresAt: number): Promise<void> {
    if (this.maxEntries <= 0) return;
    const now = this.now();
    if (now - this.lastPruneAt >= this.pruneIntervalMs) {
      this.prune(now);
      this.lastPruneAt = now;
    }
    if (expiresAt <= now) return;

    if (this.revoked.has(jti)) {
      this.revoked.delete(jti);
    } else if (this.revoked.size >= this.maxEntries) {
      const oldest = this.revoked.keys().next().value;
      if (oldest !== undefined) {
        this.revoked.delete(oldest);
      }
    }
    this.revoked.set(jti, expiresAt);
  }

  async isRevoked(jti: string): Promise<boolean> {
    const expiresAt = this.revoked.get(jti);
    if (expiresAt === undefined) return false;
    if (expiresAt <= this.now()) {
      this.revoked.delete(jti);
      return false;
    }
    // Refresh recency for LRU ordering.
    this.revoked.delete(jti);
    this.revoked.set(jti, expiresAt);
    return true;
  }
}

export interface UserSessionManagerOptions {
  /** Shared secret used to derive the AES-256-GCM key across replicas. */
  sessionSecret?: string;
  /** Optional shared revocation store for multi-instance logout propagation. */
  revocationStore?: RevocationStore;
  /** Default token TTL in seconds (default: 7 days). */
  defaultTtlSeconds?: number;
  /** Injectable clock returning epoch milliseconds. */
  now?: () => number;
}

/** Extracts `fsd_profile_urn` from a LinkedIn account object. */
export function extractMailboxUrn(account: Record<string, unknown>): string {
  const urn = account.fsd_profile_urn;
  return typeof urn === "string" ? urn.trim() : "";
}

function compactAccount(account: Record<string, unknown>): Record<string, unknown> {
  const compact: Record<string, unknown> = {};
  for (const field of COMPACT_ACCOUNT_FIELDS) {
    const val = account[field];
    if (val === undefined || val === null) continue;
    if (typeof val === "string") {
      compact[field] =
        val.length > MAX_ACCOUNT_FIELD_CHARS ? val.slice(0, MAX_ACCOUNT_FIELD_CHARS) : val;
    } else if (typeof val === "number" || typeof val === "boolean") {
      compact[field] = val;
    }
  }
  if (JSON.stringify(compact).length <= MAX_ACCOUNT_JSON_CHARS) {
    return compact;
  }
  for (let i = COMPACT_ACCOUNT_FIELDS.length - 1; i >= 0; i--) {
    const field = COMPACT_ACCOUNT_FIELDS[i];
    if (!field || CORE_ACCOUNT_FIELDS.has(field) || !(field in compact)) continue;
    delete compact[field];
    if (JSON.stringify(compact).length <= MAX_ACCOUNT_JSON_CHARS) {
      return compact;
    }
  }
  return compact;
}

function isUserSession(value: unknown): value is UserSession {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  return (
    typeof rec.liAt === "string" &&
    rec.liAt.length > 0 &&
    typeof rec.jsessionid === "string" &&
    rec.jsessionid.length > 0 &&
    typeof rec.mailboxUrn === "string" &&
    typeof rec.jti === "string" &&
    rec.jti.length > 0 &&
    typeof rec.issuedAt === "number" &&
    Number.isFinite(rec.issuedAt) &&
    typeof rec.expiresAt === "number" &&
    Number.isFinite(rec.expiresAt) &&
    !!rec.account &&
    typeof rec.account === "object" &&
    !Array.isArray(rec.account)
  );
}

/**
 * Stateless, horizontally-scalable user session manager.
 *
 * Encrypts the full session payload inside a self-contained AES-256-GCM token
 * (`lk_tok_<base64url(iv || ciphertext)>`), allowing any replica sharing
 * `sessionSecret` to authenticate requests without shared RAM or DB lookups.
 */
export class UserSessionManager {
  readonly ephemeralSecret: boolean;
  private readonly keyPromise: Promise<CryptoKey>;
  private readonly revocationStore: RevocationStore;
  private readonly defaultTtlSeconds: number;
  private readonly now: () => number;
  private readonly aadBytes = encoder.encode(TOKEN_AAD);

  constructor(options: UserSessionManagerOptions = {}) {
    this.ephemeralSecret = (options.sessionSecret?.trim() ?? "").length === 0;
    this.keyPromise = deriveAesGcmKey(options.sessionSecret, USER_SESSION_KEY_DOMAIN);
    this.now = options.now ?? (() => Date.now());
    this.revocationStore = options.revocationStore ?? new MemoryRevocationStore({ now: this.now });
    this.defaultTtlSeconds = options.defaultTtlSeconds ?? DEFAULT_TTL_SECONDS;
  }

  async issue(
    credentials: UserCredentials,
    account: Record<string, unknown>,
    ttlSeconds?: number,
  ): Promise<{ token: string; session: UserSession }> {
    const rawTtl = ttlSeconds ?? this.defaultTtlSeconds;
    if (typeof rawTtl !== "number" || !Number.isFinite(rawTtl) || rawTtl <= 0) {
      throw new LinkError("invalid_request", "ttlSeconds must be a positive finite number");
    }
    const ttl = Math.min(MAX_SESSION_TTL_SECONDS, Math.max(1, Math.floor(rawTtl)));
    const issuedAt = this.now();
    const expiresAt = issuedAt + ttl * 1000;

    const session: UserSession = {
      liAt: credentials.liAt,
      jsessionid: credentials.jsessionid,
      mailboxUrn: extractMailboxUrn(account),
      account: compactAccount(account),
      issuedAt,
      expiresAt,
      jti: randomHex(16),
    };
    if (credentials.bcookie !== undefined) session.bcookie = credentials.bcookie;
    if (credentials.bscookie !== undefined) session.bscookie = credentials.bscookie;
    if (credentials.proxy !== undefined) session.proxy = credentials.proxy;
    if (credentials.userAgent !== undefined) session.userAgent = credentials.userAgent;

    const key = await this.keyPromise;
    const iv = randomBytes(IV_BYTES);
    const pt = encoder.encode(JSON.stringify(session));

    const ciphertext = new Uint8Array(
      await crypto.subtle.encrypt(
        {
          name: "AES-GCM",
          iv: iv as Uint8Array<ArrayBuffer>,
          additionalData: this.aadBytes,
        },
        key,
        pt,
      ),
    );
    const combined = new Uint8Array(IV_BYTES + ciphertext.byteLength);
    combined.set(iv, 0);
    combined.set(ciphertext, IV_BYTES);

    return {
      token: `${TOKEN_PREFIX}${bytesToBase64Url(combined)}`,
      session,
    };
  }

  async verify(token: string): Promise<UserSession | null> {
    if (!token || !token.startsWith(TOKEN_PREFIX)) return null;
    const encoded = token.slice(TOKEN_PREFIX.length);
    if (!encoded) return null;

    let combined: Uint8Array;
    try {
      combined = base64UrlToBytes(encoded);
    } catch {
      return null;
    }
    if (combined.byteLength <= IV_BYTES + TAG_BYTES) return null;

    const iv = combined.subarray(0, IV_BYTES) as Uint8Array<ArrayBuffer>;
    const ct = combined.subarray(IV_BYTES) as Uint8Array<ArrayBuffer>;

    let plaintext: string;
    try {
      const key = await this.keyPromise;
      const decrypted = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv, additionalData: this.aadBytes },
        key,
        ct,
      );
      plaintext = decoder.decode(decrypted);
    } catch {
      return null;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(plaintext);
    } catch {
      return null;
    }
    if (!isUserSession(parsed)) return null;
    if (parsed.expiresAt <= this.now()) return null;

    try {
      if (await this.revocationStore.isRevoked(parsed.jti)) return null;
    } catch (err) {
      if (err instanceof LinkError) throw err;
      throw new LinkError("internal_error", "revocation store lookup failed", {
        status: 500,
        cause: err,
      });
    }

    return parsed;
  }

  async revoke(token: string): Promise<boolean> {
    const session = await this.verify(token);
    if (!session) return false;
    await this.revocationStore.revoke(session.jti, session.expiresAt);
    return true;
  }
}
