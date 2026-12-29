import { LinkError } from "../errors.js";

export const MAX_SESSION_TTL_SECONDS = 365 * 24 * 3600;

export const PROFILE_INCLUDES: Readonly<Record<string, string>> = {
  contact: "profile.contact",
  network: "profile.network_info",
  skills: "profile.skills",
  posts: "profile.posts",
};

export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function optionalString(obj: Record<string, unknown>, key: string): string | undefined {
  const value = obj[key];
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function requireString(obj: Record<string, unknown>, key: string): string {
  const value = optionalString(obj, key);
  if (!value) {
    throw new LinkError("invalid_parameter", `${key} is required`);
  }
  return value;
}

export function optionalTtlSeconds(obj: Record<string, unknown>): number | undefined {
  const value = obj.ttl_seconds;
  if (value === undefined || value === null) return undefined;
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < 1 ||
    value > MAX_SESSION_TTL_SECONDS
  ) {
    throw new LinkError(
      "invalid_request",
      `ttl_seconds must be a finite number between 1 and ${MAX_SESSION_TTL_SECONDS}`,
      { status: 400 },
    );
  }
  return Math.floor(value);
}

export function parseIncludeList(raw: string | null): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  for (const part of raw.split(",")) {
    const token = part.trim().toLowerCase();
    if (!token) continue;
    if (!(token in PROFILE_INCLUDES)) {
      throw new LinkError(
        "invalid_parameter",
        `invalid include value "${token}" (allowed: ${Object.keys(PROFILE_INCLUDES).join(", ")})`,
      );
    }
    seen.add(token);
  }
  return Array.from(seen).sort();
}

export function isSecureRequest(request: Request, url: URL, trustProxy = false): boolean {
  if (url.protocol === "https:") return true;
  if (!trustProxy) return false;
  const proto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
  return proto === "https";
}
