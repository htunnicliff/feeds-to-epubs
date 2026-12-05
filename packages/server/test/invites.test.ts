import { describe, expect, test } from "vite-plus/test";
import {
  consumeInvite,
  createInvite,
  DEFAULT_INVITE_TTL_MS,
  findLiveInvite,
  hashToken,
  revokeInvite,
} from "../src/auth/invites.ts";
import { makeTestApp, signInAs } from "./helpers.ts";

describe("invite tokens", () => {
  test("are 32 random bytes and only their SHA-256 is stored", async () => {
    const { db } = await makeTestApp();
    const { invite, token } = createInvite(db, { purpose: "signup" });
    expect(Buffer.from(token, "base64url")).toHaveLength(32);
    const row = db.prepare("SELECT token_hash FROM invite WHERE id = ?").get(invite.id) as {
      token_hash: string;
    };
    expect(row.token_hash).toBe(hashToken(token));
    expect(JSON.stringify(db.prepare("SELECT * FROM invite").all())).not.toContain(token);
  });

  test("default expiry is 48 hours", async () => {
    const { db } = await makeTestApp();
    const { invite } = createInvite(db, { purpose: "signup" }, 1_000);
    expect(invite.expiresAt - invite.createdAt).toBe(DEFAULT_INVITE_TTL_MS);
    expect(DEFAULT_INVITE_TTL_MS).toBe(48 * 3600 * 1000);
  });
});

describe("consumeInvite", () => {
  test("works once", async () => {
    const { db } = await makeTestApp();
    const { token } = createInvite(db, { purpose: "signup" });
    expect(consumeInvite(db, token, { purpose: "signup", usedBy: null })).not.toBeNull();
    expect(consumeInvite(db, token, { purpose: "signup", usedBy: null })).toBeNull();
    expect(findLiveInvite(db, token)).toBeNull();
  });

  test("rejects expired invites", async () => {
    const { db } = await makeTestApp();
    const now = Date.now();
    const { token } = createInvite(db, { purpose: "signup", ttlMs: 1000 }, now);
    expect(
      consumeInvite(db, token, { purpose: "signup", usedBy: null, now: now + 1000 }),
    ).toBeNull();
    expect(
      consumeInvite(db, token, { purpose: "signup", usedBy: null, now: now + 999 }),
    ).not.toBeNull();
  });

  test("rejects revoked invites", async () => {
    const { db } = await makeTestApp();
    const { invite, token } = createInvite(db, { purpose: "signup" });
    expect(revokeInvite(db, invite.id)).toBe(true);
    expect(revokeInvite(db, invite.id)).toBe(false);
    expect(consumeInvite(db, token, { purpose: "signup", usedBy: null })).toBeNull();
  });

  test("rejects the wrong purpose", async () => {
    const { db, auth } = await makeTestApp();
    const { user } = await signInAs(auth, { email: "r@example.com" });
    const { token } = createInvite(db, { purpose: "recover", userId: user.id });
    expect(consumeInvite(db, token, { purpose: "signup", usedBy: null })).toBeNull();
    expect(consumeInvite(db, token, { purpose: "recover", usedBy: user.id })).not.toBeNull();
  });

  test("rejects unknown tokens", async () => {
    const { db } = await makeTestApp();
    expect(
      consumeInvite(db, "not-a-real-token-at-all-xxxxxxxxxxxx", {
        purpose: "signup",
        usedBy: null,
      }),
    ).toBeNull();
  });

  test("exactly one of two concurrent redemptions wins", async () => {
    const { db } = await makeTestApp();
    const { token } = createInvite(db, { purpose: "signup" });
    const results = await Promise.all(
      [0, 1].map(async () => consumeInvite(db, token, { purpose: "signup", usedBy: null })),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  test("exactly one wins across two connections to the same file", async () => {
    const { openDb } = await import("../src/db/db.ts");
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    const { migrate } = await import("../src/db/migrate.ts");
    const file = path.join(mkdtempSync(path.join(tmpdir(), "inv-")), "app.db");
    const a = openDb(file);
    a.exec(`CREATE TABLE "user" (id TEXT PRIMARY KEY)`);
    migrate(a);
    const b = openDb(file);
    const { token } = createInvite(a, { purpose: "signup" });
    const results = [
      consumeInvite(a, token, { purpose: "signup", usedBy: null }),
      consumeInvite(b, token, { purpose: "signup", usedBy: null }),
    ];
    expect(results.filter(Boolean)).toHaveLength(1);
  });
});

describe("admin-only invite endpoints", () => {
  test("admins can create (URL returned once), list and revoke", async () => {
    const { auth } = await makeTestApp();
    const { cookie } = await signInAs(auth, { email: "admin@example.com", role: "admin" });
    const headers = new Headers({ cookie });
    const created = await auth.api.createInvite({
      headers,
      body: { purpose: "signup", email: "new@example.com" },
    });
    expect(created.url).toMatch(/^https:\/\/feeds\.example\.com\/invite\/[\w-]{43}$/);
    const listed = await auth.api.listInvites({ headers });
    expect(listed.invites).toHaveLength(1);
    expect(JSON.stringify(listed)).not.toContain(created.url.split("/").pop());
    expect(
      (await auth.api.revokeInvite({ headers, body: { id: created.invite.id } })).revoked,
    ).toBe(true);
  });

  test("non-admins are refused", async () => {
    const { auth } = await makeTestApp();
    const { cookie } = await signInAs(auth, { email: "user@example.com" });
    const headers = new Headers({ cookie });
    await expect(
      auth.api.createInvite({ headers, body: { purpose: "signup" } }),
    ).rejects.toMatchObject({ status: "FORBIDDEN" });
    await expect(auth.api.listInvites({ headers })).rejects.toMatchObject({ status: "FORBIDDEN" });
  });

  test("anonymous callers are refused", async () => {
    const { auth } = await makeTestApp();
    await expect(auth.api.listInvites({ headers: new Headers() })).rejects.toMatchObject({
      status: "UNAUTHORIZED",
    });
  });

  test("recover invites need an existing user", async () => {
    const { auth } = await makeTestApp();
    const { cookie } = await signInAs(auth, { email: "admin@example.com", role: "admin" });
    await expect(
      auth.api.createInvite({
        headers: new Headers({ cookie }),
        body: { purpose: "recover", userId: "nope" },
      }),
    ).rejects.toMatchObject({ status: "BAD_REQUEST" });
  });

  test("invite endpoints are not reachable over HTTP", async () => {
    const { app, auth } = await makeTestApp();
    const { cookie } = await signInAs(auth, { email: "admin@example.com", role: "admin" });
    const res = await app.fetch(
      new Request("https://feeds.example.com/api/auth/invite/list", { headers: { cookie } }),
    );
    expect(res.status).toBe(404);
  });
});
