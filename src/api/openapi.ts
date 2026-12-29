export interface OpenApiOptions {
  title?: string;
  version?: string;
  serverUrl?: string;
}

type JsonSchema = Record<string, unknown>;

interface RequestBodyDef {
  schemaRef: string;
  required?: boolean;
  description?: string;
}

interface EndpointDef {
  operationId: string;
  method: "get" | "post" | "delete";
  path: string;
  tag: string;
  summary: string;
  description?: string;
  auth?: boolean;
  optionalAuth?: boolean;
  cacheable?: boolean;
  status?: string;
  parameters?: Array<Record<string, unknown>>;
  requestBody?: RequestBodyDef;
  rawContent?: Record<string, unknown>;
}

const DEFAULT_API_VERSION = "1.2.0";

const AUTH_SECURITY = [{ BearerAuth: [] }, { CookieAuth: [] }];
const OPTIONAL_AUTH_SECURITY = [{}, { BearerAuth: [] }, { CookieAuth: [] }];

const PROFILE_SECTIONS = [
  "experience",
  "education",
  "skills",
  "certifications",
  "projects",
  "languages",
  "volunteering",
  "publications",
  "honors",
  "courses",
  "organizations",
  "patents",
  "test-scores",
  "recommendations",
] as const;

const SEARCH_VERTICALS = [
  "people",
  "companies",
  "posts",
  "schools",
  "groups",
  "events",
  "all",
] as const;

const REACTION_TYPES = [
  "like",
  "praise",
  "celebrate",
  "empathy",
  "love",
  "interest",
  "insightful",
  "appreciation",
  "support",
  "entertainment",
  "funny",
] as const;

function pathParam(name: string, description: string, schema: JsonSchema = { type: "string" }): Record<string, unknown> {
  return {
    name,
    in: "path",
    required: true,
    description,
    schema,
  };
}

function queryParam(
  name: string,
  description: string,
  schema: JsonSchema | string = "string",
  required = false,
): Record<string, unknown> {
  return {
    name,
    in: "query",
    required,
    description,
    schema: typeof schema === "string" ? { type: schema } : schema,
  };
}

function paginationParams(defaultCount: number, maxCount: number, maxStart = 1000): Array<Record<string, unknown>> {
  return [
    queryParam("count", `Maximum items to return (1..${maxCount})`, {
      type: "integer",
      minimum: 1,
      maximum: maxCount,
      default: defaultCount,
    }),
    queryParam("start", `Pagination start offset (0..${maxStart})`, {
      type: "integer",
      minimum: 0,
      maximum: maxStart,
      default: 0,
    }),
  ];
}

function ifNoneMatchParam(): Record<string, unknown> {
  return {
    name: "If-None-Match",
    in: "header",
    required: false,
    description: "Optional ETag value from a previous response for conditional 304 Not Modified revalidation.",
    schema: { type: "string" },
  };
}

function binaryResponseContent(mimeTypes: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const mime of mimeTypes) {
    out[mime] = { schema: { type: "string", format: "binary" } };
  }
  return out;
}

const REQUEST_BODY_SCHEMAS: Record<string, JsonSchema> = {
  AuthLoginRequest: {
    type: "object",
    description: "Credentials for browserless LinkedIn authentication.",
    required: ["password"],
    anyOf: [{ required: ["username"] }, { required: ["email"] }],
    properties: {
      username: { type: "string", description: "LinkedIn account email or username." },
      email: { type: "string", format: "email", description: "LinkedIn account email (alias for username)." },
      password: { type: "string", format: "password", description: "LinkedIn account password." },
      ttl_seconds: { type: "integer", minimum: 1, description: "Requested session token TTL in seconds." },
      proxy: { type: "string", format: "uri", description: "Optional HTTP/HTTPS/SOCKS proxy URL." },
      user_agent: { type: "string", description: "Optional User-Agent header override." },
    },
  },
  CreateSessionRequest: {
    type: "object",
    description: "Create a stateless encrypted session from LinkedIn cookies or username/password credentials.",
    anyOf: [
      { required: ["li_at", "jsessionid"] },
      { required: ["username", "password"] },
      { required: ["email", "password"] },
    ],
    properties: {
      li_at: { type: "string", description: "LinkedIn li_at session cookie." },
      jsessionid: { type: "string", description: "LinkedIn JSESSIONID cookie / CSRF token." },
      bcookie: { type: "string", description: "Optional LinkedIn bcookie." },
      bscookie: { type: "string", description: "Optional LinkedIn bscookie." },
      username: { type: "string", description: "LinkedIn account email or username." },
      email: { type: "string", format: "email", description: "LinkedIn account email (alias for username)." },
      password: { type: "string", format: "password", description: "LinkedIn account password." },
      ttl_seconds: { type: "integer", minimum: 1, description: "Requested session token TTL in seconds." },
      proxy: { type: "string", format: "uri", description: "Optional HTTP/HTTPS/SOCKS proxy URL." },
      user_agent: { type: "string", description: "Optional User-Agent header override." },
    },
  },
  CreatePostRequest: {
    type: "object",
    required: ["text"],
    properties: {
      text: { type: "string", minLength: 1, maxLength: 3000, description: "Post commentary text." },
      visibility: {
        type: "string",
        enum: ["anyone", "connections"],
        default: "anyone",
        description: "Audience visibility scope.",
      },
    },
  },
  CreateCommentRequest: {
    type: "object",
    required: ["text"],
    properties: {
      text: { type: "string", minLength: 1, maxLength: 1250, description: "Comment text." },
    },
  },
  ReactToPostRequest: {
    type: "object",
    properties: {
      reaction_type: {
        type: "string",
        enum: [...REACTION_TYPES],
        default: "like",
        description: "Reaction type to apply to the post.",
      },
      type: {
        type: "string",
        enum: [...REACTION_TYPES],
        default: "like",
        description: "Alias for reaction_type.",
      },
    },
  },
  SendInvitationRequest: {
    type: "object",
    required: ["profile_urn"],
    properties: {
      profile_urn: {
        type: "string",
        pattern: "^urn:li:fsd_profile:",
        description: "Target member profile URN (urn:li:fsd_profile:...).",
      },
      message: {
        type: "string",
        maxLength: 300,
        description: "Optional personalized invitation note.",
      },
    },
  },
  RespondInvitationRequest: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["accept", "ignore"],
        default: "accept",
        description: "Whether to accept or ignore the invitation.",
      },
      shared_secret: {
        type: "string",
        maxLength: 200,
        description: "Optional invitation shared secret.",
      },
    },
  },
  CreateConversationRequest: {
    type: "object",
    required: ["recipients"],
    anyOf: [{ required: ["text"] }, { required: ["body"] }],
    properties: {
      recipients: {
        type: "array",
        minItems: 1,
        items: { type: "string", pattern: "^urn:li:fsd_profile:" },
        description: "Recipient member profile URNs (urn:li:fsd_profile:...).",
      },
      text: { type: "string", minLength: 1, maxLength: 8000, description: "Initial message text." },
      body: { type: "string", minLength: 1, maxLength: 8000, description: "Initial message body (alias for text)." },
      subject: { type: "string", description: "Optional conversation subject." },
    },
  },
  SendMessageRequest: {
    type: "object",
    anyOf: [{ required: ["text"] }, { required: ["body"] }],
    properties: {
      text: { type: "string", minLength: 1, maxLength: 8000, description: "Message text." },
      body: { type: "string", minLength: 1, maxLength: 8000, description: "Message body (alias for text)." },
    },
  },
  MessagingPresenceRequest: {
    type: "object",
    required: ["profile_urns"],
    properties: {
      profile_urns: {
        type: "array",
        minItems: 1,
        maxItems: 50,
        items: { type: "string", pattern: "^urn:li:fsd_profile:" },
        description: "1 to 50 member profile URNs to inspect online presence for.",
      },
    },
  },
  MarkSeenRequest: {
    type: "object",
    description: "Optional empty payload for marking all messages as seen.",
    additionalProperties: true,
  },
};

const ENDPOINTS: EndpointDef[] = [
  // System
  {
    operationId: "healthCheck",
    method: "get",
    path: "/healthz",
    tag: "System",
    summary: "Health check",
    rawContent: {
      "application/json": {
        schema: {
          type: "object",
          required: ["ok", "service", "version"],
          properties: {
            ok: { type: "boolean" },
            service: { type: "string" },
            version: { type: "string" },
          },
        },
      },
    },
  },
  {
    operationId: "getStatus",
    method: "get",
    path: "/v1/status",
    tag: "System",
    summary: "Pool, cache, and operation status",
  },
  {
    operationId: "getOpenApiSpec",
    method: "get",
    path: "/v1/openapi.json",
    tag: "System",
    summary: "OpenAPI 3.1.0 specification",
    rawContent: {
      "application/json": {
        schema: {
          type: "object",
          required: ["openapi", "info", "paths"],
          properties: {
            openapi: { type: "string", example: "3.1.0" },
            info: { type: "object" },
            servers: { type: "array", items: { type: "object" } },
            paths: { type: "object" },
            components: { type: "object" },
          },
        },
      },
    },
  },
  {
    operationId: "relayMedia",
    method: "get",
    path: "/v1/media",
    tag: "System",
    summary: "Fetch signed proxied media bytes",
    rawContent: binaryResponseContent(["image/*", "video/*", "application/pdf", "application/octet-stream"]),
    parameters: [
      queryParam("url", "Target media URL", { type: "string", format: "uri" }, true),
      queryParam("exp", "Expiration epoch seconds", "integer", true),
      queryParam("sig", "HMAC-SHA256 base64url signature", "string", true),
    ],
  },

  // Auth & Account
  {
    operationId: "authLogin",
    method: "post",
    path: "/v1/auth/login",
    tag: "Auth",
    summary: "Browserless username/password login",
    status: "201",
    requestBody: { schemaRef: "AuthLoginRequest", required: true },
  },
  {
    operationId: "createSession",
    method: "post",
    path: "/v1/auth/sessions",
    tag: "Auth",
    summary: "Create session from cookies or credentials",
    status: "201",
    requestBody: { schemaRef: "CreateSessionRequest", required: true },
  },
  {
    operationId: "getSession",
    method: "get",
    path: "/v1/auth/session",
    tag: "Auth",
    summary: "Inspect current session",
    auth: true,
  },
  {
    operationId: "revokeSession",
    method: "delete",
    path: "/v1/auth/session",
    tag: "Auth",
    summary: "Revoke current session and clear cookie",
    auth: true,
  },
  {
    operationId: "getMe",
    method: "get",
    path: "/v1/me",
    tag: "Account",
    summary: "Authenticated member profile",
    auth: true,
  },
  {
    operationId: "getMySettings",
    method: "get",
    path: "/v1/me/settings",
    tag: "Account",
    summary: "Authenticated account settings",
    auth: true,
  },
  {
    operationId: "getMyAlerts",
    method: "get",
    path: "/v1/me/alerts",
    tag: "Account",
    summary: "Authenticated global account alerts",
    auth: true,
  },

  // Profiles
  {
    operationId: "getProfile",
    method: "get",
    path: "/v1/profiles/{slug}",
    tag: "Profiles",
    summary: "Fetch member profile with optional parallel includes",
    optionalAuth: true,
    cacheable: true,
    parameters: [
      pathParam("slug", "Member public identifier slug or urn:li:fsd_profile: URN"),
      queryParam("include", "Comma-separated sections: contact,network,skills,posts"),
    ],
  },
  {
    operationId: "getProfileSection",
    method: "get",
    path: "/v1/profiles/{slug}/sections/{section}",
    tag: "Profiles",
    summary: "Fetch a member profile section",
    optionalAuth: true,
    cacheable: true,
    parameters: [
      pathParam("slug", "Member slug"),
      pathParam("section", "Profile section name", { type: "string", enum: [...PROFILE_SECTIONS] }),
    ],
  },
  {
    operationId: "getProfileContact",
    method: "get",
    path: "/v1/profiles/{slug}/contact",
    tag: "Profiles",
    summary: "Fetch member contact info",
    optionalAuth: true,
    cacheable: true,
    parameters: [pathParam("slug", "Member slug")],
  },
  {
    operationId: "getProfileNetwork",
    method: "get",
    path: "/v1/profiles/{slug}/network",
    tag: "Profiles",
    summary: "Fetch member network info",
    optionalAuth: true,
    cacheable: true,
    parameters: [pathParam("slug", "Member slug")],
  },
  {
    operationId: "listProfileSkills",
    method: "get",
    path: "/v1/profiles/{slug}/skills",
    tag: "Profiles",
    summary: "List member skills",
    optionalAuth: true,
    cacheable: true,
    parameters: [pathParam("slug", "Member slug"), ...paginationParams(50, 100)],
  },
  {
    operationId: "listProfilePosts",
    method: "get",
    path: "/v1/profiles/{slug}/posts",
    tag: "Profiles",
    summary: "List member posts",
    optionalAuth: true,
    cacheable: true,
    parameters: [pathParam("slug", "Member slug"), ...paginationParams(10, 30)],
  },
  {
    operationId: "followProfile",
    method: "post",
    path: "/v1/profiles/{urn}/follow",
    tag: "Profiles",
    summary: "Follow a profile",
    auth: true,
    parameters: [pathParam("urn", "Profile URN")],
  },
  {
    operationId: "unfollowProfile",
    method: "delete",
    path: "/v1/profiles/{urn}/follow",
    tag: "Profiles",
    summary: "Unfollow a profile",
    auth: true,
    parameters: [pathParam("urn", "Profile URN")],
  },

  // Companies & Schools
  {
    operationId: "getCompany",
    method: "get",
    path: "/v1/companies/{slug}",
    tag: "Companies",
    summary: "Fetch company profile",
    optionalAuth: true,
    cacheable: true,
    parameters: [pathParam("slug", "Company slug")],
  },
  {
    operationId: "listCompanyJobs",
    method: "get",
    path: "/v1/companies/{id}/jobs",
    tag: "Companies",
    summary: "List company jobs",
    optionalAuth: true,
    cacheable: true,
    parameters: [pathParam("id", "Company ID"), ...paginationParams(25, 50)],
  },
  {
    operationId: "listCompanyPeople",
    method: "get",
    path: "/v1/companies/{id}/people",
    tag: "Companies",
    summary: "List company people",
    optionalAuth: true,
    cacheable: true,
    parameters: [
      pathParam("id", "Company ID"),
      queryParam("q", "Optional keyword filter"),
      ...paginationParams(10, 50),
    ],
  },
  {
    operationId: "listCompanyPosts",
    method: "get",
    path: "/v1/companies/{slug}/posts",
    tag: "Companies",
    summary: "List company posts",
    optionalAuth: true,
    cacheable: true,
    parameters: [pathParam("slug", "Company slug"), ...paginationParams(10, 30)],
  },
  {
    operationId: "followCompany",
    method: "post",
    path: "/v1/companies/{id}/follow",
    tag: "Companies",
    summary: "Follow a company",
    auth: true,
    parameters: [pathParam("id", "Company ID")],
  },
  {
    operationId: "unfollowCompany",
    method: "delete",
    path: "/v1/companies/{id}/follow",
    tag: "Companies",
    summary: "Unfollow a company",
    auth: true,
    parameters: [pathParam("id", "Company ID")],
  },
  {
    operationId: "getSchool",
    method: "get",
    path: "/v1/schools/{slug}",
    tag: "Schools",
    summary: "Fetch school profile",
    optionalAuth: true,
    cacheable: true,
    parameters: [pathParam("slug", "School slug")],
  },

  // Jobs
  {
    operationId: "searchJobs",
    method: "get",
    path: "/v1/jobs",
    tag: "Jobs",
    summary: "Search public job listings",
    optionalAuth: true,
    cacheable: true,
    parameters: [
      queryParam("q", "Search query"),
      queryParam("location", "Location text"),
      queryParam("geo_id", "Numeric LinkedIn geo ID"),
      queryParam("workplace", "Workplace arrangement filter", {
        type: "string",
        enum: ["onsite", "remote", "hybrid"],
      }),
      queryParam("experience", "Experience level filter", {
        type: "string",
        enum: [
          "1",
          "2",
          "3",
          "4",
          "5",
          "6",
          "internship",
          "entry",
          "associate",
          "mid_senior",
          "senior",
          "manager",
          "director",
          "executive",
        ],
      }),
      queryParam("employment_type", "Employment type filter", {
        type: "string",
        enum: [
          "f",
          "p",
          "c",
          "t",
          "i",
          "v",
          "o",
          "full_time",
          "part_time",
          "contract",
          "temporary",
          "internship",
          "volunteer",
          "other",
        ],
      }),
      queryParam("posted_within", "Recency filter", {
        type: "string",
        enum: ["24h", "week", "month"],
      }),
      queryParam("count", "Maximum items to return", { type: "integer", minimum: 1 }),
      queryParam("start", "Pagination start offset (0..975)", {
        type: "integer",
        minimum: 0,
        maximum: 975,
        default: 0,
      }),
    ],
  },
  {
    operationId: "listRecommendedJobs",
    method: "get",
    path: "/v1/jobs/recommended",
    tag: "Jobs",
    summary: "List recommended jobs",
    auth: true,
    parameters: paginationParams(20, 50),
  },
  {
    operationId: "listSavedJobs",
    method: "get",
    path: "/v1/jobs/saved",
    tag: "Jobs",
    summary: "List saved jobs",
    auth: true,
    parameters: paginationParams(20, 50),
  },
  {
    operationId: "listAppliedJobs",
    method: "get",
    path: "/v1/jobs/applied",
    tag: "Jobs",
    summary: "List applied jobs",
    auth: true,
    parameters: paginationParams(20, 50),
  },
  {
    operationId: "listTrackedJobs",
    method: "get",
    path: "/v1/jobs/tracker",
    tag: "Jobs",
    summary: "List tracked jobs by stage",
    auth: true,
    parameters: [
      queryParam("stage", "Job tracker stage", {
        type: "string",
        enum: ["saved", "applied", "interview", "archived"],
        default: "saved",
      }),
      ...paginationParams(20, 50),
    ],
  },
  {
    operationId: "getJobPreferences",
    method: "get",
    path: "/v1/jobs/preferences",
    tag: "Jobs",
    summary: "Fetch job preferences",
    auth: true,
  },
  {
    operationId: "autocompleteJobLocations",
    method: "get",
    path: "/v1/jobs/locations",
    tag: "Jobs",
    summary: "Autocomplete job locations",
    optionalAuth: true,
    cacheable: true,
    parameters: [queryParam("q", "Location query", "string", true)],
  },
  {
    operationId: "autocompleteJobCompanies",
    method: "get",
    path: "/v1/jobs/companies",
    tag: "Jobs",
    summary: "Autocomplete job companies",
    optionalAuth: true,
    cacheable: true,
    parameters: [queryParam("q", "Company query", "string", true)],
  },
  {
    operationId: "getJob",
    method: "get",
    path: "/v1/jobs/{id}",
    tag: "Jobs",
    summary: "Fetch job detail (falls back to guest detail)",
    optionalAuth: true,
    cacheable: true,
    parameters: [pathParam("id", "Job ID")],
  },
  {
    operationId: "saveJob",
    method: "post",
    path: "/v1/jobs/{id}/saved",
    tag: "Jobs",
    summary: "Save a job",
    auth: true,
    parameters: [pathParam("id", "Job ID")],
  },
  {
    operationId: "unsaveJob",
    method: "delete",
    path: "/v1/jobs/{id}/saved",
    tag: "Jobs",
    summary: "Unsave a job",
    auth: true,
    parameters: [pathParam("id", "Job ID")],
  },

  // Feed & Posts
  {
    operationId: "listFeed",
    method: "get",
    path: "/v1/feed",
    tag: "Feed",
    summary: "List home feed updates",
    auth: true,
    parameters: [
      ...paginationParams(20, 30),
      queryParam("sort", "Feed sort order", { type: "string", enum: ["top", "recent"], default: "top" }),
    ],
  },
  {
    operationId: "createPost",
    method: "post",
    path: "/v1/posts",
    tag: "Posts",
    summary: "Create a post",
    auth: true,
    status: "201",
    requestBody: { schemaRef: "CreatePostRequest", required: true },
  },
  {
    operationId: "getPost",
    method: "get",
    path: "/v1/posts/{id}",
    tag: "Posts",
    summary: "Fetch a post",
    optionalAuth: true,
    cacheable: true,
    parameters: [pathParam("id", "Post activity ID or URN")],
  },
  {
    operationId: "deletePost",
    method: "delete",
    path: "/v1/posts/{id}",
    tag: "Posts",
    summary: "Delete a post",
    auth: true,
    parameters: [pathParam("id", "Post activity ID or URN")],
  },
  {
    operationId: "listPostComments",
    method: "get",
    path: "/v1/posts/{id}/comments",
    tag: "Posts",
    summary: "List comments on a post",
    optionalAuth: true,
    cacheable: true,
    parameters: [pathParam("id", "Post activity ID or URN"), ...paginationParams(20, 50)],
  },
  {
    operationId: "createPostComment",
    method: "post",
    path: "/v1/posts/{id}/comments",
    tag: "Posts",
    summary: "Add a comment to a post",
    auth: true,
    status: "201",
    requestBody: { schemaRef: "CreateCommentRequest", required: true },
    parameters: [pathParam("id", "Post activity ID or URN")],
  },
  {
    operationId: "listPostReactions",
    method: "get",
    path: "/v1/posts/{id}/reactions",
    tag: "Posts",
    summary: "List reactions on a post",
    optionalAuth: true,
    cacheable: true,
    parameters: [pathParam("id", "Post activity ID or URN"), ...paginationParams(20, 50)],
  },
  {
    operationId: "reactToPost",
    method: "post",
    path: "/v1/posts/{id}/reactions",
    tag: "Posts",
    summary: "React to a post",
    auth: true,
    requestBody: { schemaRef: "ReactToPostRequest", required: false },
    parameters: [pathParam("id", "Post activity ID or URN")],
  },
  {
    operationId: "unreactToPost",
    method: "delete",
    path: "/v1/posts/{id}/reactions",
    tag: "Posts",
    summary: "Remove reaction from a post",
    auth: true,
    parameters: [pathParam("id", "Post activity ID or URN")],
  },

  // Search
  {
    operationId: "searchVertical",
    method: "get",
    path: "/v1/search/{vertical}",
    tag: "Search",
    summary: "Search across people, companies, posts, schools, groups, events, or all",
    optionalAuth: true,
    cacheable: true,
    parameters: [
      pathParam("vertical", "Search vertical", { type: "string", enum: [...SEARCH_VERTICALS] }),
      queryParam("q", "Search query", "string", true),
      ...paginationParams(10, 50),
      queryParam("current_company_id", "Filter people search by current company numeric ID"),
      queryParam("geo_id", "Filter people search by geographic location numeric ID"),
    ],
  },

  // Notifications, Network & Messaging
  {
    operationId: "listNotifications",
    method: "get",
    path: "/v1/notifications",
    tag: "Notifications",
    summary: "List notifications",
    auth: true,
    parameters: paginationParams(20, 50),
  },
  {
    operationId: "getNotificationsBadge",
    method: "get",
    path: "/v1/notifications/badge",
    tag: "Notifications",
    summary: "Get unread notifications badge count",
    auth: true,
  },
  {
    operationId: "markNotificationRead",
    method: "post",
    path: "/v1/notifications/{urn}/read",
    tag: "Notifications",
    summary: "Mark a notification read",
    auth: true,
    parameters: [pathParam("urn", "Notification URN")],
  },
  {
    operationId: "listConnections",
    method: "get",
    path: "/v1/network/connections",
    tag: "Network",
    summary: "List connections",
    auth: true,
    parameters: paginationParams(20, 50),
  },
  {
    operationId: "removeConnection",
    method: "delete",
    path: "/v1/network/connections/{urn}",
    tag: "Network",
    summary: "Remove a connection",
    auth: true,
    parameters: [pathParam("urn", "Profile URN")],
  },
  {
    operationId: "listInvitations",
    method: "get",
    path: "/v1/network/invitations",
    tag: "Network",
    summary: "List invitations",
    auth: true,
    parameters: [
      queryParam("direction", "Invitation direction", {
        type: "string",
        enum: ["received", "sent"],
        default: "received",
      }),
      ...paginationParams(20, 50),
    ],
  },
  {
    operationId: "sendInvitation",
    method: "post",
    path: "/v1/network/invitations",
    tag: "Network",
    summary: "Send connection invitation",
    auth: true,
    status: "201",
    requestBody: { schemaRef: "SendInvitationRequest", required: true },
  },
  {
    operationId: "respondToInvitation",
    method: "post",
    path: "/v1/network/invitations/{id}/respond",
    tag: "Network",
    summary: "Accept or ignore an invitation",
    auth: true,
    requestBody: { schemaRef: "RespondInvitationRequest", required: false },
    parameters: [pathParam("id", "Invitation ID")],
  },
  {
    operationId: "listConversations",
    method: "get",
    path: "/v1/messaging/conversations",
    tag: "Messaging",
    summary: "List conversations",
    auth: true,
  },
  {
    operationId: "createConversation",
    method: "post",
    path: "/v1/messaging/conversations",
    tag: "Messaging",
    summary: "Start a new conversation",
    auth: true,
    status: "201",
    requestBody: { schemaRef: "CreateConversationRequest", required: true },
  },
  {
    operationId: "listConversationMessages",
    method: "get",
    path: "/v1/messaging/conversations/{urn}/messages",
    tag: "Messaging",
    summary: "List messages in a conversation",
    auth: true,
    parameters: [pathParam("urn", "Conversation URN")],
  },
  {
    operationId: "sendConversationMessage",
    method: "post",
    path: "/v1/messaging/conversations/{urn}/messages",
    tag: "Messaging",
    summary: "Send a message in a conversation",
    auth: true,
    status: "201",
    requestBody: { schemaRef: "SendMessageRequest", required: true },
    parameters: [pathParam("urn", "Conversation URN")],
  },
  {
    operationId: "listSeenReceipts",
    method: "get",
    path: "/v1/messaging/conversations/{urn}/seen-receipts",
    tag: "Messaging",
    summary: "List seen receipts in a conversation",
    auth: true,
    parameters: [pathParam("urn", "Conversation URN")],
  },
  {
    operationId: "getMessagingCounts",
    method: "get",
    path: "/v1/messaging/counts",
    tag: "Messaging",
    summary: "Get messaging mailbox counts",
    auth: true,
  },
  {
    operationId: "getMessagingSettings",
    method: "get",
    path: "/v1/messaging/settings",
    tag: "Messaging",
    summary: "Get messaging settings",
    auth: true,
  },
  {
    operationId: "getMessagingAwayStatus",
    method: "get",
    path: "/v1/messaging/away",
    tag: "Messaging",
    summary: "Get away / out-of-office status",
    auth: true,
  },
  {
    operationId: "getMessagingPresence",
    method: "post",
    path: "/v1/messaging/presence",
    tag: "Messaging",
    summary: "Check member online presence statuses",
    auth: true,
    requestBody: { schemaRef: "MessagingPresenceRequest", required: true },
  },
  {
    operationId: "markAllMessagesSeen",
    method: "post",
    path: "/v1/messaging/seen",
    tag: "Messaging",
    summary: "Mark all messages as seen",
    auth: true,
    requestBody: { schemaRef: "MarkSeenRequest", required: false },
  },
];

/**
 * Build the OpenAPI 3.1.0 specification object for the link API gateway.
 */
export function buildOpenApiSpec(options?: OpenApiOptions): Record<string, unknown>;
export function buildOpenApiSpec(serverUrl?: string, version?: string): Record<string, unknown>;
export function buildOpenApiSpec(
  optionsOrServerUrl: OpenApiOptions | string = {},
  version?: string,
): Record<string, unknown> {
  const options: OpenApiOptions =
    typeof optionsOrServerUrl === "string"
      ? { serverUrl: optionsOrServerUrl, ...(version !== undefined ? { version } : {}) }
      : optionsOrServerUrl;

  const paths: Record<string, Record<string, unknown>> = {};

  for (const ep of ENDPOINTS) {
    const pathItem = (paths[ep.path] ??= {});
    const status = ep.status ?? "200";

    const responses: Record<string, unknown> = {
      [status]: ep.rawContent
        ? {
            description: "OK",
            content: ep.rawContent,
          }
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
    };

    if (ep.cacheable) {
      responses["304"] = {
        description: "Not Modified",
        headers: {
          ETag: { schema: { type: "string" } },
          "Cache-Control": { schema: { type: "string" } },
        },
      };
    }

    const op: Record<string, unknown> = {
      operationId: ep.operationId,
      tags: [ep.tag],
      summary: ep.summary,
      ...(ep.description ? { description: ep.description } : {}),
      responses,
    };

    const parameters = [...(ep.parameters ?? [])];
    if (ep.cacheable) {
      parameters.push(ifNoneMatchParam());
    }
    if (parameters.length > 0) {
      op.parameters = parameters;
    }

    if (ep.requestBody) {
      op.requestBody = {
        required: ep.requestBody.required ?? true,
        ...(ep.requestBody.description ? { description: ep.requestBody.description } : {}),
        content: {
          "application/json": {
            schema: { $ref: `#/components/schemas/${ep.requestBody.schemaRef}` },
          },
        },
      };
    }

    if (ep.auth) {
      op.security = AUTH_SECURITY;
    } else if (ep.optionalAuth) {
      op.security = OPTIONAL_AUTH_SECURITY;
    }

    pathItem[ep.method] = op;
  }

  return {
    openapi: "3.1.0",
    info: {
      title: options.title ?? "link API",
      version: options.version ?? version ?? DEFAULT_API_VERSION,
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
          description: "Stateless AES-256-GCM encrypted lk_tok_ bearer token.",
        },
        CookieAuth: {
          type: "apiKey",
          in: "cookie",
          name: "link_session",
          description: "HttpOnly session cookie carrying the encrypted lk_tok_ token.",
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
            retry_after: { type: "number" },
          },
        },
        ...REQUEST_BODY_SCHEMAS,
      },
    },
  };
}
