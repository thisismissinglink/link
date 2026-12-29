import type { AppContext } from "../execution.js";
import type { Router } from "../router.js";
import { registerAuthRoutes } from "./auth.js";
import { registerJobRoutes } from "./jobs.js";
import { registerOrgRoutes } from "./orgs.js";
import { registerPostRoutes } from "./posts.js";
import { registerProfileRoutes } from "./profiles.js";
import { registerSearchRoutes } from "./search.js";
import { registerSocialRoutes } from "./social.js";
import { registerSystemRoutes } from "./system.js";

export { registerAuthRoutes } from "./auth.js";
export { registerJobRoutes } from "./jobs.js";
export { registerOrgRoutes } from "./orgs.js";
export { registerPostRoutes } from "./posts.js";
export { registerProfileRoutes } from "./profiles.js";
export { registerSearchRoutes } from "./search.js";
export { registerSocialRoutes } from "./social.js";
export { registerSystemRoutes } from "./system.js";

export function registerAllRoutes(router: Router, ctx: AppContext): void {
  registerSystemRoutes(router, ctx);
  registerAuthRoutes(router, ctx);
  registerProfileRoutes(router, ctx);
  registerOrgRoutes(router, ctx);
  registerJobRoutes(router, ctx);
  registerPostRoutes(router, ctx);
  registerSearchRoutes(router, ctx);
  registerSocialRoutes(router, ctx);
}
