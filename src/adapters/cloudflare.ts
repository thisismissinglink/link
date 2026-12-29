import { type LinkApp, createLinkApp } from "../api/app.js";
import { problemResponse } from "../api/response.js";
import { toLinkError } from "../errors.js";
import type { D1DatabaseLike } from "../storage/types.js";
import {
  type ConfigFromEnvOverrides,
  type LinkEnv,
  configFromEnv,
  envSignature,
} from "./env.js";

/** Structural Cloudflare Workers `env` shape (zero dependency on `@cloudflare/workers-types`). */
export interface CloudflareEnv extends LinkEnv {
  DB?: D1DatabaseLike;
}

export interface CloudflareHandler {
  fetch(request: Request, env: CloudflareEnv): Promise<Response>;
}

/**
 * Creates a Cloudflare Workers fetch handler that lazily constructs and caches
 * a `LinkApp` instance per isolate/env configuration.
 */
export function createCloudflareHandler(
  overrides: ConfigFromEnvOverrides = {},
): CloudflareHandler {
  let cached:
    | { db: D1DatabaseLike | undefined; sig: string; app: LinkApp }
    | undefined;

  return {
    async fetch(request: Request, env: CloudflareEnv): Promise<Response> {
      const db = env.DB;
      const sig = envSignature(env);

      if (!cached || cached.db !== db || cached.sig !== sig) {
        try {
          const config = configFromEnv(env, {
            ...(db ? { d1: db } : {}),
            ...overrides,
          });
          cached = {
            db,
            sig,
            app: createLinkApp(config),
          };
        } catch (err) {
          cached = undefined;
          return problemResponse(toLinkError(err));
        }
      }

      return cached.app.fetch(request);
    },
  };
}

const defaultHandler = createCloudflareHandler();

export default defaultHandler;
