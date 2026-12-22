import { LinkError, toLinkError } from "../errors.js";
import type {
  HttpTransport,
  LoginCredentials,
  LoginResult,
  SiteAuthenticator,
  SiteCredentials,
  SiteOperation,
  SiteProvider,
} from "../site/contracts.js";
import type { PoolSession } from "../storage/types.js";
import type { PoolHealth, SessionPool } from "./session-pool.js";

const MAX_POOL_ATTEMPTS = 3;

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
  pool: SessionPool;
  authenticator: SiteAuthenticator;
  maxPoolAttempts?: number;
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

/**
 * Orchestrates site operations across the interchangeable SiteProvider,
 * HttpTransport, SessionPool, and SiteAuthenticator contracts.
 */
export class SiteExecutor {
  private readonly provider: SiteProvider;
  private readonly transport: HttpTransport;
  private readonly pool: SessionPool;
  private readonly authenticator: SiteAuthenticator;
  private readonly maxPoolAttempts: number;
  private readonly now: () => number;

  constructor(options: SiteExecutorOptions) {
    this.provider = options.provider;
    this.transport = options.transport;
    this.pool = options.pool;
    this.authenticator = options.authenticator;
    this.maxPoolAttempts = Math.max(1, options.maxPoolAttempts ?? MAX_POOL_ATTEMPTS);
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
          loginUrl: "/v1/auth/sessions",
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
    reqSpec: ReturnType<SiteOperation["buildRequest"]>,
    params: Record<string, unknown>,
    credentials: SiteCredentials | undefined,
    proxy: string | undefined,
    signal: AbortSignal | undefined,
    start: number,
  ): Promise<ExecuteResult> {
    const req = {
      ...reqSpec,
      ...(credentials ? { auth: credentials } : {}),
      ...(proxy ? { proxy } : {}),
    };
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
    reqSpec: ReturnType<SiteOperation["buildRequest"]>,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    start: number,
  ): Promise<ExecuteResult> {
    const triedIds: string[] = [];
    let lastError: LinkError | undefined;

    for (let attempt = 0; attempt < this.maxPoolAttempts; attempt++) {
      let lease;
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
      try {
        const creds = poolSessionToCredentials(lease.session);
        const res = await this.transport.send(
          {
            ...reqSpec,
            auth: creds,
            ...(lease.session.proxy ? { proxy: lease.session.proxy } : {}),
          },
          signal,
        );

        if (res.status === 429 || res.status === 999) {
          lease.release("rate_limited");
          released = true;
          triedIds.push(lease.session.id);
          lastError = new LinkError("rate_limited", `upstream returned status ${res.status}`);
          continue;
        }

        if (res.status === 401 || res.status === 403) {
          lease.release("auth_failed");
          released = true;
          triedIds.push(lease.session.id);
          lastError = new LinkError("auth_required", `upstream returned status ${res.status}`);
          continue;
        }

        try {
          const data = op.parseResponse(res, params, { baseUrl: this.provider.baseUrl });
          lease.release("ok");
          released = true;
          return {
            operation: op.name,
            data,
            durationMs: Math.max(0, this.now() - start),
          };
        } catch (parseErr) {
          const linkErr = toLinkError(parseErr);
          if (linkErr.code === "rate_limited") {
            lease.release("rate_limited");
          } else if (linkErr.code === "auth_required") {
            lease.release("auth_failed");
          } else {
            lease.release("ok");
          }
          released = true;
          throw linkErr;
        }
      } catch (err) {
        if (!released) {
          lease.release("error");
        }
        throw toLinkError(err);
      }
    }

    if (lastError) {
      throw lastError;
    }
    throw new LinkError("no_available_session", "no available session in pool");
  }
}
