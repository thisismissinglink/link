import { LinkError, toLinkError } from "../errors.js";
import type {
  HttpTransport,
  LoginCredentials,
  LoginResult,
  SiteAuthenticator,
  SiteCredentials,
  SiteOperation,
  SiteProvider,
  SiteRequest,
  SiteResponse,
} from "../site/contracts.js";
import type { PoolSession } from "../storage/types.js";
import type {
  PoolHealth,
  SessionLease,
  SessionOutcome,
  SessionPoolLike,
} from "./session-pool.js";

const MAX_POOL_ATTEMPTS = 3;
const DEFAULT_LOGIN_URL = "/v1/auth/sessions";

export interface ExecuteInput {
  operation: string;
  params?: Record<string, unknown>;
  /** Explicit user credentials (bypasses pool for user/pool operations). */
  credentials?: SiteCredentials;
  /** Optional proxy associated with explicit user credentials. */
  proxy?: string;
  signal?: AbortSignal;
}

export interface ExecuteResult {
  operation: string;
  data: unknown;
  durationMs: number;
}

export interface SiteExecutorOptions {
  provider: SiteProvider;
  transport: HttpTransport;
  pool: SessionPoolLike;
  authenticator: SiteAuthenticator;
  maxPoolAttempts?: number;
  loginUrl?: string;
  now?: () => number;
}

function poolSessionToCredentials(session: PoolSession): SiteCredentials {
  const creds: SiteCredentials = {
    liAt: session.li_at,
    jsessionid: session.jsessionid,
  };
  if (session.bcookie) creds.bcookie = session.bcookie;
  if (session.bscookie) creds.bscookie = session.bscookie;
  if (session.user_agent) creds.userAgent = session.user_agent;
  return creds;
}

function buildAttemptRequest(
  reqSpec: SiteRequest,
  auth?: SiteCredentials,
  proxy?: string,
): SiteRequest {
  return {
    ...reqSpec,
    ...(reqSpec.headers ? { headers: { ...reqSpec.headers } } : {}),
    ...(reqSpec.query ? { query: { ...reqSpec.query } } : {}),
    ...(auth ? { auth } : {}),
    ...(proxy ? { proxy } : {}),
  };
}

/**
 * Orchestrates site operations across the interchangeable SiteProvider,
 * HttpTransport, SessionPoolLike, and SiteAuthenticator contracts.
 */
export class SiteExecutor {
  private readonly provider: SiteProvider;
  private readonly transport: HttpTransport;
  private readonly pool: SessionPoolLike;
  private readonly authenticator: SiteAuthenticator;
  private readonly maxPoolAttempts: number;
  private readonly loginUrl: string;
  private readonly now: () => number;

  constructor(options: SiteExecutorOptions) {
    this.provider = options.provider;
    this.transport = options.transport;
    this.pool = options.pool;
    this.authenticator = options.authenticator;
    this.maxPoolAttempts = Math.max(1, options.maxPoolAttempts ?? MAX_POOL_ATTEMPTS);
    this.loginUrl = options.loginUrl ?? DEFAULT_LOGIN_URL;
    this.now = options.now ?? (() => Date.now());
  }

  async execute(input: ExecuteInput): Promise<ExecuteResult> {
    const op = this.provider.getOperation(input.operation);
    if (!op) {
      throw new LinkError("unknown_operation", `unknown operation "${input.operation}"`);
    }

    const params = input.params ?? {};
    const ctx = { baseUrl: this.provider.baseUrl };
    const reqSpec = op.buildRequest(params, ctx);
    const start = this.now();

    if (op.auth === "none") {
      return this.executeSingle(op, reqSpec, params, undefined, undefined, input.signal, start);
    }

    if (op.auth === "user") {
      if (!input.credentials) {
        throw new LinkError("auth_required", "authentication is required", {
          status: 401,
          loginUrl: this.loginUrl,
        });
      }
      return this.executeSingle(
        op,
        reqSpec,
        params,
        input.credentials,
        input.proxy,
        input.signal,
        start,
      );
    }

    // op.auth === "pool": use caller's credentials if provided, otherwise lease from DB-backed pool
    if (input.credentials) {
      return this.executeSingle(
        op,
        reqSpec,
        params,
        input.credentials,
        input.proxy,
        input.signal,
        start,
      );
    }

    return this.executePooled(op, reqSpec, params, input.signal, start);
  }

  async login(input: LoginCredentials, signal?: AbortSignal): Promise<LoginResult> {
    return this.authenticator.login(input, signal);
  }

  async validateSession(
    credentials: SiteCredentials,
    proxy?: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return this.authenticator.validate(credentials, proxy, signal);
  }

  operations(): SiteOperation[] {
    return this.provider.listOperations();
  }

  poolHealth(): PoolHealth {
    return this.pool.health();
  }

  private async executeSingle(
    op: SiteOperation,
    reqSpec: SiteRequest,
    params: Record<string, unknown>,
    credentials: SiteCredentials | undefined,
    proxy: string | undefined,
    signal: AbortSignal | undefined,
    start: number,
  ): Promise<ExecuteResult> {
    const req = buildAttemptRequest(reqSpec, credentials, proxy);
    const res = await this.transport.send(req, signal);
    const data = op.parseResponse(res, params, { baseUrl: this.provider.baseUrl });
    return {
      operation: op.name,
      data,
      durationMs: Math.max(0, this.now() - start),
    };
  }

  private async executePooled(
    op: SiteOperation,
    reqSpec: SiteRequest,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    start: number,
  ): Promise<ExecuteResult> {
    const triedIds: string[] = [];
    let lastError: LinkError | undefined;

    for (let attempt = 0; attempt < this.maxPoolAttempts; attempt++) {
      if (signal?.aborted) {
        throw (
          lastError ??
          new LinkError("request_aborted", "request aborted", {
            status: 499,
            retryable: false,
            ...(signal.reason !== undefined ? { cause: signal.reason } : {}),
          })
        );
      }

      let lease: SessionLease;
      try {
        lease = await this.pool.acquire(triedIds);
      } catch (err) {
        const linkErr = toLinkError(err);
        if (linkErr.code === "no_available_session" && triedIds.length > 0 && lastError) {
          throw lastError;
        }
        throw linkErr;
      }

      let released = false;
      const releaseOnce = (outcome: SessionOutcome): void => {
        if (!released) {
          released = true;
          lease.release(outcome);
        }
      };

      try {
        const creds = poolSessionToCredentials(lease.session);
        const req = buildAttemptRequest(reqSpec, creds, lease.session.proxy);

        let res: SiteResponse;
        try {
          res = await this.transport.send(req, signal);
        } catch (sendErr) {
          const linkErr = toLinkError(sendErr);
          if (signal?.aborted || linkErr.code === "request_aborted") {
            releaseOnce("cancel");
            throw linkErr;
          }
          if (linkErr.code === "rate_limited") {
            releaseOnce("rate_limited");
            triedIds.push(lease.session.id);
            lastError = linkErr;
            continue;
          }
          if (linkErr.code === "auth_required") {
            releaseOnce("auth_failed");
            triedIds.push(lease.session.id);
            lastError = linkErr;
            continue;
          }
          releaseOnce("error");
          if (linkErr.retryable) {
            triedIds.push(lease.session.id);
            lastError = linkErr;
            continue;
          }
          throw linkErr;
        }

        if (res.status === 429 || res.status === 999) {
          releaseOnce("rate_limited");
          triedIds.push(lease.session.id);
          lastError = new LinkError("rate_limited", `upstream returned status ${res.status}`);
          continue;
        }

        if (res.status === 401 || res.status === 403) {
          releaseOnce("auth_failed");
          triedIds.push(lease.session.id);
          lastError = new LinkError("auth_required", `upstream returned status ${res.status}`);
          continue;
        }

        try {
          const data = op.parseResponse(res, params, { baseUrl: this.provider.baseUrl });
          releaseOnce("ok");
          return {
            operation: op.name,
            data,
            durationMs: Math.max(0, this.now() - start),
          };
        } catch (parseErr) {
          const linkErr = toLinkError(parseErr);
          if (signal?.aborted || linkErr.code === "request_aborted") {
            releaseOnce("cancel");
            throw linkErr;
          }
          if (linkErr.code === "rate_limited") {
            releaseOnce("rate_limited");
            triedIds.push(lease.session.id);
            lastError = linkErr;
            continue;
          }
          if (linkErr.code === "auth_required") {
            releaseOnce("auth_failed");
            triedIds.push(lease.session.id);
            lastError = linkErr;
            continue;
          }
          if (
            linkErr.code === "upstream_error" ||
            linkErr.code === "upstream_timeout" ||
            linkErr.code === "contract_violation"
          ) {
            releaseOnce("error");
            if (linkErr.retryable) {
              triedIds.push(lease.session.id);
              lastError = linkErr;
              continue;
            }
            throw linkErr;
          }
          releaseOnce("ok");
          throw linkErr;
        }
      } finally {
        if (!released) {
          lease.release("error");
        }
      }
    }

    if (lastError) {
      throw lastError;
    }
    throw new LinkError("no_available_session", "no available session in pool");
  }
}
