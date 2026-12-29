import { LinkError } from "./errors.js";

const KEY_BYTES = 32;
const IV_BYTES = 12;
const GCM_TAG_BYTES = 16;
const CIPHER_VERSION = "v1";
const BASE64_CHUNK_SIZE = 8192;
const DEFAULT_AES_GCM_DOMAIN = "link:aes-gcm:v1";
const DEFAULT_HMAC_DOMAIN = "link:hmac-sha256:v1";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function toBufferSource(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (bytes.buffer instanceof ArrayBuffer) {
    return bytes as Uint8Array<ArrayBuffer>;
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += BASE64_CHUNK_SIZE) {
    const chunk = bytes.subarray(i, i + BASE64_CHUNK_SIZE);
    binary += String.fromCharCode.apply(null, chunk as unknown as number[]);
  }
  return btoa(binary);
}

export function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64UrlToBytes(value: string): Uint8Array {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
  return base64ToBytes(padded);
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) {
    out += byte.toString(16).padStart(2, "0");
  }
  return out;
}

export function hexToBytes(value: string): Uint8Array {
  if (value.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(value)) {
    throw new Error("invalid hex string");
  }
  const out = new Uint8Array(value.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(value.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function randomBytes(length: number): Uint8Array {
  const buf = new Uint8Array(length);
  crypto.getRandomValues(buf);
  return buf;
}

export function randomHex(byteLength: number): string {
  return bytesToHex(randomBytes(byteLength));
}

export async function sha256Bytes(input: string | Uint8Array): Promise<Uint8Array> {
  const data = typeof input === "string" ? encoder.encode(input) : toBufferSource(input);
  return new Uint8Array(await crypto.subtle.digest("SHA-256", data));
}

export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  return bytesToHex(await sha256Bytes(input));
}

export function timingSafeBytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

export async function timingSafeStringEqual(left: string, right: string): Promise<boolean> {
  const [a, b] = await Promise.all([sha256Bytes(left), sha256Bytes(right)]);
  return timingSafeBytesEqual(a, b);
}

/**
 * Imports a 32-byte raw key (encoded as base64 or 64 hex chars) as non-extractable AES-256-GCM.
 */
export async function importAesGcmKey(raw: string, label = "CREDENTIAL_KEY"): Promise<CryptoKey> {
  const value = (raw ?? "").trim();
  if (value === "") {
    throw new LinkError("invalid_key", `${label} is required`, { status: 500 });
  }
  let bytes: Uint8Array;
  if (/^[0-9a-fA-F]{64}$/.test(value)) {
    bytes = hexToBytes(value);
  } else {
    try {
      bytes = base64ToBytes(value);
    } catch {
      throw new LinkError("invalid_key", `${label} is not valid base64 or hex`, { status: 500 });
    }
  }
  if (bytes.length !== KEY_BYTES) {
    throw new LinkError("invalid_key", `${label} must decode to ${KEY_BYTES} bytes`, { status: 500 });
  }
  return crypto.subtle.importKey(
    "raw",
    toBufferSource(bytes),
    { name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"],
  );
}

async function deriveHkdfKey(
  secret: string | undefined,
  domain: string,
  derivedKeyType: AesDerivedKeyParams | HmacKeyGenParams,
  keyUsages: KeyUsage[],
): Promise<CryptoKey> {
  const trimmed = secret?.trim() ?? "";
  if (trimmed.length === 0) {
    return crypto.subtle.importKey(
      "raw",
      toBufferSource(randomBytes(KEY_BYTES)),
      derivedKeyType,
      false,
      keyUsages,
    );
  }
  const baseKey = await crypto.subtle.importKey(
    "raw",
    encoder.encode(trimmed),
    "HKDF",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new Uint8Array(0),
      info: encoder.encode(domain),
    },
    baseKey,
    derivedKeyType,
    false,
    keyUsages,
  );
}

/**
 * Derives a domain-separated 32-byte AES-256-GCM key from an arbitrary secret string (via HKDF-SHA256),
 * or generates a fresh ephemeral random key when secret is omitted or blank.
 */
export async function deriveAesGcmKey(
  secret?: string,
  domain = DEFAULT_AES_GCM_DOMAIN,
): Promise<CryptoKey> {
  return deriveHkdfKey(secret, domain, { name: "AES-GCM", length: KEY_BYTES * 8 }, [
    "encrypt",
    "decrypt",
  ]);
}

/**
 * Derives a domain-separated HMAC-SHA256 CryptoKey from an arbitrary secret string (via HKDF-SHA256),
 * or generates a fresh ephemeral random key when secret is omitted or blank.
 */
export async function deriveHmacKey(
  secret?: string,
  domain = DEFAULT_HMAC_DOMAIN,
): Promise<CryptoKey> {
  return deriveHkdfKey(
    secret,
    domain,
    { name: "HMAC", hash: "SHA-256", length: KEY_BYTES * 8 },
    ["sign", "verify"],
  );
}

export async function hmacSign(key: CryptoKey, data: string | Uint8Array): Promise<Uint8Array> {
  const bytes = typeof data === "string" ? encoder.encode(data) : toBufferSource(data);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, bytes));
}

export async function hmacVerify(
  key: CryptoKey,
  data: string | Uint8Array,
  signature: Uint8Array,
): Promise<boolean> {
  const expected = await hmacSign(key, data);
  return timingSafeBytesEqual(expected, signature);
}

/** Encrypts plaintext with AES-256-GCM + AAD, returning `v1.<iv-b64>.<ciphertext+tag-b64>`. */
export async function encryptSecret(
  key: CryptoKey,
  plaintext: string,
  aad: string,
): Promise<string> {
  const iv = toBufferSource(randomBytes(IV_BYTES));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: encoder.encode(aad) },
    key,
    encoder.encode(plaintext),
  );
  return `${CIPHER_VERSION}.${bytesToBase64(iv)}.${bytesToBase64(new Uint8Array(ciphertext))}`;
}

/** Decrypts a `v1.<iv-b64>.<ciphertext+tag-b64>` blob with AES-256-GCM + AAD. */
export async function decryptSecret(
  key: CryptoKey,
  blob: string,
  aad: string,
): Promise<string> {
  const parts = (blob ?? "").split(".");
  if (parts.length !== 3 || parts[0] !== CIPHER_VERSION) {
    throw new LinkError("invalid_ciphertext", "stored credential is malformed", { status: 500 });
  }
  let iv: Uint8Array;
  let ciphertext: Uint8Array;
  try {
    iv = base64ToBytes(parts[1] ?? "");
    ciphertext = base64ToBytes(parts[2] ?? "");
  } catch {
    throw new LinkError("invalid_ciphertext", "stored credential is malformed", { status: 500 });
  }
  if (iv.length !== IV_BYTES || ciphertext.length < GCM_TAG_BYTES) {
    throw new LinkError("invalid_ciphertext", "stored credential is malformed", { status: 500 });
  }
  try {
    const plaintext = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: toBufferSource(iv),
        additionalData: encoder.encode(aad),
      },
      key,
      toBufferSource(ciphertext),
    );
    return decoder.decode(plaintext);
  } catch {
    throw new LinkError("decrypt_failed", "stored credential could not be decrypted", {
      status: 500,
    });
  }
}
