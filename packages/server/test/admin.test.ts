import { describe, expect, test } from "vite-plus/test";
import { createInvite, findLiveInvite, revokeInvite } from "../src/auth/invites.ts";
import { inviteStatus } from "../src/web/admin.ts";
import {
  get,
  makeTestApp,
  ORIGIN,
  post,
  registerPasskey,
  signInAs,
  signInWithPasskey,
} from "./helpers.ts";
import { CookieJar, VirtualAuthenticator } from "./webauthn.ts";

const squash = async (res: Response) => (await res.text()).replace(/\s+/g, " ");

describe("admin page", () => {
  test("is admin-only: signed out redirects, non-admins get 404", async () => {
    const { app, auth } = await makeTestApp();
    expect((await app.fetch(get("/admin"))).headers.get("location")).toBe("/sign-in?next=%2Fadmin");
    const user = await signInAs(auth, { email: "u@example.com" });
    expect((await app.fetch(get("/admin", { cookie: user.cookie }))).status).toBe(404);
    const home = await squash(await app.fetch(get("/", { cookie: user.cookie })));
    expect(home).not.toContain(`href="/admin"`);
  });

  test("lists users with last sign-in, and invites with their status", async () => {
    const { app, db, auth } = await makeTestApp();
    const admin = await signInAs(auth, { email: "boss@example.com", role: "admin" });
    const user = await signInAs(auth, { email: "<u>@example.com", name: "Una" });
    createInvite(db, { purpose: "signup", email: "new@example.com" });
    const old = createInvite(db, { purpose: "signup" });
    revokeInvite(db, old.invite.id);
    createInvite(db, { purpose: "recover", userId: user.user.id });

    const body = await squash(await app.fetch(get("/admin", { cookie: admin.cookie })));
    expect(body).toContain(`href="/admin"`);
    expect(body).toContain("&lt;u&gt;@example.com");
    expect(body).not.toContain("<u>@example.com");
    expect(body).toMatch(/last sign-in \d{4}-\d{2}-\d{2}/);
    expect(body).toContain("Signup for new@example.com");
    expect(body).toContain("status-revoked");
    expect(body).toContain("Recovery for &lt;u&gt;@example.com");
    expect(body.match(/data-action="revoke-invite"/g)).toHaveLength(2);
    // An admin can't ban themself from the page.
    expect(body).toMatch(new RegExp(`data-action="ban-user" data-id="${admin.user.id}" disabled`));
  });

  test("inviteStatus", () => {
    const base = {
      id: "x",
      purpose: "signup" as const,
      role: "user" as const,
      email: null,
      userId: null,
      createdBy: null,
      createdAt: 0,
      expiresAt: 100,
      usedAt: null,
      usedBy: null,
      revokedAt: null,
    };
    expect(inviteStatus(base, 50)).toBe("live");
    expect(inviteStatus(base, 100)).toBe("expired");
    expect(inviteStatus({ ...base, usedAt: 1 }, 50)).toBe("used");
    expect(inviteStatus({ ...base, revokedAt: 1, usedAt: 1 }, 50)).toBe("revoked");
  });
});

describe("admin API over HTTP", () => {
  test("creates and revokes invites; non-admins are refused", async () => {
    const { app, db, auth } = await makeTestApp();
    const admin = await signInAs(auth, { email: "boss@example.com", role: "admin" });
    const user = await signInAs(auth, { email: "u@example.com" });

    const denied = await app.fetch(
      post("/api/auth/invite/create", { purpose: "signup" }, { cookie: user.cookie }),
    );
    expect(denied.status).toBe(403);

    const res = await app.fetch(
      post(
        "/api/auth/invite/create",
        { purpose: "signup", role: "admin" },
        { cookie: admin.cookie },
      ),
    );
    expect(res.status).toBe(200);
    const { invite, url } = (await res.json()) as {
      invite: { id: string; role: string };
      url: string;
    };
    expect(invite.role).toBe("admin");
    const token = url.split("/").pop()!;

    const revoke = await app.fetch(
      post("/api/auth/invite/revoke", { id: invite.id }, { cookie: user.cookie }),
    );
    expect(revoke.status).toBe(403);
    await app.fetch(post("/api/auth/invite/revoke", { id: invite.id }, { cookie: admin.cookie }));
    expect(findLiveInvite(db, token)).toBeNull();
  });

  test("refuses a signup invite for an email that already has an account", async () => {
    const { app, auth } = await makeTestApp();
    const admin = await signInAs(auth, { email: "boss@example.com", role: "admin" });
    const res = await app.fetch(
      post(
        "/api/auth/invite/create",
        { purpose: "signup", email: "boss@example.com" },
        { cookie: admin.cookie },
      ),
    );
    expect(res.status).toBe(400);
  });

  test("ban signs the user out and blocks passkey sign-in until unbanned", async () => {
    const { app, db, auth } = await makeTestApp();
    const admin = await signInAs(auth, { email: "boss@example.com", role: "admin" });
    const { token } = createInvite(db, { purpose: "signup" });
    const device = new VirtualAuthenticator(ORIGIN);
    const jar = new CookieJar();
    await registerPasskey(app, device, jar, {
      context: { token, name: "Una", email: "u@example.com" },
    });
    const userId = (
      db.prepare(`SELECT id FROM "user" WHERE email = 'u@example.com'`).get() as { id: string }
    ).id;

    const asUser = await app.fetch(
      post("/api/auth/admin/ban-user", { userId: admin.user.id }, { cookie: jar.header() }),
    );
    expect(asUser.status).toBe(403);

    const ban = await app.fetch(
      post("/api/auth/admin/ban-user", { userId }, { cookie: admin.cookie }),
    );
    expect(ban.status).toBe(200);
    expect(
      await (await app.fetch(get("/api/auth/get-session", { cookie: jar.header() }))).json(),
    ).toBeNull();
    expect((await signInWithPasskey(app, device, new CookieJar())).status).not.toBe(200);

    await app.fetch(post("/api/auth/admin/unban-user", { userId }, { cookie: admin.cookie }));
    expect((await signInWithPasskey(app, device, new CookieJar())).status).toBe(200);
  });

  test("revoke-user-sessions signs a user out everywhere", async () => {
    const { app, auth } = await makeTestApp();
    const admin = await signInAs(auth, { email: "boss@example.com", role: "admin" });
    const user = await signInAs(auth, { email: "u@example.com" });
    const res = await app.fetch(
      post(
        "/api/auth/admin/revoke-user-sessions",
        { userId: user.user.id },
        { cookie: admin.cookie },
      ),
    );
    expect(res.status).toBe(200);
    expect(
      await (await app.fetch(get("/api/auth/get-session", { cookie: user.cookie }))).json(),
    ).toBeNull();
  });
});
