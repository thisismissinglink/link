import type { SiteOperation, SiteProvider } from "../contracts.js";
import { authOperations } from "./ops/auth.js";
import { companyOperations } from "./ops/company.js";
import { feedOperations } from "./ops/feed.js";
import { jobsGuestOperations } from "./ops/jobs-guest.js";
import { jobsVoyagerOperations } from "./ops/jobs-voyager.js";
import { profileOperations } from "./ops/profile.js";
import { searchOperations } from "./ops/search.js";
import { socialOperations } from "./ops/social.js";

export const DEFAULT_LINKEDIN_BASE_URL = "https://www.linkedin.com";

const ALL_OPERATIONS: readonly SiteOperation[] = [
  ...jobsGuestOperations,
  ...jobsVoyagerOperations,
  ...authOperations,
  ...profileOperations,
  ...companyOperations,
  ...feedOperations,
  ...searchOperations,
  ...socialOperations,
];

/**
 * Creates an interchangeable LinkedIn SiteProvider exposing all 57 operations
 * (guest HTML job search/detail, Voyager REST/GraphQL, feed, search, and social actions).
 */
export function createLinkedInProvider(baseUrl: string = DEFAULT_LINKEDIN_BASE_URL): SiteProvider {
  const normalizedBaseUrl = baseUrl.replace(/\/+$/, "");
  const registry = new Map<string, SiteOperation>();
  for (const op of ALL_OPERATIONS) {
    registry.set(op.name, op);
  }

  return {
    name: "linkedin",
    baseUrl: normalizedBaseUrl,
    getOperation(name: string): SiteOperation | undefined {
      return registry.get(name);
    },
    listOperations(): SiteOperation[] {
      return [...registry.values()];
    },
  };
}

export { LinkedInAuthenticator, parseSetCookieHeader } from "./authenticator.js";
