import { LinkError } from "../errors.js";

export type RouteHandler = (
  request: Request,
  params: Record<string, string>,
  url: URL,
) => Promise<Response> | Response;

interface RouteEntry {
  handler: RouteHandler;
  paramNames: string[];
}

interface TrieNode {
  staticChildren: Map<string, TrieNode>;
  paramChild: TrieNode | null;
  handlers: Map<string, RouteEntry>;
}

interface MatchedLeaf {
  handlers: Map<string, RouteEntry>;
  capturedRawParams: string[];
}

export interface RouteMatch {
  handler: RouteHandler;
  params: Record<string, string>;
  isHeadFallback?: boolean;
}

export interface RouteLookup {
  match?: RouteMatch;
  allowedMethods: string[];
}

function createTrieNode(): TrieNode {
  return {
    staticChildren: new Map(),
    paramChild: null,
    handlers: new Map(),
  };
}

function normalizePath(rawPath: string): string {
  if (!rawPath) return "/";
  const collapsed = rawPath.replace(/\/{2,}/g, "/");
  const withLeading = collapsed.startsWith("/") ? collapsed : `/${collapsed}`;
  const trimmed = withLeading.replace(/\/+$/, "");
  return trimmed === "" ? "/" : trimmed;
}

function splitSegments(path: string): string[] {
  if (path === "/") return [];
  return path.slice(1).split("/");
}

function parseParamName(segment: string): string | null {
  if (segment.startsWith("{") && segment.endsWith("}") && segment.length > 2) {
    return segment.slice(1, -1);
  }
  if (segment.startsWith(":") && segment.length > 1) {
    return segment.slice(1);
  }
  return null;
}

function safeDecodeSegment(segment: string): string | null {
  if (!segment.includes("%")) return segment;
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

function decodeParams(paramNames: string[], rawValues: string[]): Record<string, string> {
  const params: Record<string, string> = {};
  for (let i = 0; i < paramNames.length; i++) {
    const name = paramNames[i]!;
    const raw = rawValues[i] ?? "";
    try {
      params[name] = decodeURIComponent(raw);
    } catch {
      throw new LinkError("invalid_request", "invalid percent-encoding in path parameter", {
        status: 400,
      });
    }
  }
  return params;
}

function collectMatchingLeaves(
  node: TrieNode,
  segments: string[],
  depth: number,
  capturedRawParams: string[],
  out: MatchedLeaf[],
): void {
  if (depth === segments.length) {
    if (node.handlers.size > 0) {
      out.push({
        handlers: node.handlers,
        capturedRawParams: capturedRawParams.slice(),
      });
    }
    return;
  }

  const rawSegment = segments[depth]!;
  const decodedStatic = safeDecodeSegment(rawSegment);
  if (decodedStatic !== null) {
    const staticChild = node.staticChildren.get(decodedStatic);
    if (staticChild) {
      collectMatchingLeaves(staticChild, segments, depth + 1, capturedRawParams, out);
    }
  }

  if (node.paramChild) {
    capturedRawParams.push(rawSegment);
    collectMatchingLeaves(node.paramChild, segments, depth + 1, capturedRawParams, out);
    capturedRawParams.pop();
  }
}

/**
 * Zero-dependency segment radix trie HTTP router supporting static paths,
 * `{param}` / `:param` segments, automatic `HEAD` fallback to `GET`, and
 * 404 vs. 405 Method Not Allowed detection across overlapping routes.
 */
export class Router {
  private readonly root: TrieNode = createTrieNode();

  on(method: string, pattern: string, handler: RouteHandler): this {
    const upperMethod = method.toUpperCase();
    const normalized = normalizePath(pattern);
    const segments = splitSegments(normalized);

    let node = this.root;
    const paramNames: string[] = [];

    for (const seg of segments) {
      const paramName = parseParamName(seg);
      if (paramName !== null) {
        paramNames.push(paramName);
        if (!node.paramChild) {
          node.paramChild = createTrieNode();
        }
        node = node.paramChild;
      } else {
        const staticKey = safeDecodeSegment(seg) ?? seg;
        let child = node.staticChildren.get(staticKey);
        if (!child) {
          child = createTrieNode();
          node.staticChildren.set(staticKey, child);
        }
        node = child;
      }
    }

    node.handlers.set(upperMethod, { handler, paramNames });
    return this;
  }

  get(pattern: string, handler: RouteHandler): this {
    return this.on("GET", pattern, handler);
  }

  head(pattern: string, handler: RouteHandler): this {
    return this.on("HEAD", pattern, handler);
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
    const segments = splitSegments(pathname);

    const matchedLeaves: MatchedLeaf[] = [];
    collectMatchingLeaves(this.root, segments, 0, [], matchedLeaves);

    if (matchedLeaves.length === 0) {
      return { allowedMethods: [] };
    }

    const allowed = new Set<string>();
    for (const leaf of matchedLeaves) {
      for (const m of leaf.handlers.keys()) {
        allowed.add(m);
      }
    }
    if (allowed.has("GET")) {
      allowed.add("HEAD");
    }

    for (const leaf of matchedLeaves) {
      const direct = leaf.handlers.get(upperMethod);
      if (direct) {
        return {
          match: {
            handler: direct.handler,
            params: decodeParams(direct.paramNames, leaf.capturedRawParams),
          },
          allowedMethods: Array.from(allowed),
        };
      }
      if (upperMethod === "HEAD") {
        const getFallback = leaf.handlers.get("GET");
        if (getFallback) {
          return {
            match: {
              handler: getFallback.handler,
              params: decodeParams(getFallback.paramNames, leaf.capturedRawParams),
              isHeadFallback: true,
            },
            allowedMethods: Array.from(allowed),
          };
        }
      }
    }

    return {
      allowedMethods: Array.from(allowed),
    };
  }
}
