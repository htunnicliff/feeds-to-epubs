import { describe, expect, it } from "vite-plus/test";
import * as z from "zod";
import { Scheduler } from "../src/core/scheduler.ts";
import { MANUAL_TRIGGER, type Trigger } from "../src/core/trigger.ts";
import { createLogger } from "../src/log.ts";
import { defineDelivery, defineSource, type Epub, type Item } from "../src/plugins/types.ts";
import { makeTestApp, signInAs } from "./helpers.ts";

const empty = z.object({});
const HOUR = 3_600_000;

const item = (n: number): Item => ({
  id: `item-${n}`,
  title: `Story ${n}`,
  publishedAt: Date.UTC(2026, 11, n),
  html: `<p>Body ${n}</p>`,
  assets: [],
});

async function setup(trigger: Trigger = MANUAL_TRIGGER) {
  const state = {
    items: [] as Item[],
    pulls: 0,
    delivered: [] as Epub[],
    deliveryError: null as Error | null,
    pullGate: null as Promise<void> | null,
  };
  const source = defineSource({
    id: "script-feed",
    version: 1,
    name: "Scripted feed",
    hosts: [],
    config: empty,
    async pull(_ctx, _cfg, cursor) {
      state.pulls++;
      if (state.pullGate) await state.pullGate;
      const items = state.items.slice(Number(cursor ?? 0));
      return { items, cursor: String(state.items.length) };
    },
  });
  const delivery = defineDelivery({
    id: "script-delivery",
    version: 1,
    name: "Scripted delivery",
    hosts: [],
    config: empty,
    async send(_ctx, _cfg, epub) {
      if (state.deliveryError) throw state.deliveryError;
      state.delivered.push(epub);
    },
  });
  const t = await makeTestApp({ plugins: [source, delivery] });
  const ada = await signInAs(t.auth, { email: "ada@example.com" });
  const owner = ada.user.id;
  const src = t.repo.createSource(owner, {
    pluginId: "script-feed",
    pluginVersion: 1,
    name: "Letters",
    config: {},
    pollIntervalMinutes: 30,
  });
  const edition = t.repo.createEdition(owner, {
    name: "Morning",
    trigger,
    transforms: [],
    deliveryPluginId: "script-delivery",
    deliveryConfig: {},
  });
  t.repo.setEditionSources(owner, edition.id, [src.id]);
  let now = Date.now();
  const scheduler = new Scheduler({
    repo: t.repo,
    pipeline: t.app.pipeline,
    log: createLogger({ write: () => {} }),
    now: () => now,
  });
  const tick = async () => {
    const r = await scheduler.tick();
    await t.app.pipeline.whenIdle();
    return r;
  };
  return {
    ...t,
    state,
    owner,
    source: src,
    edition,
    scheduler,
    tick,
    setNow: (ms: number) => (now = ms),
    reload: () => t.repo.getEdition(owner, edition.id)!,
  };
}

const daily = (time: string): Trigger => ({
  schedule: { kind: "daily", time, timeZone: "UTC" },
  threshold: null,
  nextLink: false,
});

describe("scheduled editions", () => {
  it("sets the next run when an edition is saved with a schedule", async () => {
    const t = await setup(daily("06:00"));
    const next = t.reload().nextRunAt!;
    expect(next).toBeGreaterThan(Date.now());
    expect(new Date(next).toISOString()).toMatch(/T06:00:00\.000Z$/);

    t.repo.updateEdition(t.owner, t.edition.id, { trigger: MANUAL_TRIGGER });
    expect(t.reload().nextRunAt).toBeNull();
    t.repo.updateEdition(t.owner, t.edition.id, { trigger: daily("07:15") });
    expect(new Date(t.reload().nextRunAt!).toISOString()).toMatch(/T07:15:00\.000Z$/);
    // Saving without changing the schedule leaves the next run alone.
    t.repo.systemSetNextRun(t.edition.id, 42);
    t.repo.updateEdition(t.owner, t.edition.id, { name: "Renamed", trigger: daily("07:15") });
    expect(t.reload().nextRunAt).toBe(42);
  });

  it("builds when the slot arrives, then schedules the next day", async () => {
    const t = await setup(daily("06:00"));
    t.state.items.push(item(1));
    const slot = t.reload().nextRunAt!;

    t.setNow(slot - 1000);
    expect((await t.tick()).scheduled).toEqual([]);
    expect(t.state.delivered).toHaveLength(0);

    t.setNow(slot + 1000);
    expect((await t.tick()).scheduled).toEqual([t.edition.id]);
    expect(t.state.delivered).toHaveLength(1);
    expect(t.reload().nextRunAt).toBe(slot + 24 * HOUR);
    const [run] = t.repo.listRuns(t.owner, t.edition.id);
    expect(run).toMatchObject({ trigger: "schedule", status: "success" });
  });

  it("catches up once after downtime, not once per missed slot", async () => {
    const t = await setup(daily("06:00"));
    t.state.items.push(item(1));
    const slot = t.reload().nextRunAt!;
    // Down for three days: three slots missed.
    t.setNow(slot + 3 * 24 * HOUR + 5 * HOUR);
    expect((await t.tick()).scheduled).toEqual([t.edition.id]);
    expect((await t.tick()).scheduled).toEqual([]);
    expect(t.repo.listRuns(t.owner, t.edition.id)).toHaveLength(1);
    expect(t.reload().nextRunAt).toBe(slot + 4 * 24 * HOUR);
  });

  it("retries next tick when the edition is already building", async () => {
    const t = await setup(daily("06:00"));
    const slot = t.reload().nextRunAt!;
    const { promise, resolve } = Promise.withResolvers<void>();
    t.state.pullGate = promise;
    expect(t.app.pipeline.startInBackground(t.edition, "manual")).not.toBeNull();

    t.setNow(slot + 1000);
    // The tick's poll joins the run's pull, so let that finish.
    const ticked = t.scheduler.tick();
    resolve();
    expect((await ticked).scheduled).toEqual([]);
    expect(t.reload().nextRunAt).toBe(slot);
    await t.app.pipeline.whenIdle();
    expect((await t.tick()).scheduled).toEqual([t.edition.id]);
  });

  it("gives editions saved before the scheduler a next run", async () => {
    const t = await setup(daily("06:00"));
    t.repo.systemSetNextRun(t.edition.id, null);
    await t.tick();
    expect(t.reload().nextRunAt).toBeGreaterThan(Date.now());
    expect(t.repo.listRuns(t.owner, t.edition.id)).toHaveLength(0);
  });

  it("skips paused editions and picks the next slot when resumed", async () => {
    const t = await setup(daily("06:00"));
    const slot = t.reload().nextRunAt!;
    t.repo.updateEdition(t.owner, t.edition.id, { enabled: false });
    t.setNow(slot + 1000);
    expect((await t.tick()).scheduled).toEqual([]);
    t.repo.updateEdition(t.owner, t.edition.id, { enabled: true });
    // Resuming doesn't build for the slot missed while paused.
    expect(t.reload().nextRunAt).toBeGreaterThan(Date.now());
  });
});

describe("item thresholds", () => {
  const atThree: Trigger = { schedule: { kind: "none" }, threshold: 3, nextLink: false };

  it("builds once enough unsent items are waiting", async () => {
    const t = await setup(atThree);
    t.state.items.push(item(1), item(2));
    expect((await t.tick()).threshold).toEqual([]);
    t.state.items.push(item(3));
    // The source's poll interval hasn't passed, so nothing new is seen yet.
    expect((await t.tick()).threshold).toEqual([]);
    t.setNow(Date.now() + 31 * 60_000);
    expect((await t.tick()).threshold).toEqual([t.edition.id]);
    expect(t.state.delivered).toHaveLength(1);
    const [run] = t.repo.listRuns(t.owner, t.edition.id);
    expect(run).toMatchObject({ trigger: "threshold", status: "success", itemCount: 3 });
    // Everything went out; no more builds until three new items arrive.
    expect((await t.tick()).threshold).toEqual([]);
  });

  it("waits before retrying a failed threshold build", async () => {
    const t = await setup(atThree);
    t.state.items.push(item(1), item(2), item(3));
    t.state.deliveryError = new Error("Kindle unreachable");
    expect((await t.tick()).threshold).toEqual([t.edition.id]);
    expect(t.repo.listRuns(t.owner, t.edition.id)[0]?.status).toBe("failed");
    expect((await t.tick()).threshold).toEqual([]);

    t.state.deliveryError = null;
    t.setNow(Date.now() + 31 * 60_000);
    expect((await t.tick()).threshold).toEqual([t.edition.id]);
    expect(t.state.delivered).toHaveLength(1);
  });
});

describe("source polling", () => {
  it("pulls sources when their interval passes", async () => {
    const t = await setup();
    t.state.items.push(item(1));
    expect((await t.tick()).polled).toEqual([t.source.id]);
    expect(t.repo.systemCountUnsent(t.edition.id)).toBe(1);
    expect((await t.tick()).polled).toEqual([]);
    t.setNow(Date.now() + 31 * 60_000);
    expect((await t.tick()).polled).toEqual([t.source.id]);
  });

  it("leaves sources alone when no enabled edition uses them", async () => {
    const t = await setup();
    t.repo.updateEdition(t.owner, t.edition.id, { enabled: false });
    expect((await t.tick()).polled).toEqual([]);
    expect(t.state.pulls).toBe(0);
  });

  it("never pulls one source twice at once", async () => {
    const t = await setup();
    const { promise, resolve } = Promise.withResolvers<void>();
    t.state.pullGate = promise;
    const a = t.app.pipeline.pollSource(t.source);
    const b = t.app.pipeline.pollSource(t.source);
    resolve();
    expect(await a).toBe(await b);
    expect(t.state.pulls).toBe(1);
  });
});

describe("start and stop", () => {
  it("ticks on start and stops cleanly", async () => {
    const t = await setup();
    t.scheduler.start();
    await t.scheduler.stop();
    expect(t.state.pulls).toBe(1);
  });
});

describe("item compaction", () => {
  it("compacts items past retention on the first tick, then once a day", async () => {
    const t = await setup();
    const day = 24 * 60 * 60_000;
    const start = Date.now();
    t.repo.systemUpsertItems(
      t.source.id,
      [{ id: "a", title: "A", publishedAt: 1, html: "<p>a</p>", assets: [] }],
      start - 31 * day,
    );
    t.setNow(start);
    await t.scheduler.tick();
    expect(t.repo.systemCountUnsent(t.edition.id)).toBe(0);

    t.repo.systemUpsertItems(
      t.source.id,
      [{ id: "b", title: "B", publishedAt: 2, html: "<p>b</p>", assets: [] }],
      start - 40 * day,
    );
    t.setNow(start + day - 1);
    await t.scheduler.tick();
    expect(t.repo.systemCountUnsent(t.edition.id)).toBe(1);
    t.setNow(start + day);
    await t.scheduler.tick();
    expect(t.repo.systemCountUnsent(t.edition.id)).toBe(0);
  });
});
