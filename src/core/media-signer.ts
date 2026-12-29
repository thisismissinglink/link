import {
  base64UrlToBytes,
  bytesToBase64Url,
  deriveHmacKey,
  hmacSign,
  hmacVerify,
} from "../crypto.js";
import { LinkError } from "../errors.js";

const MEDIA_SIGNER_KEY_DOMAIN = "link:media-signer:v1";
const MAX_MEDIA_TTL_SECONDS = 30 * 24 * 3600;

export interface MediaSignerOptions {
  /** Shared secret used to derive the HMAC-SHA256 key across replicas. */
  secret?: string;
  /** Injectable clock returning epoch milliseconds. */
  now?: () => number;
}

export interface SignedMediaParams {
  /** Expiration timestamp in Unix epoch seconds. */
  exp: number;
  /** Base64url-encoded HMAC-SHA256 signature. */
  sig: string;
}

/**
 * Multi-instance-safe HMAC-SHA256 signer and verifier for proxied media URLs.
 */
export class MediaSigner {
  readonly ephemeralSecret: boolean;
  private readonly keyPromise: Promise<CryptoKey>;
  private readonly now: () => number;

  constructor(options: MediaSignerOptions = {}) {
    this.ephemeralSecret = (options.secret?.trim() ?? "").length === 0;
    this.keyPromise = deriveHmacKey(options.secret, MEDIA_SIGNER_KEY_DOMAIN);
    this.now = options.now ?? (() => Date.now());
  }

  async sign(rawUrl: string, ttlSeconds: number): Promise<SignedMediaParams> {
    if (typeof ttlSeconds !== "number" || !Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
      throw new LinkError("invalid_request", "ttlSeconds must be a positive finite number");
    }
    const ttl = Math.min(MAX_MEDIA_TTL_SECONDS, Math.max(1, Math.floor(ttlSeconds)));
    const exp = Math.floor(this.now() / 1000) + ttl;
    const key = await this.keyPromise;
    const signature = await hmacSign(key, `${exp}.${rawUrl}`);
    return {
      exp,
      sig: bytesToBase64Url(signature),
    };
  }

  async verify(rawUrl: string, exp: number, sig: string): Promise<boolean> {
    if (!rawUrl || !sig || !Number.isInteger(exp) || exp <= 0) {
      return false;
    }
    const nowSec = Math.floor(this.now() / 1000);
    if (exp < nowSec) {
      return false;
    }
    let sigBytes: Uint8Array;
    try {
      sigBytes = base64UrlToBytes(sig);
    } catch {
      return false;
    }
    const key = await this.keyPromise;
    return hmacVerify(key, `${exp}.${rawUrl}`, sigBytes);
  }
}
