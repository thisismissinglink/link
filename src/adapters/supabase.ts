import { type LinkApp, createLinkApp } from "../api/app.js";
import {
  type ConfigFromEnvOverrides,
  type LinkEnv,
  configFromEnv,
  envSignature,
} from "./env.js";

export type SupabaseEnvSource = LinkEnv | (() => LinkEnv);

/**
 * Creates a fetch handler compatible with `Deno.serve(...)` for Supabase Edge Functions.
 * Lazily instantiates and caches the `LinkApp` instance until the resolved env changes.
 */
export function createSupabaseEdgeHandler(
  envOrGetter: SupabaseEnvSource,
  overrides: ConfigFromEnvOverrides = {},
): (request: Request) => Promise<Response> {
  const resolveEnv = typeof envOrGetter === "function" ? envOrGetter : () => envOrGetter;
  let cached: { sig: string; app: LinkApp } | undefined;

  return async (request: Request): Promise<Response> => {
    const env = resolveEnv();
    const sig = envSignature(env);

    if (!cached || cached.sig !== sig) {
      cached = {
        sig,
        app: createLinkApp(configFromEnv(env, overrides)),
      };
    }

    return cached.app.fetch(request);
  };
}
