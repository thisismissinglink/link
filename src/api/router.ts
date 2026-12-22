import { LinkError } from "../errors.js";

export type RouteHandler = (
  request: Request,
  params: Record<string, string>,
  url: URL,
) => Promise<Response> | Response;

interface CompiledRoute {
  method: string;
  segments: string[];
  paramNames: string[];
  handler: RouteHandler;
}

export interface RouteMatch {
  handler: RouteHandler;
  params: Record<string, string>;
}

export interface RouteLookup {
  match?: RouteMatch;
  allowedMethods: string[];
}

function normalizePath(rawPath: string): string {
  if (!rawPath || rawPath === "/") return "/";
  const trimmed = rawPath.replace(/\/+$/, "");
  return trimmed === "" ? "/" : trimmed;
}

function splitSegments(path: string): string[] {
  if (path === "/") return [];
  return path.slice(1).split("/");
}

/**
 * Minimal, zero-dependency HTTP router supporting exact paths and `{param}`
 * path segments while distinguishing 404 Not Found from 405 Method Not Allowed.
 */
export class Router {
  private readonly exact = new Map<string, Map<string, RouteHandler>>();
  private readonly dynamic: CompiledRoute[] = [];

  on(method: string, pattern: string, handler: RouteHandler): this {
    const upperMethod = method.toUpperCase();
    const normalized = normalizePath(pattern);

    if (!normalized.includes("{")) {
      let methodMap = this.exact.get(normalized);
      if (!methodMap) {
        methodMap = new Map<string, RouteHandler>();
        this.exact.set(normalized, methodMap);
      }
      methodMap.set(upperMethod, handler);
      return this;
    }

    const segments = splitSegments(normalized);
    const paramNames: string[] = [];
    for (const seg of segments) {
      if (seg.startsWith("{") && seg.endsWith("}") && seg.length > 2) {
        paramNames.push(seg.slice(1, -1));
      }
    }
    this.dynamic.push({
      method: upperMethod,
      segments,
      paramNames,
      handler,
    });
    return this;
  }

  get(pattern: string, handler: RouteHandler): this {
    return this.on("GET", pattern, handler);
  }

  post(pattern: string, handler: RouteHandler): this {
    return this.on("POST", pattern, handler);
  }

  put(pattern: string, handler: RouteHandler): this {
    return this.on("PUT", pattern, handler);
  }

  patch(pattern: string, handler: RouteHandler): this {
    return this.on("PATCH", pattern, handler);
  }

  delete(pattern: string, handler: RouteHandler): this {
    return this.on("DELETE", pattern, handler);
  }

  lookup(method: string, rawPathname: string): RouteLookup {
    const upperMethod = method.toUpperCase();
    const pathname = normalizePath(rawPathname);
    const allowed = new Set<string>();

    const exactMethods = this.exact.get(pathname);
    if (exactMethods) {
      for (const m of exactMethods.keys()) {
        allowed.add(m);
      }
      const handler = exactMethods.get(upperMethod);
      if (handler) {
        return {
          match: { handler, params: {} },
          allowedMethods: Array.from(allowed),
        };
      }
    }

    const segments = splitSegments(pathname);
    let dynamicMatch: RouteMatch | undefined;

    for (const route of this.dynamic) {
      if (route.segments.length !== segments.length) continue;

      const params: Record<string, string> = {};
      let matched = true;

      for (let i = 0; i < route.segments.length; i++) {
        const patternSeg = route.segments[i] ?? "";
        const actualSeg = segments[i] ?? "";
        if (patternSeg.startsWith("{") && patternSeg.endsWith("}") && patternSeg.length > 2) {
          const name = patternSeg.slice(1, -1);
          try {
            params[name] = decodeURIComponent(actualSeg);
          } catch {
            throw new LinkError("invalid_request", `malformed path parameter "${name}"`, {
              status: 400,
            });
          }
        } else if (patternSeg !== actualSeg) {
          matched = false;
          break;
        }
      }

      if (!matched) continue;

      allowed.add(route.method);
      if (!dynamicMatch && route.method === upperMethod) {
        dynamicMatch = { handler: route.handler, params };
      }
    }

    if (dynamicMatch) {
      return {
        match: dynamicMatch,
        allowedMethods: Array.from(allowed),
      };
    }

    return {
      allowedMethods: Array.from(allowed),
    };
  }
}
