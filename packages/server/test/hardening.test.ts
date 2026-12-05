import { describe, expect, test } from "vite-plus/test";
import { PUBLIC_AUTH_ROUTES } from "../src/auth/auth.ts";
import { createInvite, findLiveInvite, generateToken } from "../src/auth/invites.ts";
import { text } from "../src/http/body.ts";
import { INVITE_PAGE_LIMIT } from "../src/web/pages.ts";
import { get, makeTestApp, ORIGIN, post, registerPasskey, signInAs } from "./helpers.ts";
import { CookieJar, VirtualAuthenticator } from "./webauthn.ts";

const from = (ip: string) => ({ "cf-connecting-ip": ip });

type Endpoint = { path?: string; options?: { method?: string | string[] } };

describe("auth route allowlist", () => {
  test("every Better Auth endpoint outside the allowlist answers 404", async () => {
    const { app, auth } = await makeTestApp();
    const allowed = new Set(PUBLIC_AUTH_ROUTES.map(([m, p]) => `${m} ${p}`));
    const endpoints = Object.values(auth.api as Record<string, Endpoint>).filter((e) => e.path);
    // Sanity: the enumeration sees the endpoints we know exist.
    expect(endpoints.map((e) => e.path)).toEqual(
      expect.arrayContaining([
        "/sign-up/email",
        "/admin/create-user",
        "/passkey/list-user-passkeys",
      ]),
    );
    let checked = 0;
    for (const endpoint of endpoints) {
      const methods = [endpoint.options?.method ?? "GET"].flat().filter((m) => m !== "*");
      for (const method of methods.length ? methods : ["GET", "POST"]) {
        const path = `/api/auth${endpoint.path!.replace(/:\w+/g, "x")}`;
        if (allowed.has(`${method} ${path}`)) continue;
        const req =
          method === "GET"
            ? get(path)
            : new Request(new URL(path, ORIGIN), {
                method,
                headers: { origin: ORIGIN, "content-type": "application/json" },
                body: "{}",
              });
        const res = await app.fetch(req);
        expect(res.status, `${method} ${path}`).toBe(404);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(40);
  });

  test("every allowlisted route is a real endpoint, and none signs up without an invite", async () => {
    const { auth } = await makeTestApp();
    const real = new Set(
      Object.values(auth.api as Record<string, Endpoint>).flatMap((e) =>
        [e.options?.method ?? "GET"].flat().map((m) => `${m} /api/auth${e.path}`),
      ),
    );
    for (const [method, path] of PUBLIC_AUTH_ROUTES) {
      expect(real.has(`${method} ${path}`), `${method} ${path}`).toBe(true);
      expect(path).not.toMatch(/sign-up|create-user|impersonate|set-role|password|email/);
    }
  });

  test("unknown auth paths answer 404", async () => {
    const { app } = await makeTestApp();
    for (const path of ["/api/auth/", "/api/auth/nope", "/api/auth/passkey/../sign-up/email"]) {
      expect((await app.fetch(get(path))).status, path).toBe(404);
    }
  });
});

describe("origin checks", () => {
  test("state-changing requests from another origin or without an origin are refused", async () => {
    const { app, auth } = await makeTestApp();
    const { cookie } = await signInAs(auth, { email: "a@example.com" });
    app.router.post("/test/mutate", () => text("done"));
    for (const path of ["/test/mutate", "/api/auth/sign-out", "/api/auth/revoke-other-sessions"]) {
      for (const headers of [
        { origin: "https://evil.example" },
        { origin: "null" },
        { "sec-fetch-site": "cross-site" },
        {},
      ]) {
        const res = await app.fetch(
          new Request(new URL(path, ORIGIN), {
            method: "POST",
            headers: { cookie, "content-type": "application/json", ...headers },
            body: "{}",
          }),
        );
        expect(res.status, `${path} ${JSON.stringify(headers)}`).toBe(403);
      }
    }
    // The session survived every attempt.
    expect(await (await app.fetch(get("/api/auth/get-session", { cookie }))).json()).not.toBeNull();
    // Same-origin requests go through.
    expect((await app.fetch(post("/test/mutate", {}))).status).toBe(200);
    const sameSite = await app.fetch(
      new Request(new URL("/test/mutate", ORIGIN), {
        method: "POST",
        headers: { "sec-fetch-site": "same-origin" },
      }),
    );
    expect(sameSite.status).toBe(200);
    // A form post from a page with a strict referrer policy: Origin is "null".
    const nullOrigin = await app.fetch(
      new Request(new URL("/test/mutate", ORIGIN), {
        method: "POST",
        headers: { origin: "null", "sec-fetch-site": "same-origin" },
      }),
    );
    expect(nullOrigin.status).toBe(200);
  });
});

describe("cookies", () => {
  test("every auth cookie is __Secure-, Secure, HttpOnly, SameSite=Strict, host-only, Path=/", async () => {
    const { app, db } = await makeTestApp();
    const { token } = createInvite(db, { purpose: "signup" });
    const setCookies: string[] = [];
    const recording = {
      fetch: async (req: Request) => {
        const res = await app.fetch(req);
        setCookies.push(...res.headers.getSetCookie());
        return res;
      },
    };
    const result = await registerPasskey(
      recording as typeof app,
      new VirtualAuthenticator(ORIGIN),
      new CookieJar(),
      { context: { token, name: "A", email: "a@example.com" } },
    );
    expect(result.status).toBe(200);
    const names = setCookies.map((c) => c.split("=")[0]);
    expect(names).toEqual(expect.arrayContaining(["__Secure-f2e.session_token"]));
    for (const cookie of setCookies) {
      const attrs = cookie.split(";").map((a) => a.trim().toLowerCase());
      expect(cookie.startsWith("__Secure-f2e."), cookie).toBe(true);
      expect(attrs, cookie).toContain("secure");
      expect(attrs, cookie).toContain("httponly");
      expect(attrs, cookie).toContain("samesite=strict");
      expect(attrs, cookie).toContain("path=/");
      expect(
        attrs.some((a) => a.startsWith("domain=")),
        cookie,
      ).toBe(false);
    }
  });
});

describe("rate limits", () => {
  test("passkey sign-in options: 20 a minute per IP", async () => {
    const { app } = await makeTestApp();
    const statuses: number[] = [];
    for (let i = 0; i < 22; i++)
      statuses.push(
        (await app.fetch(get("/api/auth/passkey/generate-authenticate-options", from("1.1.1.1"))))
          .status,
      );
    expect(statuses.slice(0, 20).every((s) => s === 200)).toBe(true);
    expect(statuses.slice(20)).toEqual([429, 429]);
    const other = await app.fetch(
      get("/api/auth/passkey/generate-authenticate-options", from("2.2.2.2")),
    );
    expect(other.status).toBe(200);
  });

  test("passkey sign-in verification: 10 a minute per IP", async () => {
    const { app } = await makeTestApp();
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++)
      statuses.push(
        (
          await app.fetch(
            post("/api/auth/passkey/verify-authentication", { response: {} }, from("1.1.1.1")),
          )
        ).status,
      );
    expect(statuses.at(-1)).toBe(429);
    expect(statuses.slice(0, 10)).not.toContain(429);
  });

  test("invite redemption (registration options): 10 a minute per IP", async () => {
    const { app } = await makeTestApp();
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) {
      const context = encodeURIComponent(
        JSON.stringify({ token: generateToken(), name: "A", email: "a@example.com" }),
      );
      statuses.push(
        (
          await app.fetch(
            get(`/api/auth/passkey/generate-register-options?context=${context}`, from("1.1.1.1")),
          )
        ).status,
      );
    }
    expect(statuses.slice(0, 10).every((s) => s === 400)).toBe(true);
    expect(statuses.at(-1)).toBe(429);
  });

  test("invite page: limited per client", async () => {
    const { app } = await makeTestApp();
    const statuses: number[] = [];
    for (let i = 0; i <= INVITE_PAGE_LIMIT.max; i++)
      statuses.push((await app.fetch(get(`/invite/${generateToken()}`), { ip: "1.1.1.1" })).status);
    expect(statuses.slice(0, INVITE_PAGE_LIMIT.max).every((s) => s === 410)).toBe(true);
    expect(statuses.at(-1)).toBe(429);
    expect((await app.fetch(get(`/invite/${generateToken()}`), { ip: "2.2.2.2" })).status).toBe(
      410,
    );
  });
});

describe("invite tokens", () => {
  test("are 256-bit random base64url strings", () => {
    const tokens = new Set(Array.from({ length: 1000 }, generateToken));
    expect(tokens.size).toBe(1000);
    for (const t of tokens) expect(t).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  test("are stored only as hashes, and near misses don't match", async () => {
    const { db } = await makeTestApp();
    const { token } = createInvite(db, { purpose: "signup" });
    expect(JSON.stringify(db.prepare("SELECT * FROM invite").all())).not.toContain(token);
    expect(findLiveInvite(db, token)).not.toBeNull();
    for (const guess of [
      token.slice(0, -1),
      `${token}A`,
      token.toUpperCase(),
      "",
      token.slice(0, 22),
    ])
      expect(findLiveInvite(db, guess)).toBeNull();
  });
});
