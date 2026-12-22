import {
  base64UrlToBytes,
  bytesToBase64Url,
  deriveHmacKey,
  hmacSign,
  hmacVerify,
} from "../crypto.js";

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
  private readonly keyPromise: Promise<CryptoKey>;
  private readonly now: () => number;

  constructor(options: MediaSignerOptions = {}) {
    this.keyPromise = deriveHmacKey(options.secret);
    this.now = options.now ?? (() => Date.now());
  }

  async sign(rawUrl: string, ttlSeconds: number): Promise<SignedMediaParams> {
    const ttl = Math.max(1, Math.floor(ttlSeconds));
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
