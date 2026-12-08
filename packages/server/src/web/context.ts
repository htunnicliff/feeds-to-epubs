import type { Watchers } from "../core/watchers.ts";
import type { Pipeline } from "../core/pipeline.ts";
import type { Auth } from "../auth/auth.ts";
import type { Db } from "../db/db.ts";
import type { Repo } from "../core/repo.ts";
import { redirect } from "../http/body.ts";
import type { RateLimiter } from "../http/security.ts";
import type { Registry } from "../plugins/registry.ts";
import type { SecretStore } from "../plugins/secrets.ts";
import type { WebAssets } from "./assets.ts";

export interface PagesDeps {
  db: Db;
  auth: Auth;
  publicUrl: URL;
  /** Signs next-edition links (see core/nextlink.ts). */
  linkSecret: string;
  assets: WebAssets;
  limiter: RateLimiter;
  registry: Registry;
  repo: Repo;
  secrets: SecretStore;
  dataDir: string;
  pipeline: Pipeline;
  watchers: Watchers;
}

export async function currentSession(auth: Auth, req: Request) {
  return auth.api.getSession({ headers: req.headers });
}

export type Session = NonNullable<Awaited<ReturnType<typeof currentSession>>>;

/** The signed-in session, or a redirect to sign-in that returns here. */
export async function requireSession(
  auth: Auth,
  req: Request,
  url: URL,
): Promise<Session | Response> {
  const session = await currentSession(auth, req);
  if (session) return session;
  return redirect(`/sign-in?next=${encodeURIComponent(url.pathname + url.search)}`);
}
