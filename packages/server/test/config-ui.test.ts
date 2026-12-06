import * as z from "zod";
import { describe, expect, test } from "vite-plus/test";
import { createRegistry } from "../src/plugins/registry.ts";
import type { AnyPlugin } from "../src/plugins/types.ts";
import { humanize, readFields, schemaFields } from "../src/web/forms.ts";
import { fakeDelivery, fakeFeed } from "./fixtures/plugins.ts";
import { get, makeTestApp, post, signInAs } from "./helpers.ts";

const squash = async (res: Response) => (await res.text()).replace(/\s+/g, " ");
const form = (entries: [string, string][]) => new URLSearchParams(entries);

describe("schema-generated fields", () => {
  test("describe every supported type", () => {
    expect(schemaFields(fakeFeed.config)).toEqual([
      {
        name: "url",
        kind: "string",
        label: "URL",
        description: "Feed URL",
        required: true,
        default: undefined,
        format: "uri",
        maxLength: undefined,
      },
      {
        name: "maxItems",
        kind: "integer",
        label: "Max items",
        description: undefined,
        required: false,
        default: 10,
        min: 1,
        max: 50,
      },
      {
        name: "includeImages",
        kind: "boolean",
        label: "Include images",
        description: undefined,
        required: false,
        default: true,
      },
      {
        name: "mode",
        kind: "enum",
        label: "Mode",
        description: undefined,
        required: false,
        default: "full",
        options: ["full", "summary"],
      },
      {
        name: "tags",
        kind: "string-array",
        label: "Tags",
        description: undefined,
        required: false,
        default: [],
      },
      {
        name: "label",
        kind: "string",
        label: "Label",
        description: undefined,
        required: false,
        default: undefined,
        format: undefined,
        maxLength: 20,
      },
    ]);
  });

  test("unsupported shapes are refused, and the registry refuses such plugins at boot", () => {
    const nested = z.object({ inner: z.object({ a: z.string() }) });
    expect(() => schemaFields(nested)).toThrow(/doesn't support/);
    expect(() => schemaFields(z.string())).toThrow(/z.object/);
    const bad = { ...fakeFeed, id: "bad", config: nested } as unknown as AnyPlugin;
    expect(() => createRegistry([bad])).toThrow(/can't be shown as a form/);
  });

  test("read submitted values for the schema", () => {
    const fields = schemaFields(fakeFeed.config);
    const values = readFields(
      fields,
      form([
        ["cfg.url", " https://feed.example.com/rss "],
        ["cfg.maxItems", "5"],
        ["cfg.tags", "a\n\n b \r\nc"],
        ["cfg.label", ""],
      ]),
    );
    expect(values).toEqual({
      url: "https://feed.example.com/rss",
      maxItems: 5,
      includeImages: false,
      tags: ["a", "b", "c"],
    });
    expect(fakeFeed.config.parse(values)).toMatchObject({ mode: "full", maxItems: 5 });
  });
});

async function setup() {
  const t = await makeTestApp();
  const ada = await signInAs(t.auth, { email: "ada@example.com" });
  const bob = await signInAs(t.auth, { email: "bob@example.com" });
  return { ...t, ada, bob };
}

const sourceForm = (overrides: Record<string, string> = {}) =>
  new URLSearchParams({
    name: "My feed",
    "cfg.url": "https://feed.example.com/rss",
    "cfg.maxItems": "20",
    "cfg.includeImages": "on",
    "cfg.mode": "summary",
    "cfg.tags": "tech\nnews",
    "secret.apiToken": "tok-123-secret",
    pollIntervalMinutes: "30",
    enabled: "on",
    ...overrides,
  });

describe("source pages", () => {
  test("require a session", async () => {
    const { app } = await setup();
    const res = await app.fetch(get("/sources/new?plugin=fake-feed"));
    expect(res.headers.get("location")).toBe("/sign-in?next=%2Fsources%2Fnew%3Fplugin%3Dfake-feed");
  });

  test("render a generated form for the plugin", async () => {
    const { app, ada } = await setup();
    const list = await squash(await app.fetch(get("/sources", { cookie: ada.cookie })));
    expect(list).toContain(`href="/sources/new?plugin=fake-feed"`);
    const body = await squash(
      await app.fetch(get("/sources/new?plugin=fake-feed", { cookie: ada.cookie })),
    );
    expect(body).toContain(`<form method="post" action="/sources?plugin=fake-feed"`);
    expect(body).toMatch(/name="cfg.url" type="url" value="" required/);
    expect(body).toMatch(
      /name="cfg.maxItems" type="number" inputmode="numeric" step="1" min="1" max="50" value="10"/,
    );
    expect(body).toMatch(/name="cfg.includeImages" type="checkbox" checked/);
    expect(body).toMatch(/<option value="full" selected>full<\/option>/);
    expect(body).toContain(`<textarea id="cfg-tags" name="cfg.tags" rows="3"></textarea>`);
    expect(body).toMatch(/name="secret.apiToken" type="password"/);
    expect((await app.fetch(get("/sources/new?plugin=nope", { cookie: ada.cookie }))).status).toBe(
      404,
    );
  });

  test("create validates with the plugin's schema and stores secrets encrypted", async () => {
    const { app, ada, repo, secrets, db } = await setup();
    const bad = await app.fetch(
      post(
        "/sources?plugin=fake-feed",
        sourceForm({ "cfg.url": "not a url", "cfg.maxItems": "99", name: "" }),
        {
          cookie: ada.cookie,
        },
      ),
    );
    expect(bad.status).toBe(400);
    const badBody = await squash(bad);
    expect(badBody).toContain("Please fix the highlighted fields");
    expect(badBody).toContain(`value="not a url"`);
    expect(badBody).not.toContain("tok-123-secret");
    expect(repo.listSources(ada.user.id)).toHaveLength(0);

    const res = await app.fetch(
      post("/sources?plugin=fake-feed", sourceForm(), { cookie: ada.cookie }),
    );
    expect(res.status).toBe(303);
    const [source] = repo.listSources(ada.user.id);
    expect(res.headers.get("location")).toBe(`/sources/${source.id}`);
    expect(source).toMatchObject({
      name: "My feed",
      pluginId: "fake-feed",
      pollIntervalMinutes: 30,
      config: {
        url: "https://feed.example.com/rss",
        maxItems: 20,
        includeImages: true,
        mode: "summary",
        tags: ["tech", "news"],
      },
    });
    expect(secrets.get(ada.user.id, source.id, "apiToken")).toBe("tok-123-secret");
    expect(JSON.stringify(db.prepare("SELECT * FROM plugin_secret").all())).not.toContain(
      "tok-123",
    );

    // The edit page shows that a secret is saved, never its value.
    const edit = await squash(
      await app.fetch(get(`/sources/${source.id}`, { cookie: ada.cookie })),
    );
    expect(edit).toContain(`<span class="badge">saved</span>`);
    expect(edit).not.toContain("tok-123-secret");
    expect(edit).toContain(`value="https://feed.example.com/rss"`);
  });

  test("update: an empty secret keeps the saved value; clearing removes it", async () => {
    const { app, ada, repo, secrets } = await setup();
    await app.fetch(post("/sources?plugin=fake-feed", sourceForm(), { cookie: ada.cookie }));
    const [source] = repo.listSources(ada.user.id);
    await app.fetch(
      post(`/sources/${source.id}`, sourceForm({ "secret.apiToken": "", name: "Renamed" }), {
        cookie: ada.cookie,
      }),
    );
    expect(repo.getSource(ada.user.id, source.id)?.name).toBe("Renamed");
    expect(secrets.get(ada.user.id, source.id, "apiToken")).toBe("tok-123-secret");
    await app.fetch(
      post(
        `/sources/${source.id}`,
        sourceForm({ "secret.apiToken": "", "clear-secret.apiToken": "on" }),
        { cookie: ada.cookie },
      ),
    );
    expect(secrets.get(ada.user.id, source.id, "apiToken")).toBeUndefined();
  });

  test("another user can't see, change or delete a source", async () => {
    const { app, ada, bob, repo } = await setup();
    await app.fetch(post("/sources?plugin=fake-feed", sourceForm(), { cookie: ada.cookie }));
    const [source] = repo.listSources(ada.user.id);
    expect((await app.fetch(get(`/sources/${source.id}`, { cookie: bob.cookie }))).status).toBe(
      404,
    );
    expect(
      (
        await app.fetch(
          post(`/sources/${source.id}`, sourceForm({ name: "pwned" }), { cookie: bob.cookie }),
        )
      ).status,
    ).toBe(404);
    expect(
      (await app.fetch(post(`/sources/${source.id}/delete`, form([]), { cookie: bob.cookie })))
        .status,
    ).toBe(404);
    expect(await squash(await app.fetch(get("/sources", { cookie: bob.cookie })))).not.toContain(
      "My feed",
    );
    expect(repo.getSource(ada.user.id, source.id)?.name).toBe("My feed");
  });

  test("delete removes the source and its secrets", async () => {
    const { app, ada, repo, secrets } = await setup();
    await app.fetch(post("/sources?plugin=fake-feed", sourceForm(), { cookie: ada.cookie }));
    const [source] = repo.listSources(ada.user.id);
    const res = await app.fetch(
      post(`/sources/${source.id}/delete`, form([]), { cookie: ada.cookie }),
    );
    expect(res.headers.get("location")).toBe("/sources");
    expect(repo.listSources(ada.user.id)).toEqual([]);
    expect(secrets.names(ada.user.id, source.id)).toEqual([]);
  });
});

const REPEATABLE = new Set(["source", "transform"]);
function editionForm(entries: [string, string][]) {
  const f = form([
    ["name", "Morning"],
    ["enabled", "on"],
    ["schedule.kind", "daily"],
    ["schedule.time", "06:30"],
    ["schedule.weekday", "1"],
    ["schedule.timeZone", "America/Denver"],
    ["threshold", "15"],
    ["cfg.to", "ada@kindle.com"],
    ["secret.password", "app-password"],
  ]);
  for (const [k, v] of entries) {
    if (REPEATABLE.has(k)) f.append(k, v);
    else f.set(k, v);
  }
  return f;
}

describe("edition pages", () => {
  test("create with sources, transforms, schedule and delivery config", async () => {
    const { app, ada, bob, repo, secrets } = await setup();
    const mine = repo.createSource(ada.user.id, {
      pluginId: "fake-feed",
      pluginVersion: 1,
      name: "Mine",
      config: { url: "https://feed.example.com" },
    });
    const theirs = repo.createSource(bob.user.id, {
      pluginId: "fake-feed",
      pluginVersion: 1,
      name: "Theirs",
      config: { url: "https://feed.example.com" },
    });

    const page = await squash(
      await app.fetch(get("/editions/new?delivery=fake-delivery", { cookie: ada.cookie })),
    );
    expect(page).toContain(`value="${mine.id}"`);
    expect(page).not.toContain(theirs.id);
    expect(page).toContain(`name="transform" value="fake-upper"`);
    expect(page).toMatch(/name="cfg.to" type="email"/);

    const res = await app.fetch(
      post(
        "/editions?delivery=fake-delivery",
        editionForm([
          ["source", mine.id],
          ["source", theirs.id],
          ["transform", "fake-upper"],
        ]),
        { cookie: ada.cookie },
      ),
    );
    expect(res.status).toBe(303);
    const [edition] = repo.listEditions(ada.user.id);
    expect(edition).toMatchObject({
      name: "Morning",
      transforms: ["fake-upper"],
      deliveryPluginId: "fake-delivery",
      deliveryConfig: { to: "ada@kindle.com" },
      trigger: {
        schedule: { kind: "daily", time: "06:30", timeZone: "America/Denver" },
        threshold: 15,
      },
    });
    expect(repo.editionSourceIds(ada.user.id, edition.id)).toEqual([mine.id]);
    expect(secrets.get(ada.user.id, edition.id, "password")).toBe("app-password");

    const home = await squash(await app.fetch(get("/", { cookie: ada.cookie })));
    expect(home).toContain("daily at 06:30 (America/Denver) or at 15 new items");
    expect(edition?.nextRunAt).toBeGreaterThan(Date.now());
    expect(home).toMatch(/new items · next \w{3} \d{1,2} \w{3}, 06:30/);
  });

  test("invalid schedule, delivery config or transform re-renders with errors", async () => {
    const { app, ada, repo } = await setup();
    for (const entries of [
      [["schedule.time", "25:99"]],
      [["schedule.timeZone", "Mars/Olympus"]],
      [["cfg.to", "not-an-email"]],
      [["transform", "not-installed"]],
      [["threshold", "0"]],
    ] as [string, string][][]) {
      const res = await app.fetch(
        post("/editions?delivery=fake-delivery", editionForm(entries), { cookie: ada.cookie }),
      );
      expect(res.status, JSON.stringify(entries)).toBe(400);
      expect(await squash(res)).toContain(`class="error"`);
    }
    expect(repo.listEditions(ada.user.id)).toEqual([]);
  });

  test("another user can't see, change or delete an edition", async () => {
    const { app, ada, bob, repo } = await setup();
    await app.fetch(
      post("/editions?delivery=fake-delivery", editionForm([]), { cookie: ada.cookie }),
    );
    const [edition] = repo.listEditions(ada.user.id);
    expect((await app.fetch(get(`/editions/${edition.id}`, { cookie: bob.cookie }))).status).toBe(
      404,
    );
    expect(
      (await app.fetch(post(`/editions/${edition.id}`, editionForm([]), { cookie: bob.cookie })))
        .status,
    ).toBe(404);
    expect(
      (await app.fetch(post(`/editions/${edition.id}/delete`, form([]), { cookie: bob.cookie })))
        .status,
    ).toBe(404);
    const res = await app.fetch(
      post(`/editions/${edition.id}/delete`, form([]), { cookie: ada.cookie }),
    );
    expect(res.headers.get("location")).toBe("/editions");
    expect(repo.listEditions(ada.user.id)).toEqual([]);
  });

  test("the delivery plugin's secrets are write-only too", async () => {
    const { app, ada, repo } = await setup();
    await app.fetch(
      post("/editions?delivery=fake-delivery", editionForm([]), { cookie: ada.cookie }),
    );
    const [edition] = repo.listEditions(ada.user.id);
    const body = await squash(
      await app.fetch(get(`/editions/${edition.id}`, { cookie: ada.cookie })),
    );
    expect(body).not.toContain("app-password");
    expect(body).toContain(`<span class="badge">saved</span>`);
    expect(body).toMatch(/<option value="daily" selected>/);
    expect(body).toContain(fakeDelivery.name);
  });
});

describe("labels", () => {
  test("field names become labels with acronyms in capitals", () => {
    expect(humanize("sessionUrl")).toBe("Session URL");
    expect(humanize("apiToken")).toBe("API token");
    expect(humanize("max_per_pull")).toBe("Max per pull");
    expect(humanize("JMAPSessionURL")).toBe("JMAP session URL");
    expect(humanize("moveTo")).toBe("Move to");
  });
});
