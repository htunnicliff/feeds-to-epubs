import { describe, expect, test } from "vite-plus/test";
import { Repo } from "../src/core/repo.ts";
import { MANUAL_TRIGGER, Trigger } from "../src/core/trigger.ts";
import type { Item } from "../src/plugins/types.ts";
import { makeTestApp, signInAs } from "./helpers.ts";

async function setup() {
  const t = await makeTestApp();
  const ada = (await signInAs(t.auth, { email: "ada@example.com" })).user.id;
  const bob = (await signInAs(t.auth, { email: "bob@example.com" })).user.id;
  return { ...t, repo: new Repo(t.db), ada, bob };
}

const item = (id: string, publishedAt = 1, extra: Partial<Item> = {}): Item => ({
  id,
  title: `Item ${id}`,
  publishedAt,
  html: `<p>${id}</p>`,
  assets: [],
  ...extra,
});

function makeEdition(repo: Repo, ownerId: string, name = "Daily") {
  return repo.createEdition(ownerId, {
    name,
    trigger: MANUAL_TRIGGER,
    transforms: [],
    deliveryPluginId: "download",
    deliveryConfig: {},
    nextRunAt: null,
  });
}

function makeSource(repo: Repo, ownerId: string, name = "Inbox") {
  return repo.createSource(ownerId, {
    pluginId: "jmap-mailbox",
    pluginVersion: 1,
    name,
    config: { mailbox: "Newsletters" },
  });
}

describe("authorization: every user-facing query is scoped by owner", () => {
  test("every Repo method is either owner-scoped or explicitly system-only", () => {
    const methods = Object.getOwnPropertyNames(Repo.prototype).filter((m) => m !== "constructor");
    for (const name of methods) {
      const fn = (Repo.prototype as unknown as Record<string, (...args: unknown[]) => unknown>)[
        name
      ];
      const firstParam = /^[^(]*\(\s*([A-Za-z_$][\w$]*)/.exec(fn.toString())?.[1];
      expect(name.startsWith("system") || firstParam === "ownerId", name).toBe(true);
    }
  });

  test("sources: another user can't list, read, change or delete them", async () => {
    const { repo, ada, bob } = await setup();
    const src = makeSource(repo, ada);
    expect(repo.listSources(bob)).toEqual([]);
    expect(repo.getSource(bob, src.id)).toBeNull();
    expect(repo.updateSource(bob, src.id, { name: "mine now" })).toBeNull();
    expect(repo.deleteSource(bob, src.id)).toBe(false);
    expect(repo.getSource(ada, src.id)?.name).toBe("Inbox");
    expect(repo.listSources(ada)).toHaveLength(1);
  });

  test("editions: another user can't list, read, change or delete them", async () => {
    const { repo, ada, bob } = await setup();
    const ed = makeEdition(repo, ada);
    expect(repo.listEditions(bob)).toEqual([]);
    expect(repo.getEdition(bob, ed.id)).toBeNull();
    expect(repo.updateEdition(bob, ed.id, { name: "x" })).toBeNull();
    expect(repo.deleteEdition(bob, ed.id)).toBe(false);
    expect(() => repo.setEditionSources(bob, ed.id, [])).toThrow(/not found/);
    expect(repo.editionSourceIds(bob, ed.id)).toEqual([]);
  });

  test("an edition can only use its owner's sources", async () => {
    const { repo, db, ada, bob } = await setup();
    const ed = makeEdition(repo, ada);
    const mine = makeSource(repo, ada);
    const theirs = makeSource(repo, bob);
    repo.setEditionSources(ada, ed.id, [mine.id, theirs.id, mine.id]);
    expect(repo.editionSourceIds(ada, ed.id)).toEqual([mine.id]);
    // The database refuses a cross-owner link even if code skips the check.
    expect(() =>
      db
        .prepare("INSERT INTO edition_source (edition_id, source_instance_id) VALUES (?, ?)")
        .run(ed.id, theirs.id),
    ).toThrow(/different users/);
  });

  test("runs: another user can't read or list them", async () => {
    const { repo, ada, bob } = await setup();
    const ed = makeEdition(repo, ada);
    const run = repo.systemStartRun(ed, "manual")!;
    expect(repo.getRun(ada, run.id)?.status).toBe("running");
    expect(repo.getRun(bob, run.id)).toBeNull();
    expect(repo.listRuns(bob, ed.id)).toEqual([]);
    expect(repo.listRuns(ada, ed.id)).toHaveLength(1);
  });

  test("deleting a user removes everything they own", async () => {
    const { repo, db, ada } = await setup();
    const ed = makeEdition(repo, ada);
    const src = makeSource(repo, ada);
    repo.setEditionSources(ada, ed.id, [src.id]);
    repo.systemUpsertItems(src.id, [item("a")]);
    repo.systemStartRun(ed, "manual");
    db.prepare(`DELETE FROM "user" WHERE id = ?`).run(ada);
    for (const table of ["source_instance", "edition", "edition_source", "item", "run"])
      expect(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get(), table).toEqual({ n: 0 });
  });
});

describe("sources and editions", () => {
  test("create and update round-trip JSON fields", async () => {
    const { repo, ada } = await setup();
    const src = makeSource(repo, ada);
    expect(src).toMatchObject({
      pluginId: "jmap-mailbox",
      enabled: true,
      config: { mailbox: "Newsletters" },
    });
    expect(
      repo.updateSource(ada, src.id, { enabled: false, config: { mailbox: "News" } }),
    ).toMatchObject({
      enabled: false,
      config: { mailbox: "News" },
      name: "Inbox",
    });
    const trigger = Trigger.parse({
      schedule: { kind: "daily", time: "06:30", timeZone: "America/Denver" },
      threshold: 10,
    });
    const ed = makeEdition(repo, ada);
    expect(repo.updateEdition(ada, ed.id, { trigger, transforms: ["readability"] })).toMatchObject({
      trigger,
      transforms: ["readability"],
    });
  });

  test("trigger schema rejects bad times and zones", () => {
    expect(
      Trigger.safeParse({ schedule: { kind: "daily", time: "25:00", timeZone: "UTC" } }).success,
    ).toBe(false);
    expect(
      Trigger.safeParse({ schedule: { kind: "daily", time: "07:00", timeZone: "Mars/Base" } })
        .success,
    ).toBe(false);
    expect(Trigger.parse({})).toEqual(MANUAL_TRIGGER);
  });
});

describe("items", () => {
  test("dedupe by source and item id; assets with bytes survive storage", async () => {
    const { repo, ada } = await setup();
    const a = makeSource(repo, ada, "A");
    const b = makeSource(repo, ada, "B");
    const withImage = item("1", 1, {
      assets: [{ ref: "cid:x", mime: "image/png", data: new Uint8Array([1, 2, 3]) }],
    });
    expect(repo.systemUpsertItems(a.id, [withImage, item("2", 2)])).toBe(2);
    expect(repo.systemUpsertItems(a.id, [item("1"), item("3", 3)])).toBe(1);
    expect(repo.systemUpsertItems(b.id, [item("1")])).toBe(1);

    const ed = makeEdition(repo, ada);
    repo.setEditionSources(ada, ed.id, [a.id]);
    const unsent = repo.systemUnsentItems(ed.id);
    expect(unsent.map((u) => u.item.id)).toEqual(["1", "2", "3"]);
    expect(unsent[0].item.assets[0].data).toEqual(new Uint8Array([1, 2, 3]));
  });

  test("sent is tracked per edition, so one source can feed two editions", async () => {
    const { repo, ada } = await setup();
    const src = makeSource(repo, ada);
    repo.systemUpsertItems(src.id, [item("1"), item("2", 2)]);
    const e1 = makeEdition(repo, ada, "One");
    const e2 = makeEdition(repo, ada, "Two");
    repo.setEditionSources(ada, e1.id, [src.id]);
    repo.setEditionSources(ada, e2.id, [src.id]);
    const run = repo.systemStartRun(e1, "manual")!;
    repo.systemMarkSent(
      e1.id,
      repo.systemUnsentItems(e1.id).map((u) => u.pk),
      run.id,
    );
    expect(repo.systemCountUnsent(e1.id)).toBe(0);
    expect(repo.systemCountUnsent(e2.id)).toBe(2);
  });
});

describe("item compaction", () => {
  test("old items lose their content, keep deduping, and are never sent", async () => {
    const { repo, ada, db } = await setup();
    const src = makeSource(repo, ada);
    const ed = makeEdition(repo, ada);
    repo.setEditionSources(ada, ed.id, [src.id]);
    const big = item("old", 1, {
      url: "https://example.com/old",
      author: "A",
      assets: [{ ref: "cid:x", mime: "image/png", data: new Uint8Array(1000) }],
    });
    repo.systemUpsertItems(src.id, [big, item("no-url")], 1_000);
    repo.systemUpsertItems(src.id, [item("new")], 5_000);

    expect(repo.systemCompactItems(2_000, 9_000)).toBe(2);
    expect(repo.systemCompactItems(2_000, 9_000)).toBe(0);
    const rows = db
      .prepare("SELECT item_id, payload, compacted_at FROM item ORDER BY item_id")
      .all() as { item_id: string; payload: string; compacted_at: number | null }[];
    const old = rows.find((r) => r.item_id === "old")!;
    expect(JSON.parse(old.payload)).toEqual({
      id: "old",
      title: "Item old",
      publishedAt: 1,
      url: "https://example.com/old",
      html: "",
      assets: [],
    });
    expect(old.compacted_at).toBe(9_000);
    expect(JSON.parse(rows.find((r) => r.item_id === "no-url")!.payload)).not.toHaveProperty("url");

    expect(repo.systemUnsentItems(ed.id).map((u) => u.item.id)).toEqual(["new"]);
    expect(repo.systemCountUnsent(ed.id)).toBe(1);
    // Still deduped: the source re-listing it adds nothing.
    expect(repo.systemUpsertItems(src.id, [big])).toBe(0);
  });
});

describe("runs", () => {
  test("one running run per edition; finishing frees the lock", async () => {
    const { repo, ada } = await setup();
    const ed = makeEdition(repo, ada);
    const first = repo.systemStartRun(ed, "manual")!;
    expect(repo.systemStartRun(ed, "schedule")).toBeNull();
    repo.systemAppendRunLog(first.id, "pulled 3 items");
    repo.systemFinishRun(first.id, { status: "success", itemCount: 3, epubPath: "epubs/x.epub" });
    expect(repo.getRun(ada, first.id)).toMatchObject({
      status: "success",
      itemCount: 3,
      epubPath: "epubs/x.epub",
    });
    expect(repo.getRun(ada, first.id)?.log).toMatch(/pulled 3 items\n$/);
    expect(repo.systemStartRun(ed, "manual")).not.toBeNull();
  });

  test("runs left running by a crash are failed at boot", async () => {
    const { repo, ada } = await setup();
    const ed = makeEdition(repo, ada);
    const run = repo.systemStartRun(ed, "manual")!;
    expect(repo.systemFailInterruptedRuns()).toBe(1);
    expect(repo.getRun(ada, run.id)).toMatchObject({
      status: "failed",
      error: "Interrupted by restart",
    });
  });
});
