/**
 * Contract test kit for plugins. A plugin's suite is a few lines:
 *
 *   describeSourceContract(myFeed, {
 *     config: { url: "https://example.com/feed" },
 *     fixtures: { "https://example.com/feed": { body: rss, contentType: "application/rss+xml" } },
 *     emptyFixtures: { "https://example.com/feed": { body: emptyRss, contentType: "application/rss+xml" } },
 *   });
 *
 * The fake ctx never touches the network: a request without a fixture
 * fails the test, and so does any host off the plugin's allowlist.
 */
import { describe, expect, test } from "vite-plus/test";
import { itemHosts } from "../../src/plugins/ctx.ts";
import { HostNotAllowedError, isHostAllowed } from "../../src/plugins/netguard.ts";
import type {
  Ctx,
  DeliveryPlugin,
  EditionFiles,
  Epub,
  HttpRequestOptions,
  HttpResponse,
  Item,
  SourcePlugin,
  TransformPlugin,
} from "../../src/plugins/types.ts";
import { silentLogger } from "../../src/log.ts";

export interface Fixture {
  status?: number;
  body?: string | Uint8Array;
  contentType?: string;
  headers?: Record<string, string>;
}

/** URL → canned response, or a function for request-dependent answers. */
export type Fixtures = Record<string, Fixture | ((req: RecordedRequest) => Fixture)>;

export interface RecordedRequest {
  url: string;
  host: string;
  method: string;
  headers: Record<string, string>;
  body?: string | Uint8Array;
}

export interface FakeCtxOptions {
  hosts: readonly string[];
  fixtures?: Fixtures;
  secrets?: Record<string, string>;
  kv?: Map<string, string>;
  signal?: AbortSignal;
  files?: EditionFiles;
}

export class MissingFixtureError extends Error {
  override name = "MissingFixtureError";
}

/** A Ctx backed by fixtures and in-memory kv and secrets, recording every request. */
export function fakeCtx(opts: FakeCtxOptions) {
  const requests: RecordedRequest[] = [];
  const kv = opts.kv ?? new Map<string, string>();
  const signal = opts.signal ?? new AbortController().signal;
  const files = new Map<string, Uint8Array>();
  const ctx: Ctx = {
    signal,
    log: silentLogger,
    secrets: { get: async (name) => opts.secrets?.[name] },
    kv: {
      get: async (k) => kv.get(k),
      set: async (k, v) => void kv.set(k, v),
      delete: async (k) => void kv.delete(k),
    },
    files: opts.files ?? {
      save: async (name, bytes) => {
        files.set(name, bytes);
        return `epubs/${name}`;
      },
      prune: async () => {},
    },
    http: {
      async fetch(input, init: HttpRequestOptions = {}): Promise<HttpResponse> {
        signal.throwIfAborted();
        const url = new URL(input);
        if (url.protocol !== "https:" && url.protocol !== "http:")
          throw new HostNotAllowedError(`Unsupported protocol ${url.protocol}`);
        if (!isHostAllowed(url.hostname, opts.hosts))
          throw new HostNotAllowedError(`Host not on allowlist: ${url.hostname}`);
        const req: RecordedRequest = {
          url: url.toString(),
          host: url.hostname,
          method: init.method ?? "GET",
          headers: init.headers ?? {},
          body: init.body,
        };
        requests.push(req);
        const entry = opts.fixtures?.[req.url];
        if (!entry) throw new MissingFixtureError(`No fixture for ${req.method} ${req.url}`);
        const fixture = typeof entry === "function" ? entry(req) : entry;
        // Yield once so an abort during the "request" is observable.
        await new Promise((resolve) => setImmediate(resolve));
        signal.throwIfAborted();
        const bytes =
          typeof fixture.body === "string"
            ? new TextEncoder().encode(fixture.body)
            : (fixture.body ?? new Uint8Array());
        if (bytes.length > (init.maxBytes ?? 10 * 1024 * 1024))
          throw new Error("Response too large");
        const contentType = fixture.contentType ?? "text/plain";
        if (init.accept && !init.accept.some((p) => contentType.toLowerCase().startsWith(p)))
          throw new Error(`Unexpected content type "${contentType}"`);
        const headers = new Headers({ ...fixture.headers, "content-type": contentType });
        return {
          status: fixture.status ?? 200,
          url: req.url,
          headers,
          contentType,
          bytes,
          text: () => new TextDecoder().decode(bytes),
          json: () => JSON.parse(new TextDecoder().decode(bytes)) as unknown,
        };
      },
    },
  };
  return { ctx, requests, kv, files };
}

function assertItemShape(item: Item): void {
  expect(typeof item.id, "item.id").toBe("string");
  expect(item.id.length, "item.id is empty").toBeGreaterThan(0);
  expect(typeof item.title, "item.title").toBe("string");
  expect(Number.isFinite(item.publishedAt), "item.publishedAt is epoch ms").toBe(true);
  expect(typeof item.html, "item.html").toBe("string");
  expect(Array.isArray(item.assets), "item.assets").toBe(true);
  for (const a of item.assets) {
    expect(typeof a.ref, "asset.ref").toBe("string");
    expect(a.mime, "asset.mime").toMatch(/^[\w.+-]+\/[\w.+-]+/);
  }
}

function assertHosts(requests: RecordedRequest[], hosts: readonly string[]): void {
  for (const r of requests) expect(isHostAllowed(r.host, hosts), `contacted ${r.host}`).toBe(true);
}

async function expectAbortHonored(run: (signal: AbortSignal) => Promise<unknown>): Promise<void> {
  const controller = new AbortController();
  controller.abort(new Error("aborted by test"));
  await expect(run(controller.signal), "must reject when ctx.signal is aborted").rejects.toThrow();
}

export interface SourceContractOptions {
  config: unknown;
  fixtures: Fixtures;
  /** Fixtures for which the source has nothing new. */
  emptyFixtures?: Fixtures;
  secrets?: Record<string, string>;
  /** Set false for sources whose cursor doesn't filter already-seen items. */
  cursorSkipsSeen?: boolean;
}

/** Run the source contract; throws on the first violation. */
export async function checkSource(plugin: SourcePlugin, opts: SourceContractOptions) {
  const cfg = plugin.config.parse(opts.config);
  const pull = (fixtures: Fixtures, cursor?: string, signal?: AbortSignal) => {
    const f = fakeCtx({ hosts: plugin.hosts, fixtures, secrets: opts.secrets, signal });
    return plugin.pull(f.ctx, cfg, cursor).then((result) => ({ result, requests: f.requests }));
  };

  const first = await pull(opts.fixtures);
  expect(first.result.items.length, "pull returned no items from the fixtures").toBeGreaterThan(0);
  first.result.items.forEach(assertItemShape);
  const ids = first.result.items.map((i) => i.id);
  expect(new Set(ids).size, "item ids must be unique within a pull").toBe(ids.length);
  assertHosts(first.requests, plugin.hosts);

  const again = await pull(opts.fixtures);
  expect(
    again.result.items.map((i) => i.id),
    "item ids must be stable across pulls",
  ).toEqual(ids);

  if (first.result.cursor !== undefined) {
    expect(typeof first.result.cursor, "cursor").toBe("string");
    const next = await pull(opts.fixtures, first.result.cursor);
    if (opts.cursorSkipsSeen !== false) {
      const repeated = next.result.items.filter((i) => ids.includes(i.id)).map((i) => i.id);
      expect(repeated, "pulling with the returned cursor must not repeat items").toEqual([]);
    }
  }

  if (opts.emptyFixtures) {
    const empty = await pull(opts.emptyFixtures);
    expect(empty.result.items, "empty results must be an empty list").toEqual([]);
  }

  await expectAbortHonored((signal) => pull(opts.fixtures, undefined, signal));
}

export interface TransformContractOptions {
  item: Item;
  fixtures?: Fixtures;
}

export async function checkTransform(plugin: TransformPlugin, opts: TransformContractOptions) {
  const hosts = [...plugin.hosts, ...(plugin.hostsFromItem ? itemHosts(opts.item) : [])];
  const f = fakeCtx({ hosts, fixtures: opts.fixtures });
  const out = await plugin.apply(f.ctx, structuredClone(opts.item));
  assertItemShape(out);
  expect(out.id, "a transform must keep the item id").toBe(opts.item.id);
  assertHosts(f.requests, hosts);
  if (f.requests.length > 0)
    await expectAbortHonored((signal) =>
      plugin.apply(
        fakeCtx({ hosts, fixtures: opts.fixtures, signal }).ctx,
        structuredClone(opts.item),
      ),
    );
}

export interface DeliveryContractOptions {
  config: unknown;
  epub: Epub;
  fixtures?: Fixtures;
  secrets?: Record<string, string>;
}

export async function checkDelivery(plugin: DeliveryPlugin, opts: DeliveryContractOptions) {
  const cfg = plugin.config.parse(opts.config);
  const f = fakeCtx({ hosts: plugin.hosts, fixtures: opts.fixtures, secrets: opts.secrets });
  await plugin.send(f.ctx, cfg, opts.epub);
  assertHosts(f.requests, plugin.hosts);
  await expectAbortHonored((signal) =>
    plugin.send(
      fakeCtx({ hosts: plugin.hosts, fixtures: opts.fixtures, secrets: opts.secrets, signal }).ctx,
      cfg,
      opts.epub,
    ),
  );
}

/** Register the source contract as a Vitest suite. */
export function describeSourceContract(plugin: SourcePlugin, opts: SourceContractOptions) {
  describe(`source contract: ${plugin.id}`, () => {
    test("meets the source contract", () => checkSource(plugin, opts));
  });
}

export function describeTransformContract(plugin: TransformPlugin, opts: TransformContractOptions) {
  describe(`transform contract: ${plugin.id}`, () => {
    test("meets the transform contract", () => checkTransform(plugin, opts));
  });
}

export function describeDeliveryContract(plugin: DeliveryPlugin, opts: DeliveryContractOptions) {
  describe(`delivery contract: ${plugin.id}`, () => {
    test("meets the delivery contract", () => checkDelivery(plugin, opts));
  });
}

/** A tiny valid-looking EPUB for delivery tests (not a real book). */
export const sampleEpub: Epub = {
  filename: "sample.epub",
  title: "Sample",
  bytes: new TextEncoder().encode("PK fake epub bytes"),
};
