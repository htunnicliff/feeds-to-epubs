import { describe, expect, it, vi } from "vite-plus/test";
import * as z from "zod";
import { MANUAL_TRIGGER } from "../src/core/trigger.ts";
import { Watchers } from "../src/core/watchers.ts";
import { createLogger } from "../src/log.ts";
import { defineDelivery, defineSource, type Item } from "../src/plugins/types.ts";
import { makeTestApp, signInAs } from "./helpers.ts";

const settle = () => new Promise((r) => setTimeout(r, 30));

const empty = z.object({ folder: z.string().default("News") });
const item = (n: number): Item => ({
  id: `i${n}`,
  title: `Story ${n}`,
  publishedAt: Date.UTC(2026, 11, n),
  html: "<p>x</p>",
  assets: [],
});

async function setup(opts: { failStarts?: number } = {}) {
  const state = {
    pulls: 0,
    starts: 0,
    disposed: 0,
    failStarts: opts.failStarts ?? 0,
    emit: null as ((items: Item[]) => void) | null,
    report: null as ((e: string | null) => void) | null,
    items: [] as Item[],
  };
  const source = defineSource({
    id: "pushy",
    version: 1,
    name: "Pushy",
    hosts: [],
    config: empty,
    async pull() {
      state.pulls++;
      return { items: state.items };
    },
    async watch(_ctx, _cfg, emit, report) {
      state.starts++;
      if (state.failStarts-- > 0) throw new Error("push endpoint down");
      state.emit = emit;
      state.report = report ?? null;
      return { [Symbol.dispose]: () => void state.disposed++ };
    },
  });
  const delivery = defineDelivery({
    id: "sink",
    version: 1,
    name: "Sink",
    hosts: [],
    config: z.object({}),
    async send() {},
  });
  const t = await makeTestApp({ plugins: [source, delivery] });
  const owner = (await signInAs(t.auth, { email: "ada@example.com" })).user.id;
  const src = t.repo.createSource(owner, {
    pluginId: "pushy",
    pluginVersion: 1,
    name: "Push",
    config: {},
  });
  const edition = t.repo.createEdition(owner, {
    name: "E",
    trigger: MANUAL_TRIGGER,
    transforms: [],
    deliveryPluginId: "sink",
    deliveryConfig: {},
  });
  t.repo.setEditionSources(owner, edition.id, [src.id]);
  const onItems = vi.fn();
  const watchers = new Watchers({
    repo: t.repo,
    registry: t.registry,
    pipeline: t.app.pipeline,
    log: createLogger({ write: () => {} }),
    onItems,
    debounceMs: 0,
    retryMs: 10,
  });
  return { ...t, state, owner, src, edition, watchers, onItems, settle };
}

describe("source watchers", () => {
  it("watches sources that feed an enabled edition", async () => {
    const t = await setup();
    t.watchers.sync();
    await t.settle();
    expect(t.state.starts).toBe(1);
    expect(t.watchers.status(t.src.id)?.state).toBe("live");
    t.watchers.sync();
    await t.settle();
    expect(t.state.starts).toBe(1);
  });

  it("stores pushed items, and pulls when asked", async () => {
    const t = await setup();
    t.watchers.sync();
    await t.settle();
    t.state.emit!([item(1)]);
    expect(t.repo.systemCountUnsent(t.edition.id)).toBe(1);
    expect(t.onItems).toHaveBeenCalledTimes(1);

    t.state.items = [item(2)];
    t.state.emit!([]);
    t.state.emit!([]);
    await t.settle();
    expect(t.state.pulls).toBe(1);
    expect(t.repo.systemCountUnsent(t.edition.id)).toBe(2);
    expect(t.onItems).toHaveBeenCalledTimes(2);
  });

  it("shows when the channel is down", async () => {
    const t = await setup();
    t.watchers.sync();
    await t.settle();
    t.state.report!("stream closed");
    expect(t.watchers.status(t.src.id)).toMatchObject({
      state: "reconnecting",
      error: "stream closed",
    });
    t.state.report!(null);
    expect(t.watchers.status(t.src.id)?.state).toBe("live");
  });

  it("retries a failed start with backoff", async () => {
    const t = await setup({ failStarts: 1 });
    t.watchers.sync();
    await new Promise((r) => setTimeout(r, 1));
    expect(t.watchers.status(t.src.id)).toMatchObject({
      state: "retrying",
      error: "push endpoint down",
    });
    await t.settle();
    expect(t.state.starts).toBe(2);
    expect(t.watchers.status(t.src.id)?.state).toBe("live");
  });

  it("stops when the edition is paused and restarts on config changes", async () => {
    const t = await setup();
    t.watchers.sync();
    await t.settle();
    t.repo.updateSource(t.owner, t.src.id, { config: { folder: "Letters" } });
    t.watchers.sync();
    await t.settle();
    expect(t.state.disposed).toBe(1);
    expect(t.state.starts).toBe(2);

    t.repo.updateEdition(t.owner, t.edition.id, { enabled: false });
    t.watchers.sync();
    expect(t.state.disposed).toBe(2);
    expect(t.watchers.status(t.src.id)).toBeUndefined();
    t.watchers.stopAll();
  });
});
