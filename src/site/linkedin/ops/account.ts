import type { SiteOperation } from "../../contracts.js";
import {
  VOYAGER_HEADERS,
  assertStatus,
  cloneHeaders,
  extractElements,
  indexIncluded,
  parseGraphqlPassthrough,
  parseJSON,
} from "../common.js";

const SETTINGS_QUERY_ID = "voyagerDashMySettings.8fdc6cac2e41f88f83e8d17dc78ac26c";

export const accountOps: SiteOperation[] = [
  {
    name: "account.settings",
    auth: "user",
    description: "Fetch account settings for the authenticated user via Voyager GraphQL.",
    buildRequest(_params, ctx) {
      return {
        method: "GET",
        url: `${ctx.baseUrl}/voyager/api/graphql?includeWebMetadata=true&variables=()&queryId=${SETTINGS_QUERY_ID}`,
        headers: cloneHeaders(VOYAGER_HEADERS),
      };
    },
    parseResponse(res) {
      return parseGraphqlPassthrough(res);
    },
  },
  {
    name: "account.alerts",
    auth: "user",
    description: "Fetch active global account alerts for the authenticated user.",
    buildRequest(_params, ctx) {
      return {
        method: "GET",
        url: `${ctx.baseUrl}/voyager/api/voyagerGlobalAlerts`,
        query: {
          adHocAlerts: "true",
          alertWithActions: "true",
          q: "findAlerts",
        },
        headers: cloneHeaders(VOYAGER_HEADERS),
      };
    },
    parseResponse(res) {
      assertStatus(res);
      const payload = parseJSON(res.body);
      const byUrn = indexIncluded(payload);
      const items = extractElements(payload, byUrn);
      return { items, count: items.length };
    },
  },
];
