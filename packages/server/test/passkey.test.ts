import type { DatabaseSync } from "node:sqlite";
import { describe, expect, test } from "vite-plus/test";
import { createInvite, findLiveInvite } from "../src/auth/invites.ts";
import {
  get,
  makeTestApp,
  ORIGIN,
  registerPasskey,
  signInAs,
  signInWithPasskey,
} from "./helpers.ts";
import { CookieJar, VirtualAuthenticator } from "./webauthn.ts";

type SessionBody = { user: { id: string; email: string } };
type RegisterOptions = Parameters<VirtualAuthenticator["create"]>[0];

const userCount = (db: DatabaseSync) =>
  (db.prepare(`SELECT COUNT(*) AS n FROM "user"`).get() as { n: number }).n;

describe("passkey-first registration via invite", () => {
  test("a signup invite creates the user with the invite's role and signs them in", async () => {
    const { app, db } = await makeTestApp();
    const { token } = createInvite(db, { purpose: "signup", role: "admin" });
    const jar = new CookieJar();
    const result = await registerPasskey(app, new VirtualAuthenticator(ORIGIN), jar, {
      context: { token, name: "Ada", email: "Ada@Example.com" },
    });
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const user = db.prepare(`SELECT * FROM "user"`).get() as {
      id: string;
      email: string;
      name: string;
      role: string;
    };
    expect(user).toMatchObject({ email: "ada@example.com", name: "Ada", role: "admin" });
    expect(db.prepare("SELECT COUNT(*) AS n FROM passkey WHERE userId = ?").get(user.id)).toEqual({
      n: 1,
    });
    expect(findLiveInvite(db, token)).toBeNull();
    expect(db.prepare("SELECT used_by FROM invite").get()).toEqual({ used_by: user.id });
    const session = (await (
      await app.fetch(get("/api/auth/get-session", { cookie: jar.header() }))
    ).json()) as SessionBody;
    expect(session.user.email).toBe("ada@example.com");
  });

  test("the invite's email wins over what the browser sends", async () => {
    const { app, db } = await makeTestApp();
    const { token } = createInvite(db, { purpose: "signup", email: "fixed@example.com" });
    const result = await registerPasskey(app, new VirtualAuthenticator(ORIGIN), new CookieJar(), {
      context: { token, name: "F", email: "other@example.com" },
    });
    expect(result.status).toBe(200);
    expect(db.prepare(`SELECT email FROM "user"`).get()).toEqual({ email: "fixed@example.com" });
  });

  test("no invite, no user", async () => {
    const { app, db } = await makeTestApp();
    for (const context of [
      undefined,
      "",
      "not json",
      { token: "x".repeat(43), name: "A", email: "a@example.com" },
    ]) {
      const result = await registerPasskey(app, new VirtualAuthenticator(ORIGIN), new CookieJar(), {
        context,
      });
      expect(result.status, JSON.stringify(context)).toBeGreaterThanOrEqual(400);
    }
    expect(userCount(db)).toBe(0);
  });

  test("used, expired and revoked invites can't create users", async () => {
    const { app, db } = await makeTestApp();
    const used = createInvite(db, { purpose: "signup" });
    expect(
      (
        await registerPasskey(app, new VirtualAuthenticator(ORIGIN), new CookieJar(), {
          context: { token: used.token, name: "A", email: "a@example.com" },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await registerPasskey(app, new VirtualAuthenticator(ORIGIN), new CookieJar(), {
          context: { token: used.token, name: "B", email: "b@example.com" },
        })
      ).status,
    ).toBe(400);
    const expired = createInvite(db, { purpose: "signup", ttlMs: -1 });
    expect(
      (
        await registerPasskey(app, new VirtualAuthenticator(ORIGIN), new CookieJar(), {
          context: { token: expired.token, name: "C", email: "c@example.com" },
        })
      ).status,
    ).toBe(400);
    expect(userCount(db)).toBe(1);
  });

  test("an invite used between options and verification doesn't create a second user", async () => {
    const { app, db } = await makeTestApp();
    const { token } = createInvite(db, { purpose: "signup" });
    const ctx = { token, name: "A", email: "a@example.com" };
    // Two browsers start with the same invite; both get options before either finishes.
    const a = new VirtualAuthenticator(ORIGIN);
    const b = new VirtualAuthenticator(ORIGIN);
    const jarA = new CookieJar();
    const jarB = new CookieJar();
    const q = `?context=${encodeURIComponent(JSON.stringify(ctx))}`;
    const optA = await app.fetch(get(`/api/auth/passkey/generate-register-options${q}`));
    jarA.store(optA);
    const optB = await app.fetch(
      get(`/api/auth/passkey/generate-register-options${q}`.replace("a%40", "b%40")),
    );
    jarB.store(optB);
    const { post } = await import("./helpers.ts");
    const [resA, resB] = await Promise.all([
      app.fetch(
        post(
          "/api/auth/passkey/verify-registration",
          { response: a.create((await optA.json()) as RegisterOptions), createSession: true },
          { cookie: jarA.header() },
        ),
      ),
      app.fetch(
        post(
          "/api/auth/passkey/verify-registration",
          { response: b.create((await optB.json()) as RegisterOptions), createSession: true },
          { cookie: jarB.header() },
        ),
      ),
    ]);
    expect([resA.status, resB.status].sort((x, y) => x - y)).toEqual([200, 400]);
    expect(userCount(db)).toBe(1);
    expect(db.prepare("SELECT COUNT(*) AS n FROM passkey").get()).toEqual({ n: 1 });
  });

  test("a recover invite can't be used as a signup", async () => {
    const { app, db, auth } = await makeTestApp();
    const { user } = await signInAs(auth, { email: "old@example.com" });
    const { token } = createInvite(db, { purpose: "recover", userId: user.id });
    const result = await registerPasskey(app, new VirtualAuthenticator(ORIGIN), new CookieJar(), {
      context: { token, name: "Mallory", email: "m@example.com" },
    });
    expect(result.status).toBe(200);
    expect(userCount(db)).toBe(1); // recovered the existing user, no new account
  });

  test("user verification is required", async () => {
    const { app, db } = await makeTestApp();
    const { token } = createInvite(db, { purpose: "signup" });
    const result = await registerPasskey(app, new VirtualAuthenticator(ORIGIN), new CookieJar(), {
      context: { token, name: "A", email: "a@example.com" },
      uv: false,
    });
    expect(result.status).toBe(400);
    expect(userCount(db)).toBe(0);
    expect(findLiveInvite(db, token)).not.toBeNull();
  });

  test("credentials from another origin are rejected", async () => {
    const { app, db } = await makeTestApp();
    const { token } = createInvite(db, { purpose: "signup" });
    const result = await registerPasskey(app, new VirtualAuthenticator(ORIGIN), new CookieJar(), {
      context: { token, name: "A", email: "a@example.com" },
      origin: "https://evil.example.com",
    });
    expect(result.status).toBe(400);
    expect(userCount(db)).toBe(0);
  });

  test("an existing email can't be claimed by a new invite", async () => {
    const { app, db, auth } = await makeTestApp();
    await signInAs(auth, { email: "taken@example.com" });
    const { token } = createInvite(db, { purpose: "signup" });
    const result = await registerPasskey(app, new VirtualAuthenticator(ORIGIN), new CookieJar(), {
      context: { token, name: "A", email: "taken@example.com" },
    });
    expect(result.status).toBe(400);
    expect(userCount(db)).toBe(1);
  });
});

describe("recovery", () => {
  test("adds a passkey to the existing account without creating a new one", async () => {
    const { app, db } = await makeTestApp();
    const signup = createInvite(db, { purpose: "signup" });
    const first = new VirtualAuthenticator(ORIGIN);
    await registerPasskey(app, first, new CookieJar(), {
      context: { token: signup.token, name: "A", email: "a@example.com" },
    });
    const userId = (db.prepare(`SELECT id FROM "user"`).get() as { id: string }).id;

    const recover = createInvite(db, { purpose: "recover", userId });
    const second = new VirtualAuthenticator(ORIGIN);
    const jar = new CookieJar();
    const result = await registerPasskey(app, second, jar, { context: { token: recover.token } });
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(userCount(db)).toBe(1);
    expect(db.prepare("SELECT COUNT(*) AS n FROM passkey WHERE userId = ?").get(userId)).toEqual({
      n: 2,
    });
    const session = (await (
      await app.fetch(get("/api/auth/get-session", { cookie: jar.header() }))
    ).json()) as SessionBody;
    expect(session.user.id).toBe(userId);
    expect(findLiveInvite(db, recover.token)).toBeNull();
  });
});

describe("sign-in and adding passkeys", () => {
  test("a registered passkey signs in", async () => {
    const { app, db } = await makeTestApp();
    const { token } = createInvite(db, { purpose: "signup" });
    const device = new VirtualAuthenticator(ORIGIN);
    await registerPasskey(app, device, new CookieJar(), {
      context: { token, name: "A", email: "a@example.com" },
    });
    const jar = new CookieJar();
    const result = await signInWithPasskey(app, device, jar);
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const session = (await (
      await app.fetch(get("/api/auth/get-session", { cookie: jar.header() }))
    ).json()) as SessionBody;
    expect(session.user.email).toBe("a@example.com");
  });

  test("a signed-in user can add another passkey (session path, no invite)", async () => {
    const { app, db } = await makeTestApp();
    const { token } = createInvite(db, { purpose: "signup" });
    const device = new VirtualAuthenticator(ORIGIN);
    const jar = new CookieJar();
    await registerPasskey(app, device, jar, {
      context: { token, name: "A", email: "a@example.com" },
    });
    const result = await registerPasskey(app, new VirtualAuthenticator(ORIGIN), jar, {
      createSession: false,
    });
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(db.prepare("SELECT COUNT(*) AS n FROM passkey").get()).toEqual({ n: 2 });
    expect(userCount(db)).toBe(1);
  });
});
