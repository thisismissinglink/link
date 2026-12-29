import { type LinkApp, createLinkApp } from "../api/app.js";
import { problemResponse } from "../api/response.js";
import { toLinkError } from "../errors.js";
import {
  type ConfigFromEnvOverrides,
  type EnvGetter,
  type LinkEnv,
  configFromEnv,
  envSignature,
  readLinkEnv,
} from "./env.js";

export type SupabaseEnvGetter = EnvGetter;
export type SupabaseEnvSource = LinkEnv | SupabaseEnvGetter | (() => LinkEnv);

/**
 * Creates a fetch handler compatible with `Deno.serve(...)` for Supabase Edge Functions.
 * Lazily instantiates and caches the `LinkApp` instance until the resolved env changes.
 */
export function createSupabaseEdgeHandler(
  envOrGetter: SupabaseEnvSource,
  overrides: ConfigFromEnvOverrides = {},
): (request: Request) => Promise<Response> {
  let cached: { sig: string; app: LinkApp } | undefined;

  return async (request: Request): Promise<Response> => {
    try {
      const source = typeof envOrGetter === "function" ? envOrGetter() : envOrGetter;
      const sig = envSignature(source);

      if (!cached || cached.sig !== sig) {
        const env = readLinkEnv(source);
        cached = {
          sig,
          app: createLinkApp(configFromEnv(env, overrides)),
        };
      }
    } catch (err) {
      cached = undefined;
      return problemResponse(toLinkError(err));
    }

    return cached.app.fetch(request);
  };
}
