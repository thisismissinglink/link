import { LinkError } from "./errors.js";

const KEY_BYTES = 32;
const IV_BYTES = 12;
const CIPHER_VERSION = "v1";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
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
  const data = typeof input === "string" ? encoder.encode(input) : input;
  const buf = new Uint8Array(data.byteLength);
  buf.set(data);
  return new Uint8Array(await crypto.subtle.digest("SHA-256", buf));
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
  const keyBuf = new Uint8Array(KEY_BYTES);
  keyBuf.set(bytes);
  return crypto.subtle.importKey("raw", keyBuf, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

/**
 * Derives a deterministic 32-byte AES-256-GCM key from an arbitrary secret string (via SHA-256),
 * or generates a fresh ephemeral random key when secret is omitted.
 */
export async function deriveAesGcmKey(secret?: string): Promise<CryptoKey> {
  const raw = secret && secret.length > 0 ? await sha256Bytes(secret) : randomBytes(KEY_BYTES);
  const keyBuf = new Uint8Array(KEY_BYTES);
  keyBuf.set(raw);
  return crypto.subtle.importKey("raw", keyBuf, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

/**
 * Derives an HMAC-SHA256 CryptoKey from an arbitrary secret string (via SHA-256),
 * or generates a fresh ephemeral random key when secret is omitted.
 */
export async function deriveHmacKey(secret?: string): Promise<CryptoKey> {
  const raw = secret && secret.length > 0 ? await sha256Bytes(secret) : randomBytes(KEY_BYTES);
  const keyBuf = new Uint8Array(KEY_BYTES);
  keyBuf.set(raw);
  return crypto.subtle.importKey("raw", keyBuf, { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify",
  ]);
}

export async function hmacSign(key: CryptoKey, data: string | Uint8Array): Promise<Uint8Array> {
  const bytes = typeof data === "string" ? encoder.encode(data) : data;
  const buf = new Uint8Array(bytes.byteLength);
  buf.set(bytes);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, buf));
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
  const iv = randomBytes(IV_BYTES);
  const ivBuf = new Uint8Array(IV_BYTES);
  ivBuf.set(iv);
  const aadBytes = encoder.encode(aad);
  const aadBuf = new Uint8Array(aadBytes.byteLength);
  aadBuf.set(aadBytes);
  const ptBytes = encoder.encode(plaintext);
  const ptBuf = new Uint8Array(ptBytes.byteLength);
  ptBuf.set(ptBytes);

  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: ivBuf, additionalData: aadBuf },
    key,
    ptBuf,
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
  if (iv.length !== IV_BYTES || ciphertext.length <= 16) {
    throw new LinkError("invalid_ciphertext", "stored credential is malformed", { status: 500 });
  }
  const ivBuf = new Uint8Array(IV_BYTES);
  ivBuf.set(iv);
  const ctBuf = new Uint8Array(ciphertext.byteLength);
  ctBuf.set(ciphertext);
  const aadBytes = encoder.encode(aad);
  const aadBuf = new Uint8Array(aadBytes.byteLength);
  aadBuf.set(aadBytes);
  try {
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: ivBuf, additionalData: aadBuf },
      key,
      ctBuf,
    );
    return decoder.decode(plaintext);
  } catch {
    throw new LinkError("decrypt_failed", "stored credential could not be decrypted", {
      status: 500,
    });
  }
}
