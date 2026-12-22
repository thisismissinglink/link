import {
  base64UrlToBytes,
  bytesToBase64Url,
  deriveAesGcmKey,
  randomBytes,
  randomHex,
} from "../crypto.js";

const TOKEN_PREFIX = "lk_tok_";
const IV_BYTES = 12;
const TAG_BYTES = 16;
const DEFAULT_TTL_SECONDS = 7 * 24 * 3600;
const TOKEN_AAD = "lk.session.v1";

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
}

/** Default in-memory revocation store that automatically prunes expired entries. */
export class MemoryRevocationStore implements RevocationStore {
  private readonly revoked = new Map<string, number>();
  private readonly now: () => number;

  constructor(options: MemoryRevocationStoreOptions = {}) {
    this.now = options.now ?? (() => Date.now());
  }

  private prune(now: number): void {
    for (const [jti, expiresAt] of this.revoked) {
      if (expiresAt <= now) {
        this.revoked.delete(jti);
      }
    }
  }

  async revoke(jti: string, expiresAt: number): Promise<void> {
    const now = this.now();
    this.prune(now);
    if (expiresAt > now) {
      this.revoked.set(jti, expiresAt);
    }
  }

  async isRevoked(jti: string): Promise<boolean> {
    const expiresAt = this.revoked.get(jti);
    if (expiresAt === undefined) return false;
    if (expiresAt <= this.now()) {
      this.revoked.delete(jti);
      return false;
    }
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
  private readonly keyPromise: Promise<CryptoKey>;
  private readonly revocationStore: RevocationStore;
  private readonly defaultTtlSeconds: number;
  private readonly now: () => number;
  private readonly aadBytes = encoder.encode(TOKEN_AAD);

  constructor(options: UserSessionManagerOptions = {}) {
    this.keyPromise = deriveAesGcmKey(options.sessionSecret);
    this.now = options.now ?? (() => Date.now());
    this.revocationStore = options.revocationStore ?? new MemoryRevocationStore({ now: this.now });
    this.defaultTtlSeconds = options.defaultTtlSeconds ?? DEFAULT_TTL_SECONDS;
  }

  async issue(
    credentials: UserCredentials,
    account: Record<string, unknown>,
    ttlSeconds?: number,
  ): Promise<{ token: string; session: UserSession }> {
    const ttl = Math.max(1, Math.floor(ttlSeconds ?? this.defaultTtlSeconds));
    const issuedAt = this.now();
    const expiresAt = issuedAt + ttl * 1000;

    const session: UserSession = {
      liAt: credentials.liAt,
      jsessionid: credentials.jsessionid,
      mailboxUrn: extractMailboxUrn(account),
      account,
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
    const ivBuf = new Uint8Array(IV_BYTES);
    ivBuf.set(iv);
    const aadBuf = new Uint8Array(this.aadBytes.byteLength);
    aadBuf.set(this.aadBytes);
    const pt = encoder.encode(JSON.stringify(session));
    const ptBuf = new Uint8Array(pt.byteLength);
    ptBuf.set(pt);

    const ciphertext = new Uint8Array(
      await crypto.subtle.encrypt({ name: "AES-GCM", iv: ivBuf, additionalData: aadBuf }, key, ptBuf),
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

    const ivBuf = new Uint8Array(IV_BYTES);
    ivBuf.set(combined.subarray(0, IV_BYTES));
    const ctBuf = new Uint8Array(combined.byteLength - IV_BYTES);
    ctBuf.set(combined.subarray(IV_BYTES));
    const aadBuf = new Uint8Array(this.aadBytes.byteLength);
    aadBuf.set(this.aadBytes);

    let plaintext: string;
    try {
      const key = await this.keyPromise;
      const decrypted = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: ivBuf, additionalData: aadBuf },
        key,
        ctBuf,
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
    if (await this.revocationStore.isRevoked(parsed.jti)) return null;

    return parsed;
  }

  async revoke(token: string): Promise<boolean> {
    const session = await this.verify(token);
    if (!session) return false;
    await this.revocationStore.revoke(session.jti, session.expiresAt);
    return true;
  }
}
