import { createApp } from "../src/app.ts";
import { type AuthDeps, createAuth, migrateAuth } from "../src/auth/auth.ts";
import { openDb } from "../src/db/db.ts";
import { migrate } from "../src/db/migrate.ts";
import { type Logger, silentLogger } from "../src/log.ts";

export const ORIGIN = "https://feeds.example.com";
export const publicUrl = new URL(ORIGIN);
export const SECRET = "test-secret-0123456789-abcdefghijklmnopqrstuvwxyz";

/** A fully migrated in-memory app, as main.ts builds it. */
export async function makeTestApp(opts: { log?: Logger } = {}) {
  const db = openDb(":memory:");
  const log = opts.log ?? silentLogger;
  const authDeps: AuthDeps = { db, publicUrl, secret: SECRET, log };
  await migrateAuth(authDeps);
  migrate(db);
  const auth = createAuth(authDeps);
  const app = createApp({ db, auth, log, publicUrl });
  return { db, auth, app, authDeps };
}

export function get(path: string, headers: Record<string, string> = {}): Request {
  return new Request(new URL(path, ORIGIN), { headers });
}

export function post(path: string, body: unknown, headers: Record<string, string> = {}): Request {
  const isForm = body instanceof URLSearchParams;
  return new Request(new URL(path, ORIGIN), {
    method: "POST",
    body: isForm ? body.toString() : JSON.stringify(body),
    headers: {
      origin: ORIGIN,
      "content-type": isForm ? "application/x-www-form-urlencoded" : "application/json",
      ...headers,
    },
  });
}
