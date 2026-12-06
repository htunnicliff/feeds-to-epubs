import { createHash, randomBytes } from "node:crypto";
import { describe, expect, test } from "vite-plus/test";
import { createInvite } from "../src/auth/invites.ts";
import { MANUAL_TRIGGER } from "../src/core/trigger.ts";
import { get, makeTestApp, ORIGIN, post, registerPasskey, signInWithPasskey } from "./helpers.ts";
import { CookieJar, VirtualAuthenticator } from "./webauthn.ts";

const REDIRECT = "https://claude.example/api/mcp/auth_callback";
const RESOURCE = `${ORIGIN}/mcp`;
const b64url = (b: Buffer) => b.toString("base64url");

/** What a server-side OAuth client sends: no cookies, no Origin. */
function machine(path: string, body: Record<string, string> | object, form = false): Request {
  return new Request(new URL(path, ORIGIN), {
    method: "POST",
    headers: { "content-type": form ? "application/x-www-form-urlencoded" : "application/json" },
    body: form
      ? new URLSearchParams(body as Record<string, string>).toString()
      : JSON.stringify(body),
  });
}

async function setup() {
  const t = await makeTestApp();
  const { token } = createInvite(t.db, { purpose: "signup" });
  const device = new VirtualAuthenticator(ORIGIN);
  await registerPasskey(t.app, device, new CookieJar(), {
    context: { token, name: "Ada", email: "ada@example.com" },
  });
  const owner = (t.db.prepare(`SELECT id FROM "user"`).get() as { id: string }).id;
  const edition = t.repo.createEdition(owner, {
    name: "Morning reading",
    trigger: MANUAL_TRIGGER,
    transforms: [],
    deliveryPluginId: t.registry.deliveries()[0].id,
    deliveryConfig: { to: "kindle@example.com" },
    nextRunAt: null,
  });
  return { ...t, device, owner, edition };
}

type Setup = Awaited<ReturnType<typeof setup>>;

/** The whole connector flow, as Claude and a browser would run it. */
async function connect(t: Setup) {
  // 1. Discovery.
  const prm = await (await t.app.fetch(get("/.well-known/oauth-protected-resource/mcp"))).json();
  expect(prm).toMatchObject({ resource: RESOURCE, authorization_servers: [`${ORIGIN}/api/auth`] });
  const asRes = await t.app.fetch(get("/.well-known/oauth-authorization-server/api/auth"));
  expect(asRes.status).toBe(200);
  const as = (await asRes.json()) as Record<string, string>;
  expect(as.registration_endpoint).toBe(`${ORIGIN}/api/auth/oauth2/register`);

  // 2. Dynamic client registration from Claude's servers.
  const regRes = await t.app.fetch(
    machine("/api/auth/oauth2/register", {
      client_name: "Claude",
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  );
  expect(regRes.status, await regRes.clone().text()).toBe(201);
  const { client_id } = (await regRes.json()) as { client_id: string };

  // 3. The browser opens authorize. SameSite=Strict keeps the session cookie
  //    off this cross-site navigation, so it lands on the sign-in page.
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  const authorize = new URL("/api/auth/oauth2/authorize", ORIGIN);
  for (const [k, v] of Object.entries({
    response_type: "code",
    client_id,
    redirect_uri: REDIRECT,
    scope: "openid profile offline_access",
    state: "xyz",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: RESOURCE,
  }))
    authorize.searchParams.set(k, v);
  const authRes = await t.app.fetch(get(authorize.pathname + authorize.search));
  expect(authRes.status).toBe(302);
  const signIn = new URL(authRes.headers.get("location")!, ORIGIN);
  expect(signIn.pathname).toBe("/sign-in");
  expect((await t.app.fetch(get(signIn.pathname + signIn.search))).status).toBe(200);

  // 4. Passkey sign-in on that page carries the signed query along.
  const jar = new CookieJar();
  const oauth_query = signIn.search.slice(1);
  const signedIn = await signInWithPasskey(t.app, t.device, jar, { oauth_query });
  expect(signedIn.status, JSON.stringify(signedIn.body)).toBe(200);
  const toConsent = signedIn.body as { redirect: boolean; url: string };
  const consent = new URL(toConsent.url, ORIGIN);
  expect(consent.pathname).toBe("/connect");

  // 5. The consent page names the client; approving it returns to Claude.
  const page = await t.app.fetch(get(consent.pathname + consent.search, { cookie: jar.header() }));
  expect(page.status).toBe(200);
  expect(await page.text()).toContain("Claude");
  const approved = await t.app.fetch(
    post(
      "/api/auth/oauth2/consent",
      { accept: true, oauth_query: consent.search.slice(1) },
      { cookie: jar.header() },
    ),
  );
  expect(approved.status, await approved.clone().text()).toBe(200);
  const back = new URL(((await approved.json()) as { url: string }).url);
  expect(back.origin + back.pathname).toBe(REDIRECT);
  expect(back.searchParams.get("state")).toBe("xyz");

  // 6. Token exchange from Claude's servers.
  const tokenRes = await t.app.fetch(
    machine(
      "/api/auth/oauth2/token",
      {
        grant_type: "authorization_code",
        code: back.searchParams.get("code")!,
        redirect_uri: REDIRECT,
        client_id,
        code_verifier: verifier,
        resource: RESOURCE,
      },
      true,
    ),
  );
  expect(tokenRes.status, await tokenRes.clone().text()).toBe(200);
  const tokens = (await tokenRes.json()) as { access_token: string; refresh_token?: string };
  return { client_id, ...tokens, jar };
}

let rpcId = 0;
async function rpc(t: Setup, token: string | null, method: string, params: object = {}) {
  const res = await t.app.fetch(
    new Request(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
    }),
  );
  const text = await res.text();
  const data = text.startsWith("{")
    ? text
    : (text
        .split("\n")
        .find((l) => l.startsWith("data: "))
        ?.slice(6) ?? "null");
  return { status: res.status, headers: res.headers, body: JSON.parse(data) };
}

const toolJson = (r: { body: { result: { content: { text: string }[] } } }) =>
  JSON.parse(r.body.result.content[0].text);

describe("Claude connector (MCP)", () => {
  test("an unauthenticated request is told where to authorize", async () => {
    const t = await setup();
    const res = await rpc(t, null, "tools/list");
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain(
      `resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
    );
  });

  test("connects with a passkey and consent, then lists and builds editions", async () => {
    const t = await setup();
    const { access_token } = await connect(t);

    const tools = await rpc(t, access_token, "tools/list");
    expect(tools.status).toBe(200);
    expect(tools.body.result.tools.map((x: { name: string }) => x.name).sort()).toEqual([
      "build_edition",
      "get_run",
      "list_editions",
      "list_runs",
      "list_waiting_items",
    ]);

    const editions = toolJson(
      await rpc(t, access_token, "tools/call", { name: "list_editions", arguments: {} }),
    );
    expect(editions).toEqual([
      expect.objectContaining({ id: t.edition.id, name: "Morning reading", lastRun: null }),
    ]);

    const built = toolJson(
      await rpc(t, access_token, "tools/call", {
        name: "build_edition",
        arguments: { edition_id: t.edition.id },
      }),
    );
    expect(built).toMatchObject({ started: true, run: { status: "running", trigger: "claude" } });
    await t.app.pipeline.whenIdle();
    const run = toolJson(
      await rpc(t, access_token, "tools/call", {
        name: "get_run",
        arguments: { run_id: built.run.id },
      }),
    );
    // No sources yet, so nothing new: the run is skipped, not sent.
    expect(run).toMatchObject({ id: built.run.id, trigger: "claude", status: "skipped" });
    expect(run.log).toContain("Nothing new");
  });

  test("list_waiting_items previews the next book, and run links point at the run page", async () => {
    const t = await setup();
    const { access_token } = await connect(t);
    const source = t.repo.createSource(t.owner, {
      pluginId: "jmap-mailbox",
      pluginVersion: 1,
      name: "Newsletters",
      config: {},
    });
    t.repo.setEditionSources(t.owner, t.edition.id, [source.id]);
    t.repo.systemUpsertItems(source.id, [
      {
        id: "2",
        title: "Second",
        publishedAt: Date.UTC(2026, 11, 2),
        html: "<p>b</p>",
        assets: [],
        url: "https://example.com/2",
        author: "Bea",
      },
      { id: "1", title: "First", publishedAt: Date.UTC(2026, 11, 1), html: "<p>a</p>", assets: [] },
    ]);
    const waiting = toolJson(
      await rpc(t, access_token, "tools/call", {
        name: "list_waiting_items",
        arguments: { edition_id: t.edition.id, limit: 1 },
      }),
    );
    expect(waiting).toEqual({
      edition: "Morning reading",
      total: 2,
      items: [
        {
          title: "First",
          source: "Newsletters",
          author: null,
          url: null,
          publishedAt: "2026-12-01T00:00:00.000Z",
        },
      ],
    });
    const other = await rpc(t, access_token, "tools/call", {
      name: "list_waiting_items",
      arguments: { edition_id: "not-mine" },
    });
    expect(other.body.result.isError).toBe(true);

    const built = toolJson(
      await rpc(t, access_token, "tools/call", {
        name: "build_edition",
        arguments: { edition_id: t.edition.id },
      }),
    );
    expect(built.run.url).toBe(`${ORIGIN}/editions/${t.edition.id}/runs/${built.run.id}`);
    await t.app.pipeline.whenIdle();
  });

  test("another user's editions are not found, and banned users lose access", async () => {
    const t = await setup();
    const { access_token } = await connect(t);
    const other = await rpc(t, access_token, "tools/call", {
      name: "build_edition",
      arguments: { edition_id: "not-mine" },
    });
    expect(other.body.result.isError).toBe(true);

    t.db.prepare(`UPDATE "user" SET banned = 1 WHERE id = ?`).run(t.owner);
    expect((await rpc(t, access_token, "tools/list")).status).toBe(401);
  });

  test("garbage tokens and session-style JWTs are refused", async () => {
    const t = await setup();
    expect((await rpc(t, "not-a-jwt", "tools/list")).status).toBe(401);
    // The JWT plugin's session-token route stays disabled.
    expect((await t.app.fetch(get("/api/auth/token"))).status).toBe(404);
  });

  test("disconnecting the app on the account page cuts off its tokens at once", async () => {
    const t = await setup();
    const { access_token, client_id, jar } = await connect(t);
    const account = await (await t.app.fetch(get("/account", { cookie: jar.header() }))).text();
    expect(account).toContain("Connected apps");
    expect(account).toContain("Claude");
    const res = await t.app.fetch(
      post("/account/apps/disconnect", new URLSearchParams({ client_id }), {
        cookie: jar.header(),
      }),
    );
    expect(res.status).toBe(303);
    expect((await rpc(t, access_token, "tools/list")).status).toBe(401);
  });

  test("the token endpoint accepts server-to-server calls, but pages still need our origin", async () => {
    const t = await setup();
    const token = await t.app.fetch(machine("/api/auth/oauth2/token", { grant_type: "x" }, true));
    expect(token.status).not.toBe(403);
    const consent = await t.app.fetch(
      new Request(`${ORIGIN}/api/auth/oauth2/consent`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://evil.example" },
        body: JSON.stringify({ accept: true }),
      }),
    );
    expect(consent.status).toBe(403);
  });
});
