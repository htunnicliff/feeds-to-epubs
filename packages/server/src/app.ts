import { Pipeline } from "./core/pipeline.ts";
import { Watchers } from "./core/watchers.ts";
import type { Resolver } from "./plugins/netguard.ts";
import { type Auth, isMachineRoute, isPublicAuthRoute } from "./auth/auth.ts";
import type { Db } from "./db/db.ts";
import { HttpError, json, text } from "./http/body.ts";
import { Router, type RequestInfo } from "./http/router.ts";
import { applySecurityHeaders, isSameOrigin, RateLimiter } from "./http/security.ts";
import { Repo } from "./core/repo.ts";
import { createMcpRoute } from "./mcp/server.ts";
import type { Logger } from "./log.ts";
import type { Registry } from "./plugins/registry.ts";
import type { SecretStore } from "./plugins/secrets.ts";
import type { WebAssets } from "./web/assets.ts";
import { registerPages } from "./web/pages.ts";

export interface AppDeps {
  db: Db;
  auth: Auth;
  log: Logger;
  publicUrl: URL;
  /** Signs next-edition links; the server's Better Auth secret is fine. */
  linkSecret: string;
  assets: WebAssets;
  registry: Registry;
  secrets: SecretStore;
  /** Where the database and stored EPUBs live. */
  dataDir: string;
  /** For tests: resolve plugin hosts without DNS. */
  resolver?: Resolver;
}

export interface App {
  fetch: (req: Request, info?: RequestInfo) => Promise<Response>;
  router: Router;
  pipeline: Pipeline;
  /** Source push channels; main.ts hands them to the scheduler. */
  watchers: Watchers;
}

/** True when the database answers a trivial query. */
export function dbHealthy(db: Db): boolean {
  try {
    return (db.prepare("SELECT 1 AS ok").get() as { ok: number }).ok === 1;
  } catch {
    return false;
  }
}

export function createApp(deps: AppDeps): App {
  const router = new Router();
  const secure = deps.publicUrl.protocol === "https:";

  router.get("/healthz", () =>
    dbHealthy(deps.db) ? json({ status: "ok" }) : json({ status: "unavailable" }, { status: 503 }),
  );

  // Better Auth: only allowlisted endpoints are reachable.
  for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"])
    router.add(method, "/api/auth/*", authRoute);
  async function authRoute({ req, url }: { req: Request; url: URL }): Promise<Response> {
    if (!isPublicAuthRoute(req.method, url.pathname)) return text("Not found", 404);
    return deps.auth.handler(req);
  }

  const repo = new Repo(deps.db);
  const pipeline = new Pipeline({ ...deps, repo });
  const watchers = new Watchers({
    repo,
    registry: deps.registry,
    pipeline,
    log: deps.log.child({ component: "watchers" }),
  });
  registerPages(router, { ...deps, limiter: new RateLimiter(), repo, pipeline, watchers });

  // Claude connector (MCP). OAuth discovery documents live at the root
  // (RFC 8414 / RFC 9728); Better Auth serves them from its request hook.
  router.get("/.well-known/*", ({ req }) => deps.auth.handler(req));
  const mcp = createMcpRoute({
    auth: deps.auth,
    db: deps.db,
    repo,
    pipeline,
    registry: deps.registry,
    publicUrl: deps.publicUrl,
    log: deps.log.child({ component: "mcp" }),
  });
  router.post("/mcp", ({ req }) => mcp(req));

  async function handle(req: Request, info: RequestInfo): Promise<Response> {
    const url = new URL(req.url);
    const match = router.match(req.method, url.pathname);
    if (!match) return text("Not found", 404);
    if ("allowed" in match) {
      const res = text("Method not allowed", 405);
      res.headers.set("allow", match.allowed.join(", "));
      return res;
    }
    // Every state-changing request must come from our own pages. Better Auth
    // checks this too; doing it here also covers the app's own routes.
    // OAuth token calls and MCP requests come from other servers and carry
    // no cookies (see MACHINE_ROUTES).
    if (!isSameOrigin(req, deps.publicUrl.origin) && !isMachineRoute(req.method, url.pathname))
      return text("Cross-origin request blocked", 403);
    try {
      return await match.handler({ req, url, params: match.params, info, state: undefined });
    } catch (err) {
      if (err instanceof HttpError) return text(err.message, err.status);
      deps.log.error("request failed", { err, method: req.method, path: url.pathname });
      return text("Internal error", 500);
    }
  }

  return {
    router,
    pipeline,
    watchers,
    fetch: async (req, info = { ip: "unknown" }) => {
      const started = performance.now();
      const res = await handle(req, info);
      // Responses from fetch() can have immutable headers; copy when needed.
      const out = new Response(res.body, {
        status: res.status,
        statusText: res.statusText,
        headers: new Headers(res.headers),
      });
      applySecurityHeaders(out.headers, secure);
      const path = new URL(req.url).pathname;
      if (path !== "/healthz") {
        deps.log.info("request", {
          method: req.method,
          path,
          status: out.status,
          ms: Math.round(performance.now() - started),
          ip: info.ip,
        });
      }
      return out;
    },
  };
}
