import type { Auth } from "../auth/auth.ts";
import type { Db } from "../db/db.ts";
import type { WebAssets } from "./assets.ts";

export interface PagesDeps {
  db: Db;
  auth: Auth;
  assets: WebAssets;
}

export async function currentSession(auth: Auth, req: Request) {
  return auth.api.getSession({ headers: req.headers });
}
