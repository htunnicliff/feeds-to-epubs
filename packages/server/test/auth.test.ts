import { describe, expect, test } from "vite-plus/test";
import { PUBLIC_AUTH_ROUTES } from "../src/auth/auth.ts";
import { get, makeTestApp, post } from "./helpers.ts";

describe("Better Auth on node:sqlite", () => {
  test("boot creates the auth tables in the app database", async () => {
    const { db } = await makeTestApp();
    const tables = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]
    ).map((r) => r.name);
    expect(tables).toEqual(
      expect.arrayContaining(["user", "session", "account", "verification", "rateLimit"]),
    );
    const userCols = (db.prepare("PRAGMA table_info(user)").all() as { name: string }[]).map(
      (c) => c.name,
    );
    expect(userCols).toEqual(expect.arrayContaining(["role", "banned", "banReason", "banExpires"]));
  });

  test("get-session is null for anonymous requests", async () => {
    const { app } = await makeTestApp();
    const res = await app.fetch(get("/api/auth/get-session"));
    expect(res.status).toBe(200);
    expect(await res.json()).toBeNull();
  });

  test("auth migrations are idempotent", async () => {
    const { authDeps } = await makeTestApp();
    const { migrateAuth } = await import("../src/auth/auth.ts");
    await expect(migrateAuth(authDeps)).resolves.toBeUndefined();
  });

  test("sign-up and password endpoints are not reachable", async () => {
    const { app } = await makeTestApp();
    for (const path of [
      "/api/auth/sign-up/email",
      "/api/auth/sign-in/email",
      "/api/auth/sign-in/social",
      "/api/auth/admin/create-user",
      "/api/auth/admin/impersonate-user",
    ]) {
      const res = await app.fetch(
        post(path, { email: "a@example.com", password: "password123", name: "A" }),
      );
      expect(res.status, path).toBe(404);
    }
  });

  test("only allowlisted routes are public", () => {
    expect(PUBLIC_AUTH_ROUTES.map(([m, p]) => `${m} ${p}`)).toEqual([
      "GET /api/auth/get-session",
      "POST /api/auth/sign-out",
      "GET /api/auth/passkey/generate-authenticate-options",
      "POST /api/auth/passkey/verify-authentication",
      "GET /api/auth/passkey/generate-register-options",
      "POST /api/auth/passkey/verify-registration",
      "POST /api/auth/passkey/update-passkey",
      "POST /api/auth/passkey/delete-passkey",
      "POST /api/auth/revoke-other-sessions",
      "POST /api/auth/invite/create",
      "POST /api/auth/invite/revoke",
      "POST /api/auth/admin/ban-user",
      "POST /api/auth/admin/unban-user",
      "POST /api/auth/admin/revoke-user-sessions",
      "GET /api/auth/oauth2/authorize",
      "POST /api/auth/oauth2/consent",
      "POST /api/auth/oauth2/continue",
      "POST /api/auth/oauth2/token",
      "POST /api/auth/oauth2/register",
      "POST /api/auth/oauth2/revoke",
      "GET /api/auth/jwks",
    ]);
  });
});
