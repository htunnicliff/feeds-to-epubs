import { describe, expect, it } from "vite-plus/test";
import * as z from "zod";
import { MANUAL_TRIGGER } from "../src/core/trigger.ts";
import { readZip } from "../src/core/epub/zip.ts";
import {
  defineDelivery,
  defineSource,
  defineTransform,
  type Epub,
  type Item,
  PermanentError,
} from "../src/plugins/types.ts";
import { get, makeTestApp, post, signInAs } from "./helpers.ts";

const empty = z.object({});

function scripted() {
  const state = {
    items: [] as Item[],
    pullError: null as Error | null,
    acknowledged: [] as string[],
    delivered: [] as Epub[],
    deliveryError: null as Error | null,
    /** Resolve to let a blocked delivery finish. */
    gate: null as Promise<void> | null,
    /** Pulls in progress now, and the most at once. */
    pulling: 0,
    maxPulling: 0,
  };
  const source = defineSource({
    id: "script-feed",
    version: 1,
    name: "Scripted feed",
    hosts: [],
    config: empty,
    async pull(_ctx, _cfg, cursor) {
      state.maxPulling = Math.max(state.maxPulling, ++state.pulling);
      await new Promise((r) => setTimeout(r, 5));
      state.pulling--;
      if (state.pullError) throw state.pullError;
      const after = Number(cursor ?? 0);
      const items = state.items.slice(after);
      return { items, cursor: String(state.items.length) };
    },
    async acknowledge(_ctx, _cfg, ids) {
      state.acknowledged.push(...ids);
    },
  });
  const upper = defineTransform({
    id: "upper",
    version: 1,
    name: "Upper",
    hosts: [],
    async apply(_ctx, item) {
      return { ...item, title: item.title.toUpperCase() };
    },
  });
  const broken = defineTransform({
    id: "broken",
    version: 1,
    name: "Broken",
    hosts: [],
    async apply() {
      throw new Error("transform exploded");
    },
  });
  const delivery = defineDelivery({
    id: "script-delivery",
    version: 1,
    name: "Scripted delivery",
    hosts: [],
    config: empty,
    async send(_ctx, _cfg, epub) {
      if (state.gate) await state.gate;
      if (state.deliveryError) throw state.deliveryError;
      state.delivered.push(epub);
      return { message: `got ${epub.filename}` };
    },
  });
  return { state, plugins: [source, upper, broken, delivery] };
}

const item = (n: number): Item => ({
  id: `item-${n}`,
  title: `Story ${n}`,
  publishedAt: Date.UTC(2026, 11, n),
  html: `<p>Body ${n}</p>`,
  assets: [],
});

async function setup(transforms: string[] = []) {
  const s = scripted();
  const t = await makeTestApp({ plugins: s.plugins });
  const ada = await signInAs(t.auth, { email: "ada@example.com" });
  const owner = ada.user.id;
  const source = t.repo.createSource(owner, {
    pluginId: "script-feed",
    pluginVersion: 1,
    name: "Letters",
    config: {},
  });
  const edition = t.repo.createEdition(owner, {
    name: "Daily",
    trigger: MANUAL_TRIGGER,
    transforms,
    deliveryPluginId: "script-delivery",
    deliveryConfig: {},
    nextRunAt: null,
  });
  t.repo.setEditionSources(owner, edition.id, [source.id]);
  const pipeline = t.app.pipeline;
  return { ...t, ...s, ada, owner, source, edition, pipeline };
}

describe("edition pipeline", () => {
  it("pulls, builds and delivers, then marks items as sent", async () => {
    const t = await setup(["upper"]);
    t.state.items.push(item(1), item(2));
    const run = await t.pipeline.runEdition(t.edition, "manual");
    expect(run).toMatchObject({ status: "success", itemCount: 2, error: null });
    expect(t.state.delivered).toHaveLength(1);
    expect(t.state.delivered[0]?.title).toMatch(/^Daily/);
    expect(t.state.acknowledged).toEqual(["item-1", "item-2"]);
    expect(t.repo.systemCountUnsent(t.edition.id)).toBe(0);
    expect(run?.log).toContain('Source "Letters": 2 new items');
    expect(run?.log).toContain("got ");
  });

  it("numbers each book in the edition's series and gives it a cover", async () => {
    const t = await setup();
    t.state.items.push(item(1));
    await t.pipeline.runEdition(t.edition, "manual");
    t.state.items.push(item(2));
    const run = await t.pipeline.runEdition(t.edition, "manual");
    expect(run?.log).not.toContain("Cover failed");
    const opfs = t.state.delivered.map(
      (e) => readZip(e.bytes).get("OEBPS/content.opf")?.toString() ?? "",
    );
    expect(opfs[0]).toContain(`<meta name="calibre:series" content="Daily"/>`);
    expect(opfs[0]).toContain(`<meta name="calibre:series_index" content="1"/>`);
    expect(opfs[1]).toContain(`<meta name="calibre:series_index" content="2"/>`);
    expect(opfs[1]).toContain(`properties="cover-image"`);
    const png = readZip(t.state.delivered[1].bytes).get("OEBPS/images/cover.png");
    expect(png?.subarray(1, 4).toString()).toBe("PNG");
  });

  it("titles a second book on the same day with the time too", async () => {
    const t = await setup();
    t.state.items.push(item(1));
    await t.pipeline.runEdition(t.edition, "manual");
    t.state.items.push(item(2));
    await t.pipeline.runEdition(t.edition, "manual");
    const [first, second] = t.state.delivered.map((e) => e.title);
    expect(first).toMatch(/^Daily for \w+day, the \d+\w\w of \w+, \d{4}$/);
    expect(second).toMatch(new RegExp(`^${first} at \\d\\d:\\d\\d$`));
  });

  it("skips an edition with nothing new instead of sending it", async () => {
    const t = await setup();
    const run = await t.pipeline.runEdition(t.edition, "manual");
    expect(run?.status).toBe("skipped");
    expect(t.state.delivered).toEqual([]);
  });

  it("never sends an item twice, even if the source repeats it", async () => {
    const t = await setup();
    t.state.items.push(item(1));
    await t.pipeline.runEdition(t.edition, "manual");
    // Source forgets its cursor and returns everything again.
    t.repo.systemRecordPoll(t.source.id, { cursor: "0" });
    t.state.items.push(item(2));
    const run = await t.pipeline.runEdition(t.edition, "manual");
    expect(run?.itemCount).toBe(1);
    expect(t.state.delivered).toHaveLength(2);
  });

  it("keeps items unsent when delivery fails, and sends them next time", async () => {
    const t = await setup();
    t.state.items.push(item(1));
    t.state.deliveryError = new PermanentError("mail server said no");
    const failed = await t.pipeline.runEdition(t.edition, "manual");
    expect(failed).toMatchObject({ status: "failed", error: "mail server said no" });
    expect(t.repo.systemCountUnsent(t.edition.id)).toBe(1);
    expect(t.state.acknowledged).toEqual([]);

    t.state.deliveryError = null;
    const retried = await t.pipeline.runEdition(t.edition, "manual");
    expect(retried).toMatchObject({ status: "success", itemCount: 1 });
  });

  it("pulls an edition's sources at the same time, logging them in order", async () => {
    const t = await setup();
    const more = ["Second", "Third"].map((name) =>
      t.repo.createSource(t.owner, { pluginId: "script-feed", pluginVersion: 1, name, config: {} }),
    );
    t.repo.setEditionSources(t.owner, t.edition.id, [t.source.id, ...more.map((m) => m.id)]);
    const run = await t.pipeline.runEdition(t.edition, "manual");
    expect(t.state.maxPulling).toBe(3);
    const names = t.repo
      .editionSourceIds(t.owner, t.edition.id)
      .map((id) => t.repo.getSource(t.owner, id)?.name);
    const logged = [...(run?.log ?? "").matchAll(/Source "(\w+)"/g)].map((m) => m[1]);
    expect(logged).toEqual(names);
  });

  it("orders the book's sections by source name", async () => {
    const t = await setup();
    const zed = t.repo.createSource(t.owner, {
      pluginId: "script-feed",
      pluginVersion: 1,
      name: "zed's letters",
      config: {},
    });
    const abc = t.repo.createSource(t.owner, {
      pluginId: "script-feed",
      pluginVersion: 1,
      name: "Alpha",
      config: {},
    });
    t.repo.setEditionSources(t.owner, t.edition.id, [zed.id, t.source.id, abc.id]);
    t.state.items.push(item(1));
    await t.pipeline.runEdition(t.edition, "manual");
    const nav = readZip(t.state.delivered[0].bytes).get("OEBPS/nav.xhtml")?.toString() ?? "";
    const order = ["Alpha", "Letters", "zed&#39;s letters", "zed's letters"]
      .map((n) => nav.indexOf(`>${n}</a>`))
      .filter((i) => i >= 0);
    expect(order).toHaveLength(3);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it("still delivers stored items when a source pull fails", async () => {
    const t = await setup();
    t.state.items.push(item(1));
    await t.pipeline.pollSource(t.source);
    t.state.pullError = new Error("feed down");
    const run = await t.pipeline.runEdition(t.edition, "manual");
    expect(run?.status).toBe("success");
    expect(run?.log).toContain('Source "Letters" failed: feed down');
    expect(t.repo.getSource(t.owner, t.source.id)?.lastError).toBe("feed down");
  });

  it("keeps an item as it was when a transform fails", async () => {
    const t = await setup(["broken", "upper"]);
    t.state.items.push(item(1));
    const run = await t.pipeline.runEdition(t.edition, "manual");
    expect(run?.status).toBe("success");
    expect(run?.log).toContain('Transform "Broken" failed on "Story 1": transform exploded');
  });

  it("allows one run per edition at a time", async () => {
    const t = await setup();
    t.state.items.push(item(1));
    const { promise, resolve: release } = Promise.withResolvers<void>();
    t.state.gate = promise;
    const first = t.pipeline.startInBackground(t.edition, "manual");
    expect(first).not.toBeNull();
    expect(t.pipeline.startInBackground(t.edition, "manual")).toBeNull();
    expect(await t.pipeline.runEdition(t.edition, "manual")).toBeNull();
    release();
    await t.pipeline.whenIdle();
    expect(t.repo.getRun(t.owner, first!.id)?.status).toBe("success");
    expect(t.pipeline.startInBackground(t.edition, "manual")).not.toBeNull();
    await t.pipeline.whenIdle();
  });

  it("fails clearly when the delivery plugin is gone", async () => {
    const t = await setup();
    t.state.items.push(item(1));
    const gone = { ...t.edition, deliveryPluginId: "missing" };
    const run = await t.pipeline.runEdition(gone, "manual");
    expect(run).toMatchObject({ status: "failed" });
    expect(run?.error).toMatch(/no longer installed/);
  });
});

describe("Build now and history pages", () => {
  it("Build now starts a run and shows it", async () => {
    const t = await setup();
    t.state.items.push(item(1));
    const res = await t.app.fetch(
      post(`/editions/${t.edition.id}/build`, new URLSearchParams(), { cookie: t.ada.cookie }),
    );
    expect(res.status).toBe(303);
    const location = res.headers.get("location") ?? "";
    expect(location).toMatch(new RegExp(`^/editions/${t.edition.id}/runs/[\\w-]+$`));
    await t.pipeline.whenIdle();

    const page = await (await t.app.fetch(get(location, { cookie: t.ada.cookie }))).text();
    expect(page).toContain(">success</span>");
    expect(page).toContain("1 item to deliver");
    expect(page).not.toContain('http-equiv="refresh"');

    const history = await (
      await t.app.fetch(get(`/editions/${t.edition.id}/runs`, { cookie: t.ada.cookie }))
    ).text();
    expect(history).toContain(`href="${location}"`);
    expect(history.replace(/\s+/g, " ")).toContain("manual · 1 item");
  });

  it("refreshes while a run is in progress", async () => {
    const t = await setup();
    t.state.items.push(item(1));
    const { promise, resolve: release } = Promise.withResolvers<void>();
    t.state.gate = promise;
    const run = t.pipeline.startInBackground(t.edition, "manual")!;
    const page = await (
      await t.app.fetch(get(`/editions/${t.edition.id}/runs/${run.id}`, { cookie: t.ada.cookie }))
    ).text();
    expect(page).toContain('http-equiv="refresh"');
    release();
    await t.pipeline.whenIdle();
  });

  it("is owner-only", async () => {
    const t = await setup();
    const bob = await signInAs(t.auth, { email: "bob@example.com" });
    const run = await t.pipeline.runEdition(t.edition, "manual");
    for (const path of [
      `/editions/${t.edition.id}/runs`,
      `/editions/${t.edition.id}/runs/${run!.id}`,
    ])
      expect((await t.app.fetch(get(path, { cookie: bob.cookie }))).status).toBe(404);
    const build = await t.app.fetch(
      post(`/editions/${t.edition.id}/build`, new URLSearchParams(), { cookie: bob.cookie }),
    );
    expect(build.status).toBe(404);
  });

  it("the edition page has a Build now button", async () => {
    const t = await setup();
    const page = await (
      await t.app.fetch(get(`/editions/${t.edition.id}`, { cookie: t.ada.cookie }))
    ).text();
    expect(page).toContain(`action="/editions/${t.edition.id}/build"`);
  });

  it("the edition page leads with its last build and waiting items", async () => {
    const t = await setup();
    const status = async () =>
      (
        await (await t.app.fetch(get(`/editions/${t.edition.id}`, { cookie: t.ada.cookie }))).text()
      ).replace(/\s+/g, " ");
    let page = await status();
    expect(page).toContain("Never built");
    expect(page).toContain("No new items");
    expect(page.indexOf("Build now")).toBeLessThan(page.indexOf("Settings"));

    t.state.items.push(item(1));
    const run = await t.pipeline.runEdition(t.edition, "manual");
    t.state.items.push(item(2), item(3));
    await t.pipeline.pollSource(t.source);
    page = await status();
    expect(page).toContain(`href="/editions/${t.edition.id}/runs/${run!.id}"`);
    expect(page).toContain("· 1 item");
    expect(page).toContain("2 new items");
  });
});

describe("home page", () => {
  it("shows each edition's last build and waiting items, and failing sources first", async () => {
    const t = await setup();
    const home = async () =>
      (await (await t.app.fetch(get("/", { cookie: t.ada.cookie }))).text()).replace(/\s+/g, " ");
    t.state.items.push(item(1));
    const run = await t.pipeline.runEdition(t.edition, "manual");
    let page = await home();
    expect(page).toContain(`href="/editions/${t.edition.id}/runs/${run!.id}"`);
    expect(page).toContain("No new items waiting");
    expect(page).not.toContain("needs attention");

    t.state.pullError = new Error("Mailbox not found");
    await t.pipeline.pollSource(t.source);
    page = await home();
    expect(page).toContain("A source needs attention");
    expect(page).toContain("Mailbox not found");
    expect(page.indexOf("needs attention")).toBeLessThan(page.indexOf("Your editions"));
  });
});
