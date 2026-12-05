/** A small method + path router over web-standard Request/Response. */

export interface RequestInfo {
  /** Client IP (from CF-Connecting-IP when trusted, else the socket). */
  ip: string;
}

export interface RouteContext<S = unknown> {
  req: Request;
  url: URL;
  params: Record<string, string>;
  info: RequestInfo;
  state: S;
}

export type Handler<S = unknown> = (ctx: RouteContext<S>) => Response | Promise<Response>;

interface Route<S> {
  method: string;
  segments: string[];
  /** Trailing `*` matches the rest of the path (stored in params["*"]). */
  wildcard: boolean;
  handler: Handler<S>;
}

export class Router<S = unknown> {
  #routes: Route<S>[] = [];

  add(method: string, pattern: string, handler: Handler<S>): this {
    if (!pattern.startsWith("/")) throw new Error(`Route must start with "/": ${pattern}`);
    let segments = pattern.split("/").slice(1);
    const wildcard = segments.at(-1) === "*";
    if (wildcard) segments = segments.slice(0, -1);
    this.#routes.push({ method: method.toUpperCase(), segments, wildcard, handler });
    return this;
  }

  get(pattern: string, handler: Handler<S>): this {
    return this.add("GET", pattern, handler);
  }

  post(pattern: string, handler: Handler<S>): this {
    return this.add("POST", pattern, handler);
  }

  /**
   * Find a handler. Returns `{ allowed }` when the path exists under other
   * methods (for a 405), or null when nothing matches.
   */
  match(
    method: string,
    pathname: string,
  ): { handler: Handler<S>; params: Record<string, string> } | { allowed: string[] } | null {
    const parts = pathname.split("/").slice(1);
    const allowed = new Set<string>();
    for (const route of this.#routes) {
      const params = matchSegments(route, parts);
      if (!params) continue;
      if (route.method === method || (method === "HEAD" && route.method === "GET")) {
        return { handler: route.handler, params };
      }
      allowed.add(route.method);
    }
    return allowed.size > 0 ? { allowed: [...allowed] } : null;
  }
}

function matchSegments<S>(route: Route<S>, parts: string[]): Record<string, string> | null {
  if (
    route.wildcard ? parts.length < route.segments.length : parts.length !== route.segments.length
  )
    return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < route.segments.length; i++) {
    const seg = route.segments[i];
    const part = parts[i];
    if (seg.startsWith(":")) {
      if (part === "") return null;
      try {
        params[seg.slice(1)] = decodeURIComponent(part);
      } catch {
        return null;
      }
    } else if (seg !== part) {
      return null;
    }
  }
  if (route.wildcard) params["*"] = parts.slice(route.segments.length).join("/");
  return params;
}
