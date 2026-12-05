import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as z from "zod";
import { describe, expect, test } from "vite-plus/test";
import { silentLogger } from "../src/log.ts";
import { createCtx, itemHosts } from "../src/plugins/ctx.ts";
import { HostNotAllowedError } from "../src/plugins/netguard.ts";
import { plugins } from "../src/plugins/registry.ts";
import { SecretStore } from "../src/plugins/secrets.ts";
import {
  defineDelivery,
  defineSource,
  defineTransform,
  type Item,
  RetryableError,
} from "../src/plugins/types.ts";
import {
  checkDelivery,
  checkSource,
  checkTransform,
  describeSourceContract,
  fakeCtx,
  MissingFixtureError,
  sampleEpub,
} from "./kit/plugin-kit.ts";
import { makeTestApp, signInAs } from "./helpers.ts";

const FEED = "https://feed.example.com/feed.json";
const feedBody = (ids: number[]) =>
  JSON.stringify(
    ids.map((id) => ({
      id,
      title: `Post ${id}`,
      date: 1_700_000_000_000 + id,
      html: `<p>${id}</p>`,
    })),
  );
const fixtures = { [FEED]: { body: feedBody([1, 2, 3]), contentType: "application/json" } };
const emptyFixtures = { [FEED]: { body: "[]", contentType: "application/json" } };

type Post = { id: number; title: string; date: number; html: string };

/** A well-behaved source: fetches through ctx.http and uses the cursor. */
const goodFeed = defineSource({
  id: "good-feed",
  version: 1,
  name: "Good feed",
  hosts: ["feed.example.com"],
  config: z.object({ url: z.url() }),
  async pull(ctx, cfg, cursor) {
    const res = await ctx.http.fetch(cfg.url, { accept: ["application/json"] });
    if (res.status >= 500) throw new RetryableError(`upstream ${res.status}`);
    const after = cursor ? Number(cursor) : 0;
    const posts = (res.json() as Post[]).filter((p) => p.id > after);
    const items: Item[] = posts.map((p) => ({
      id: String(p.id),
      title: p.title,
      publishedAt: p.date,
      html: p.html,
      assets: [],
    }));
    const last = posts.at(-1)?.id;
    return { items, cursor: last === undefined ? cursor : String(last) };
  },
});

const variant = (overrides: Partial<typeof goodFeed>) => ({ ...goodFeed, ...overrides });
const opts = { config: { url: FEED }, fixtures, emptyFixtures };

describe("source contract", () => {
  test("a well-behaved source passes", async () => {
    await expect(checkSource(goodFeed, opts)).resolves.toBeUndefined();
  });

  test.each([
    [
      "contacts a host off its allowlist",
      variant({
        async pull(ctx) {
          await ctx.http.fetch("https://tracker.example.org/pixel");
          return { items: [] };
        },
      }),
      HostNotAllowedError,
    ],
    [
      "has unstable ids",
      variant({
        async pull(ctx, cfg) {
          const r = await goodFeed.pull(ctx, cfg);
          return { items: r.items.map((i) => ({ ...i, id: randomUUID() })) };
        },
      }),
      /stable/,
    ],
    [
      "repeats ids within a pull",
      variant({
        async pull(ctx, cfg) {
          const r = await goodFeed.pull(ctx, cfg);
          return { items: [...r.items, r.items[0]] };
        },
      }),
      /unique/,
    ],
    [
      "ignores its cursor",
      variant({
        async pull(ctx, cfg) {
          const r = await goodFeed.pull(ctx, cfg);
          return { ...r, cursor: "anything" };
        },
      }),
      /must not repeat/,
    ],
    [
      "throws on empty results",
      variant({
        async pull(ctx, cfg, cursor) {
          const r = await goodFeed.pull(ctx, cfg, cursor);
          if (r.items.length === 0 && !cursor) throw new Error("nothing here");
          return r;
        },
      }),
      /nothing here/,
    ],
    [
      "ignores ctx.signal",
      variant({
        // Never looks at ctx.signal (and never fetches, so nothing else stops it).
        async pull() {
          return { items: [{ id: "1", title: "t", publishedAt: 1, html: "", assets: [] }] };
        },
      }),
      /resolved/,
      { emptyFixtures: undefined },
    ],
    [
      "returns a bad item shape",
      variant({
        async pull(ctx, cfg) {
          const r = await goodFeed.pull(ctx, cfg);
          return { items: r.items.map((i) => ({ ...i, publishedAt: Number.NaN })) };
        },
      }),
      /publishedAt/,
    ],
  ] as [string, typeof goodFeed, RegExp | typeof Error, Partial<typeof opts>?][])(
    "fails a source that %s",
    async (_name, plugin, error, extra) => {
      await expect(checkSource(plugin, { ...opts, ...extra })).rejects.toThrow(error);
    },
  );
});

describe("transform contract", () => {
  const item: Item = {
    id: "x",
    title: "T",
    publishedAt: 1,
    url: "https://news.example.net/story",
    html: `<p><img src="https://img.example.net/a.png"></p>`,
    assets: [],
  };
  const fetchesImage = defineTransform({
    id: "fetch-image",
    version: 1,
    name: "Fetch image",
    hosts: [],
    hostsFromItem: true,
    async apply(ctx, it) {
      const res = await ctx.http.fetch("https://img.example.net/a.png");
      return {
        ...it,
        assets: [{ ref: "https://img.example.net/a.png", mime: "image/png", data: res.bytes }],
      };
    },
  });
  const imgFixtures = {
    "https://img.example.net/a.png": { body: new Uint8Array([1]), contentType: "image/png" },
  };

  test("a transform that reaches the item's own hosts passes", async () => {
    expect(itemHosts(item).sort()).toEqual(["img.example.net", "news.example.net"]);
    await expect(
      checkTransform(fetchesImage, { item, fixtures: imgFixtures }),
    ).resolves.toBeUndefined();
  });

  test("a transform that changes the item id fails", async () => {
    const bad = {
      ...fetchesImage,
      apply: async (_c: unknown, it: Item) => ({ ...it, id: "other" }),
    };
    await expect(checkTransform(bad, { item })).rejects.toThrow(/keep the item id/);
  });

  test("without hostsFromItem, the item's hosts are off limits", async () => {
    const bad = { ...fetchesImage, hostsFromItem: false };
    await expect(checkTransform(bad, { item, fixtures: imgFixtures })).rejects.toThrow(
      HostNotAllowedError,
    );
  });
});

describe("delivery contract", () => {
  const api = defineDelivery({
    id: "api-delivery",
    version: 1,
    name: "API",
    hosts: ["api.example.com"],
    config: z.object({ to: z.email() }),
    secrets: ["token"],
    async send(ctx, cfg, epub) {
      const token = await ctx.secrets.get("token");
      await ctx.http.fetch("https://api.example.com/send", {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ to: cfg.to, name: epub.filename }),
      });
    },
  });
  const deliveryFixtures = { "https://api.example.com/send": { status: 202 } };

  test("a well-behaved delivery passes and its requests are recorded", async () => {
    await expect(
      checkDelivery(api, {
        config: { to: "a@example.com" },
        epub: sampleEpub,
        fixtures: deliveryFixtures,
        secrets: { token: "t" },
      }),
    ).resolves.toBeUndefined();
    const f = fakeCtx({ hosts: api.hosts, fixtures: deliveryFixtures, secrets: { token: "t" } });
    await api.send(f.ctx, { to: "a@example.com" }, sampleEpub);
    expect(f.requests).toEqual([
      expect.objectContaining({
        method: "POST",
        url: "https://api.example.com/send",
        headers: { authorization: "Bearer t" },
      }),
    ]);
  });

  test("a request without a fixture fails instead of reaching the network", async () => {
    await expect(
      checkDelivery(api, { config: { to: "a@example.com" }, epub: sampleEpub }),
    ).rejects.toThrow(MissingFixtureError);
  });
});

describe("real ctx", () => {
  test("kv and secrets are scoped to the instance; http uses the plugin's hosts", async () => {
    const { db, auth } = await makeTestApp();
    const { user } = await signInAs(auth, { email: "ada@example.com" });
    const secrets = new SecretStore(db, [randomBytes(32)]);
    secrets.set(user.id, "inst-1", "token", "s1");
    const deps = { db, secrets, log: silentLogger };
    const signal = new AbortController().signal;
    const a = createCtx(deps, { plugin: goodFeed, ownerId: user.id, instanceId: "inst-1", signal });
    const b = createCtx(deps, { plugin: goodFeed, ownerId: user.id, instanceId: "inst-2", signal });
    await a.kv.set("cursor", "3");
    expect(await a.kv.get("cursor")).toBe("3");
    expect(await b.kv.get("cursor")).toBeUndefined();
    expect(await a.secrets.get("token")).toBe("s1");
    expect(await b.secrets.get("token")).toBeUndefined();
    await expect(a.http.fetch("https://elsewhere.example.org/")).rejects.toThrow(
      HostNotAllowedError,
    );
  });
});

// The kit's own suite registration, as a plugin's test file would use it.
describeSourceContract(goodFeed, opts);

describe("first-party plugins", () => {
  test("every registered plugin has a contract test", () => {
    const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "plugins");
    for (const p of plugins)
      expect(existsSync(path.join(dir, `${p.id}.test.ts`)), `test/plugins/${p.id}.test.ts`).toBe(
        true,
      );
  });
});
