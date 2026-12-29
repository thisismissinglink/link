import type { SiteOperation } from "../../contracts.js";
import { accountOps } from "./account.js";
import { messagingOps } from "./messaging.js";
import { networkOps } from "./network.js";
import { notificationOps } from "./notifications.js";

export { accountOps, messagingOps, networkOps, notificationOps };

export const socialOps: SiteOperation[] = [
  ...notificationOps,
  ...networkOps,
  ...messagingOps,
  ...accountOps,
];

/** Backwards-compatible alias consumed by `src/site/linkedin/index.ts`. */
export const socialOperations: SiteOperation[] = socialOps;
