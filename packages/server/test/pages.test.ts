import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, test } from "vite-plus/test";
import { createInvite } from "../src/auth/invites.ts";
import { CSP, DEV_CSP } from "../src/http/security.ts";
import { loadAssets } from "../src/web/assets.ts";
import { escapeHtml, html, raw } from "../src/web/html.ts";
import { describeAgent, safeNext } from "../src/web/pages.ts";
import { get, makeTestApp, ORIGIN, post, registerPasskey, signInAs } from "./helpers.ts";
import { CookieJar, VirtualAuthenticator } from "./webauthn.ts";

/** Rendered markup with whitespace runs collapsed, so assertions ignore formatting. */
const squash = async (res: Response) => (await res.text()).replace(/\s+/g, " ");

describe("html", () => {
  test("escapes interpolations by default", () => {
    const evil = `<script>alert("x")</script>&'`;
    expect(html`<p title="${evil}">${evil}</p>`.value).toBe(
      `<p title="&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;&#39;">&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;&#39;</p>`,
    );
  });

  test("nests templates, joins arrays and skips empty values", () => {
    const items = ["a", "<b>"].map((x) => html`<li>${x}</li>`);
    // Aliased so the formatter leaves the exact markup alone.
    const h = html;
    expect(h`<ul>${items}</ul>${null}${undefined}${false}${0}`.value).toBe(
      "<ul><li>a</li><li>&lt;b&gt;</li></ul>0",
    );
    expect(html`${raw("<hr>")}`.value).toBe("<hr>");
    expect(escapeHtml("plain")).toBe("plain");
  });
});

describe("helpers", () => {
  test("safeNext allows only same-site relative paths", () => {
    expect(safeNext("/account")).toBe("/account");
    expect(safeNext(null)).toBe("/");
    expect(safeNext("https://evil.example")).toBe("/");
    expect(safeNext("//evil.example")).toBe("/");
    expect(safeNext("/\\evil.example")).toBe("/");
  });

  test("describeAgent", () => {
    expect(
      describeAgent(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
      ),
    ).toBe("Safari on iOS");
    expect(describeAgent(null)).toBe("Unknown device");
  });
});

describe("assets", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "f2e-web-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, ".vite"), { recursive: true });
  mkdirSync(path.join(dir, "assets"));
  writeFileSync(
    path.join(dir, ".vite/manifest.json"),
    JSON.stringify({
      "src/app.ts": { file: "assets/app-abc.js", css: ["assets/app-def.css"], isEntry: true },
    }),
  );
  writeFileSync(path.join(dir, "assets/app-abc.js"), "console.log(1)");
  writeFileSync(path.join(dir, "secret.txt"), "nope");

  test("reads the manifest and serves hashed files with long cache headers", async () => {
    const assets = loadAssets(dir);
    expect(assets.scripts).toEqual(["/assets/app-abc.js"]);
    expect(assets.styles).toEqual(["/assets/app-def.css"]);
    const res = await assets.serve("app-abc.js");
    expect(res?.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(res?.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
  });

  test("serves nothing outside assets/ or of unknown types", async () => {
    const assets = loadAssets(dir);
    for (const name of ["../secret.txt", "..", ".vite", "x.txt", "missing.js"])
      expect(await assets.serve(name)).toBeNull();
  });

  test("dev mode loads the client from vp dev", () => {
    expect(loadAssets(dir, { dev: true }).scripts).toEqual(["/@vite/client", "/src/app.ts"]);
  });

  test("a missing build renders pages without scripts", () => {
    expect(loadAssets(path.join(dir, "none")).scripts).toEqual([]);
  });
});

describe("pages", () => {
  test("home redirects to sign-in without a session", async () => {
    const { app } = await makeTestApp();
    const res = await app.fetch(get("/"));
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/sign-in");
  });

  test("pages carry the strict CSP, the client bundle and no inline scripts", async () => {
    const { app } = await makeTestApp();
    const res = await app.fetch(get("/sign-in?next=/account"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toBe(CSP);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.text();
    expect(body).toContain(`<script type="module" src="/assets/app-test.js"></script>`);
    expect(body).toContain(`<link rel="stylesheet" href="/assets/app-test.css" />`);
    expect(body).toContain(`autocomplete="username webauthn"`);
    expect(body).toContain(`data-next="/account"`);
    expect(body).toContain(`<body data-page="sign-in">`);
    expect(body).not.toMatch(/<script(?![^>]*\ssrc=)/);
    expect(body).not.toMatch(/\son\w+=/);
    expect(CSP).toContain("script-src 'self';");
    expect(DEV_CSP).toContain("style-src 'self' 'unsafe-inline'");
  });

  test("sign-in redirects a signed-in user and drops unsafe next targets", async () => {
    const { app, auth } = await makeTestApp();
    const { cookie } = await signInAs(auth, { email: "a@example.com" });
    const res = await app.fetch(get("/sign-in?next=//evil.example", { cookie }));
    expect(res.headers.get("location")).toBe("/");
  });

  test("home escapes the user's name", async () => {
    const { app, auth } = await makeTestApp();
    const { cookie } = await signInAs(auth, { email: "a@example.com", name: "<img src=x>" });
    const body = await (await app.fetch(get("/", { cookie }))).text();
    expect(body).toContain("Hello, &lt;img src=x&gt;");
    expect(body).toContain(`data-action="sign-out"`);
  });

  test("an invalid invite gets a 410 page", async () => {
    const { app } = await makeTestApp();
    const res = await app.fetch(get("/invite/not-a-token"));
    expect(res.status).toBe(410);
    expect(await res.text()).toContain("can't be used");
  });

  test("a signup invite renders the form, with a fixed email read-only", async () => {
    const { app, db } = await makeTestApp();
    const open = createInvite(db, { purpose: "signup" });
    const fixed = createInvite(db, { purpose: "signup", email: "ada@example.com" });
    const a = await squash(await app.fetch(get(`/invite/${open.token}`)));
    expect(a).toContain(`data-purpose="signup"`);
    expect(a).toContain(`data-token="${open.token}"`);
    expect(a).toMatch(/<input id="email" name="email" type="email" autocomplete="email"/);
    const b = await squash(await app.fetch(get(`/invite/${fixed.token}`)));
    expect(b).toContain(`value="ada@example.com" readonly`);
  });

  test("a signup invite asks a signed-in user to sign out first", async () => {
    const { app, db, auth } = await makeTestApp();
    const { cookie } = await signInAs(auth, { email: "a@example.com" });
    const { token } = createInvite(db, { purpose: "signup" });
    const body = await (await app.fetch(get(`/invite/${token}`, { cookie }))).text();
    expect(body).toContain("already signed in");
    expect(body).not.toContain(`id="invite"`);
  });

  test("a recovery invite names the account", async () => {
    const { app, db, auth } = await makeTestApp();
    const { user } = await signInAs(auth, { email: "ada@example.com" });
    const { token } = createInvite(db, { purpose: "recover", userId: user.id });
    const body = await (await app.fetch(get(`/invite/${token}`))).text();
    expect(body).toContain(`data-purpose="recover"`);
    expect(body).toContain("<strong>ada@example.com</strong>");
  });

  test("account requires a session", async () => {
    const { app } = await makeTestApp();
    const res = await app.fetch(get("/account"));
    expect(res.headers.get("location")).toBe("/sign-in?next=%2Faccount");
  });
});

async function userWithPasskeys(n: number) {
  const t = await makeTestApp();
  const { token } = createInvite(t.db, { purpose: "signup" });
  const jar = new CookieJar();
  await registerPasskey(t.app, new VirtualAuthenticator(ORIGIN), jar, {
    context: { token, name: "Ada", email: "ada@example.com" },
  });
  for (let i = 1; i < n; i++)
    await registerPasskey(t.app, new VirtualAuthenticator(ORIGIN), jar, { createSession: false });
  const ids = (
    t.db.prepare("SELECT id FROM passkey ORDER BY createdAt").all() as { id: string }[]
  ).map((r) => r.id);
  return { ...t, jar, ids };
}

describe("account management", () => {
  test("lists passkeys and sessions; the only passkey can't be deleted", async () => {
    const { app, jar, ids } = await userWithPasskeys(1);
    const body = await squash(await app.fetch(get("/account", { cookie: jar.header() })));
    expect(body).toContain(`data-id="${ids[0]}"`);
    expect(body).toMatch(/data-action="delete-passkey"[^>]*disabled/);
    expect(body).toContain("This device");
    expect(body).toMatch(/data-action="revoke-other-sessions" disabled/);

    const res = await app.fetch(
      post("/api/auth/passkey/delete-passkey", { id: ids[0] }, { cookie: jar.header() }),
    );
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("only passkey");
  });

  test("renames and deletes a passkey when another remains", async () => {
    const { app, db, jar, ids } = await userWithPasskeys(2);
    const rename = await app.fetch(
      post(
        "/api/auth/passkey/update-passkey",
        { id: ids[0], name: "Phone" },
        { cookie: jar.header() },
      ),
    );
    expect(rename.status).toBe(200);
    const del = await app.fetch(
      post("/api/auth/passkey/delete-passkey", { id: ids[1] }, { cookie: jar.header() }),
    );
    expect(del.status).toBe(200);
    expect(db.prepare("SELECT name FROM passkey").all()).toEqual([{ name: "Phone" }]);
  });

  test("can't touch another user's passkey", async () => {
    const { app, auth, ids } = await userWithPasskeys(2);
    const other = await signInAs(auth, { email: "eve@example.com" });
    // Two passkeys, so the last-passkey guard doesn't answer first.
    const jar = new CookieJar().with(other.cookie);
    for (let i = 0; i < 2; i++) {
      const added = await registerPasskey(app, new VirtualAuthenticator(ORIGIN), jar, {
        createSession: false,
      });
      expect(added.status, JSON.stringify(added.body)).toBe(200);
    }
    const res = await app.fetch(
      post("/api/auth/passkey/delete-passkey", { id: ids[0] }, { cookie: other.cookie }),
    );
    expect(res.status, await res.clone().text()).toBe(401);
  });

  test("signs out other sessions", async () => {
    const { app, auth } = await makeTestApp();
    const a = await signInAs(auth, { email: "ada@example.com" });
    const ctx = await auth.$context;
    await ctx.internalAdapter.createSession(a.user.id);
    const count = () =>
      (ctx.internalAdapter.listSessions(a.user.id) as Promise<unknown[]>).then((s) => s.length);
    expect(await count()).toBe(2);
    const res = await app.fetch(post("/api/auth/revoke-other-sessions", {}, { cookie: a.cookie }));
    expect(res.status).toBe(200);
    expect(await count()).toBe(1);
  });
});
