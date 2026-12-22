export interface OpenApiOptions {
  title?: string;
  version?: string;
  serverUrl?: string;
}

interface EndpointDef {
  method: "get" | "post" | "delete";
  path: string;
  tag: string;
  summary: string;
  auth?: boolean;
  optionalAuth?: boolean;
  status?: string;
  parameters?: Array<Record<string, unknown>>;
  requestBody?: boolean;
  rawResponse?: boolean;
}

function pathParam(name: string, description: string): Record<string, unknown> {
  return {
    name,
    in: "path",
    required: true,
    description,
    schema: { type: "string" },
  };
}

function queryParam(name: string, description: string, type = "string"): Record<string, unknown> {
  return {
    name,
    in: "query",
    required: false,
    description,
    schema: { type },
  };
}

const ENDPOINTS: EndpointDef[] = [
  // System
  { method: "get", path: "/healthz", tag: "System", summary: "Health check", rawResponse: true },
  { method: "get", path: "/v1/status", tag: "System", summary: "Pool, cache, and operation status" },
  { method: "get", path: "/v1/openapi.json", tag: "System", summary: "OpenAPI 3.1.0 specification", rawResponse: true },
  {
    method: "get",
    path: "/v1/media",
    tag: "System",
    summary: "Fetch signed proxied media bytes",
    rawResponse: true,
    parameters: [
      { ...queryParam("url", "Target media URL"), required: true },
      { ...queryParam("exp", "Expiration epoch seconds", "integer"), required: true },
      { ...queryParam("sig", "HMAC-SHA256 base64url signature"), required: true },
    ],
  },

  // Auth & Account
  { method: "post", path: "/v1/auth/login", tag: "Auth", summary: "Browserless username/password login", status: "201", requestBody: true },
  { method: "post", path: "/v1/auth/sessions", tag: "Auth", summary: "Create session from cookies or credentials", status: "201", requestBody: true },
  { method: "get", path: "/v1/auth/session", tag: "Auth", summary: "Inspect current session", auth: true },
  { method: "delete", path: "/v1/auth/session", tag: "Auth", summary: "Revoke current session and clear cookie", auth: true },
  { method: "get", path: "/v1/me", tag: "Account", summary: "Authenticated member profile", auth: true },
  { method: "get", path: "/v1/me/settings", tag: "Account", summary: "Authenticated account settings", auth: true },
  { method: "get", path: "/v1/me/alerts", tag: "Account", summary: "Authenticated global account alerts", auth: true },

  // Profiles
  {
    method: "get",
    path: "/v1/profiles/{slug}",
    tag: "Profiles",
    summary: "Fetch member profile with optional parallel includes",
    optionalAuth: true,
    parameters: [
      pathParam("slug", "Member public identifier slug"),
      queryParam("include", "Comma-separated sections: contact,network,skills,posts"),
    ],
  },
  {
    method: "get",
    path: "/v1/profiles/{slug}/sections/{section}",
    tag: "Profiles",
    summary: "Fetch a member profile section",
    optionalAuth: true,
    parameters: [pathParam("slug", "Member slug"), pathParam("section", "Section name")],
  },
  {
    method: "get",
    path: "/v1/profiles/{slug}/contact",
    tag: "Profiles",
    summary: "Fetch member contact info",
    optionalAuth: true,
    parameters: [pathParam("slug", "Member slug")],
  },
  {
    method: "get",
    path: "/v1/profiles/{slug}/network",
    tag: "Profiles",
    summary: "Fetch member network info",
    optionalAuth: true,
    parameters: [pathParam("slug", "Member slug")],
  },
  {
    method: "get",
    path: "/v1/profiles/{slug}/skills",
    tag: "Profiles",
    summary: "List member skills",
    optionalAuth: true,
    parameters: [pathParam("slug", "Member slug"), queryParam("count", "Max items", "integer"), queryParam("start", "Offset", "integer")],
  },
  {
    method: "get",
    path: "/v1/profiles/{slug}/posts",
    tag: "Profiles",
    summary: "List member posts",
    optionalAuth: true,
    parameters: [pathParam("slug", "Member slug"), queryParam("count", "Max items", "integer"), queryParam("start", "Offset", "integer")],
  },
  {
    method: "post",
    path: "/v1/profiles/{urn}/follow",
    tag: "Profiles",
    summary: "Follow a profile",
    auth: true,
    parameters: [pathParam("urn", "Profile URN")],
  },
  {
    method: "delete",
    path: "/v1/profiles/{urn}/follow",
    tag: "Profiles",
    summary: "Unfollow a profile",
    auth: true,
    parameters: [pathParam("urn", "Profile URN")],
  },

  // Companies & Schools
  { method: "get", path: "/v1/companies/{slug}", tag: "Companies", summary: "Fetch company profile", optionalAuth: true, parameters: [pathParam("slug", "Company slug")] },
  { method: "get", path: "/v1/companies/{id}/jobs", tag: "Companies", summary: "List company jobs", optionalAuth: true, parameters: [pathParam("id", "Company ID")] },
  { method: "get", path: "/v1/companies/{id}/people", tag: "Companies", summary: "List company people", optionalAuth: true, parameters: [pathParam("id", "Company ID")] },
  { method: "get", path: "/v1/companies/{slug}/posts", tag: "Companies", summary: "List company posts", optionalAuth: true, parameters: [pathParam("slug", "Company slug")] },
  { method: "post", path: "/v1/companies/{id}/follow", tag: "Companies", summary: "Follow a company", auth: true, parameters: [pathParam("id", "Company ID")] },
  { method: "delete", path: "/v1/companies/{id}/follow", tag: "Companies", summary: "Unfollow a company", auth: true, parameters: [pathParam("id", "Company ID")] },
  { method: "get", path: "/v1/schools/{slug}", tag: "Schools", summary: "Fetch school profile", optionalAuth: true, parameters: [pathParam("slug", "School slug")] },

  // Jobs
  { method: "get", path: "/v1/jobs", tag: "Jobs", summary: "Search public job listings", optionalAuth: true, parameters: [queryParam("q", "Search query"), queryParam("location", "Location"), queryParam("start", "Offset", "integer")] },
  { method: "get", path: "/v1/jobs/recommended", tag: "Jobs", summary: "List recommended jobs", auth: true },
  { method: "get", path: "/v1/jobs/saved", tag: "Jobs", summary: "List saved jobs", auth: true },
  { method: "get", path: "/v1/jobs/applied", tag: "Jobs", summary: "List applied jobs", auth: true },
  { method: "get", path: "/v1/jobs/tracker", tag: "Jobs", summary: "List tracked jobs by stage", auth: true, parameters: [queryParam("stage", "Job tracker stage")] },
  { method: "get", path: "/v1/jobs/preferences", tag: "Jobs", summary: "Fetch job preferences", auth: true },
  { method: "get", path: "/v1/jobs/locations", tag: "Jobs", summary: "Autocomplete job locations", optionalAuth: true, parameters: [queryParam("q", "Query")] },
  { method: "get", path: "/v1/jobs/companies", tag: "Jobs", summary: "Autocomplete job companies", optionalAuth: true, parameters: [queryParam("q", "Query")] },
  { method: "get", path: "/v1/jobs/{id}", tag: "Jobs", summary: "Fetch job detail (falls back to guest detail)", optionalAuth: true, parameters: [pathParam("id", "Job ID")] },
  { method: "post", path: "/v1/jobs/{id}/saved", tag: "Jobs", summary: "Save a job", auth: true, parameters: [pathParam("id", "Job ID")] },
  { method: "delete", path: "/v1/jobs/{id}/saved", tag: "Jobs", summary: "Unsave a job", auth: true, parameters: [pathParam("id", "Job ID")] },

  // Feed & Posts
  { method: "get", path: "/v1/feed", tag: "Feed", summary: "List home feed updates", auth: true },
  { method: "post", path: "/v1/posts", tag: "Posts", summary: "Create a post", auth: true, status: "201", requestBody: true },
  { method: "get", path: "/v1/posts/{id}", tag: "Posts", summary: "Fetch a post", optionalAuth: true, parameters: [pathParam("id", "Post activity ID or URN")] },
  { method: "delete", path: "/v1/posts/{id}", tag: "Posts", summary: "Delete a post", auth: true, parameters: [pathParam("id", "Post activity ID or URN")] },
  { method: "get", path: "/v1/posts/{id}/comments", tag: "Posts", summary: "List comments on a post", optionalAuth: true, parameters: [pathParam("id", "Post activity ID or URN")] },
  { method: "post", path: "/v1/posts/{id}/comments", tag: "Posts", summary: "Add a comment to a post", auth: true, status: "201", requestBody: true, parameters: [pathParam("id", "Post activity ID or URN")] },
  { method: "get", path: "/v1/posts/{id}/reactions", tag: "Posts", summary: "List reactions on a post", optionalAuth: true, parameters: [pathParam("id", "Post activity ID or URN")] },
  { method: "post", path: "/v1/posts/{id}/reactions", tag: "Posts", summary: "React to a post", auth: true, requestBody: true, parameters: [pathParam("id", "Post activity ID or URN")] },
  { method: "delete", path: "/v1/posts/{id}/reactions", tag: "Posts", summary: "Remove reaction from a post", auth: true, parameters: [pathParam("id", "Post activity ID or URN")] },

  // Search
  {
    method: "get",
    path: "/v1/search/{vertical}",
    tag: "Search",
    summary: "Search across people, companies, posts, schools, groups, events, or all",
    optionalAuth: true,
    parameters: [
      {
        name: "vertical",
        in: "path",
        required: true,
        schema: {
          type: "string",
          enum: ["people", "companies", "posts", "schools", "groups", "events", "all"],
        },
      },
      queryParam("q", "Search query"),
    ],
  },

  // Notifications, Network & Messaging
  { method: "get", path: "/v1/notifications", tag: "Notifications", summary: "List notifications", auth: true },
  { method: "get", path: "/v1/notifications/badge", tag: "Notifications", summary: "Get unread notifications badge count", auth: true },
  { method: "post", path: "/v1/notifications/{urn}/read", tag: "Notifications", summary: "Mark a notification read", auth: true, parameters: [pathParam("urn", "Notification URN")] },
  { method: "get", path: "/v1/network/connections", tag: "Network", summary: "List connections", auth: true },
  { method: "delete", path: "/v1/network/connections/{urn}", tag: "Network", summary: "Remove a connection", auth: true, parameters: [pathParam("urn", "Profile URN")] },
  { method: "get", path: "/v1/network/invitations", tag: "Network", summary: "List invitations", auth: true, parameters: [queryParam("direction", "received or sent")] },
  { method: "post", path: "/v1/network/invitations", tag: "Network", summary: "Send connection invitation", auth: true, status: "201", requestBody: true },
  { method: "post", path: "/v1/network/invitations/{id}/respond", tag: "Network", summary: "Accept or ignore an invitation", auth: true, requestBody: true, parameters: [pathParam("id", "Invitation ID")] },
  { method: "get", path: "/v1/messaging/conversations", tag: "Messaging", summary: "List conversations", auth: true },
  { method: "post", path: "/v1/messaging/conversations", tag: "Messaging", summary: "Start a new conversation", auth: true, status: "201", requestBody: true },
  { method: "get", path: "/v1/messaging/conversations/{urn}/messages", tag: "Messaging", summary: "List messages in a conversation", auth: true, parameters: [pathParam("urn", "Conversation URN")] },
  { method: "post", path: "/v1/messaging/conversations/{urn}/messages", tag: "Messaging", summary: "Send a message in a conversation", auth: true, status: "201", requestBody: true, parameters: [pathParam("urn", "Conversation URN")] },
  { method: "get", path: "/v1/messaging/conversations/{urn}/seen-receipts", tag: "Messaging", summary: "List seen receipts in a conversation", auth: true, parameters: [pathParam("urn", "Conversation URN")] },
  { method: "get", path: "/v1/messaging/counts", tag: "Messaging", summary: "Get messaging mailbox counts", auth: true },
  { method: "get", path: "/v1/messaging/settings", tag: "Messaging", summary: "Get messaging settings", auth: true },
  { method: "get", path: "/v1/messaging/away", tag: "Messaging", summary: "Get away / out-of-office status", auth: true },
  { method: "post", path: "/v1/messaging/presence", tag: "Messaging", summary: "Check member online presence statuses", auth: true, requestBody: true },
  { method: "post", path: "/v1/messaging/seen", tag: "Messaging", summary: "Mark all messages as seen", auth: true },
];

export function buildOpenApiSpec(options: OpenApiOptions = {}): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};

  for (const ep of ENDPOINTS) {
    const pathItem = (paths[ep.path] ??= {});
    const status = ep.status ?? "200";

    const op: Record<string, unknown> = {
      tags: [ep.tag],
      summary: ep.summary,
      responses: {
        [status]: ep.rawResponse
          ? { description: "OK" }
          : {
              description: "Success",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/Envelope" },
                },
              },
            },
        default: {
          description: "Error (RFC 9457 Problem Details)",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/Problem" },
            },
          },
        },
      },
    };

    if (ep.parameters && ep.parameters.length > 0) {
      op.parameters = ep.parameters;
    }

    if (ep.requestBody) {
      op.requestBody = {
        required: true,
        content: {
          "application/json": {
            schema: { type: "object", additionalProperties: true },
          },
        },
      };
    }

    if (ep.auth) {
      op.security = [{ BearerAuth: [] }];
    } else if (ep.optionalAuth) {
      op.security = [{}, { BearerAuth: [] }];
    }

    pathItem[ep.method] = op;
  }

  return {
    openapi: "3.1.0",
    info: {
      title: options.title ?? "link API",
      version: options.version ?? "1.0.0",
      description:
        "Deployment-agnostic, zero-browser RESTful v1 LinkedIn API gateway with stateless AES-256-GCM user sessions and HMAC-signed media relay.",
    },
    servers: [{ url: options.serverUrl ?? "/" }],
    paths,
    components: {
      securitySchemes: {
        BearerAuth: {
          type: "http",
          scheme: "bearer",
          description: "Stateless AES-256-GCM encrypted lk_tok_ bearer token or link_session cookie.",
        },
      },
      schemas: {
        Envelope: {
          type: "object",
          required: ["data", "meta"],
          properties: {
            data: {},
            meta: {
              type: "object",
              required: ["fetched_at"],
              properties: {
                cache: { type: "string", enum: ["hit", "miss", "stale", "bypass"] },
                fetched_at: { type: "string", format: "date-time" },
                duration_ms: { type: "number" },
              },
            },
          },
        },
        Problem: {
          type: "object",
          required: ["type", "title", "status", "code", "detail", "retryable"],
          properties: {
            type: { type: "string" },
            title: { type: "string" },
            status: { type: "integer" },
            code: { type: "string" },
            detail: { type: "string" },
            retryable: { type: "boolean" },
            login_url: { type: "string" },
            retry_after: { type: "integer" },
          },
        },
      },
    },
  };
}
