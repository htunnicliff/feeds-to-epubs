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

/** Create a user and a session for it; returns the Cookie header to send. */
export async function signInAs(
  auth: Awaited<ReturnType<typeof makeTestApp>>["auth"],
  user: { email: string; name?: string; role?: "user" | "admin" },
) {
  const { makeSignature } = await import("better-auth/crypto");
  const ctx = await auth.$context;
  const created = await ctx.internalAdapter.createUser(
    {
      email: user.email,
      name: user.name ?? user.email,
      emailVerified: false,
      role: user.role ?? "user",
    },
    { method: "test" },
  );
  const session = await ctx.internalAdapter.createSession(created.id);
  const signed = `${session.token}.${await makeSignature(session.token, SECRET)}`;
  return {
    user: created,
    session,
    cookie: `__Secure-f2e.session_token=${encodeURIComponent(signed)}`,
  };
}
