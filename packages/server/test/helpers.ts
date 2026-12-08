import { randomBytes } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/app.ts";
import { Repo } from "../src/core/repo.ts";
import { createRegistry } from "../src/plugins/registry.ts";
import { SecretStore } from "../src/plugins/secrets.ts";
import type { AnyPlugin } from "../src/plugins/types.ts";
import { fakePlugins } from "./fixtures/plugins.ts";
import { type AuthDeps, createAuth, migrateAuth } from "../src/auth/auth.ts";
import { openDb } from "../src/db/db.ts";
import { migrate } from "../src/db/migrate.ts";
import { type Logger, silentLogger } from "../src/log.ts";
import { staticAssets } from "../src/web/assets.ts";
import type { CookieJar, VirtualAuthenticator } from "./webauthn.ts";

export const ORIGIN = "https://feeds.example.com";
export const publicUrl = new URL(ORIGIN);
export const SECRET = "test-secret-0123456789-abcdefghijklmnopqrstuvwxyz";

/** A fully migrated in-memory app, as main.ts builds it. */
export async function makeTestApp(opts: { log?: Logger; plugins?: readonly AnyPlugin[] } = {}) {
  const db = openDb(":memory:");
  const dataDir = await mkdtemp(join(tmpdir(), "f2e-data-"));
  const log = opts.log ?? silentLogger;
  const authDeps: AuthDeps = { db, publicUrl, secret: SECRET, log };
  await migrateAuth(authDeps);
  migrate(db);
  const auth = createAuth(authDeps);
  const registry = createRegistry(opts.plugins ?? fakePlugins);
  const secrets = new SecretStore(db, [randomBytes(32)]);
  const app = createApp({
    db,
    auth,
    log,
    publicUrl,
    linkSecret: SECRET,
    assets: staticAssets(["/assets/app-test.js"], ["/assets/app-test.css"]),
    registry,
    secrets,
    dataDir,
  });
  return { db, auth, app, authDeps, registry, secrets, repo: new Repo(db), dataDir };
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

type TestApp = Awaited<ReturnType<typeof makeTestApp>>["app"];

/** Run a passkey registration ceremony through the HTTP API. */
export async function registerPasskey(
  app: TestApp,
  authenticator: VirtualAuthenticator,
  jar: CookieJar,
  opts: { context?: unknown; uv?: boolean; origin?: string; createSession?: boolean } = {},
) {
  const query =
    opts.context === undefined
      ? ""
      : `?context=${encodeURIComponent(typeof opts.context === "string" ? opts.context : JSON.stringify(opts.context))}`;
  const optionsRes = await app.fetch(
    get(`/api/auth/passkey/generate-register-options${query}`, { cookie: jar.header() }),
  );
  jar.store(optionsRes);
  if (optionsRes.status !== 200)
    return {
      status: optionsRes.status,
      body: await optionsRes.json().catch(() => null),
      stage: "options" as const,
    };
  const options = (await optionsRes.json()) as {
    challenge: string;
    rp: { id?: string };
    user: { id: string };
  };
  const response = authenticator.create(options, { uv: opts.uv, origin: opts.origin });
  const verifyRes = await app.fetch(
    post(
      "/api/auth/passkey/verify-registration",
      { response, createSession: opts.createSession ?? true },
      { cookie: jar.header() },
    ),
  );
  jar.store(verifyRes);
  return {
    status: verifyRes.status,
    body: await verifyRes.json().catch(() => null),
    stage: "verify" as const,
  };
}

/** Run a passkey sign-in ceremony through the HTTP API. */
export async function signInWithPasskey(
  app: TestApp,
  authenticator: VirtualAuthenticator,
  jar: CookieJar,
  extraBody: Record<string, unknown> = {},
) {
  const optionsRes = await app.fetch(
    get("/api/auth/passkey/generate-authenticate-options", { cookie: jar.header() }),
  );
  jar.store(optionsRes);
  const options = (await optionsRes.json()) as { challenge: string };
  const res = await app.fetch(
    post(
      "/api/auth/passkey/verify-authentication",
      { response: authenticator.get(options), ...extraBody },
      { cookie: jar.header() },
    ),
  );
  jar.store(res);
  return { status: res.status, body: await res.json().catch(() => null) };
}
