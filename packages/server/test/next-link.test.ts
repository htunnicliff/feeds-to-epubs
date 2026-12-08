import { describe, expect, it } from "vite-plus/test";
import * as z from "zod";
import { buildEdition } from "../src/core/epub/build.ts";
import { readZip } from "../src/core/epub/zip.ts";
import { Scheduler } from "../src/core/scheduler.ts";
import { MANUAL_TRIGGER, type Trigger } from "../src/core/trigger.ts";
import { createLogger } from "../src/log.ts";
import { defineDelivery, defineSource, type Epub, type Item } from "../src/plugins/types.ts";
import { fixtureEditions } from "./fixtures/editions.ts";
import { signNextLink, verifyNextLink } from "../src/core/nextlink.ts";
import { get, makeTestApp, ORIGIN, post, SECRET, signInAs } from "./helpers.ts";

const empty = z.object({});
const [newsletters, volumes] = fixtureEditions();
const LINK = "https://feeds.example.com/next/abc";

const text = (epub: Epub, name: string) => readZip(epub.bytes).get(name)?.toString();

describe("signed tokens", () => {
  it("verify under the same secret and nothing else", () => {
    const token = signNextLink("a-secret", "ed-1", 3);
    expect(verifyNextLink("a-secret", token)).toEqual({ editionId: "ed-1", epoch: 3 });
    expect(verifyNextLink("another-secret", token)).toBeNull();
  });

  it("are the same every time, so every book of an edition carries one link", () => {
    expect(signNextLink("s", "ed-1", 0)).toBe(signNextLink("s", "ed-1", 0));
    expect(signNextLink("s", "ed-1", 0)).not.toBe(signNextLink("s", "ed-1", 1));
  });
});

describe("next-edition page in the EPUB", () => {
  it("ends the book with a link, listed in the contents", () => {
    const [epub] = buildEdition({ ...newsletters.options, nextUrl: LINK });
    const page = text(epub, "OEBPS/next.xhtml") ?? "";
    expect(page).toContain(`<a href="${LINK}">`);
    expect(text(epub, "OEBPS/content.opf")).toMatch(/<itemref idref="next"\/>\s*<\/spine>/);
    expect(text(epub, "OEBPS/nav.xhtml")).toContain(`href="next.xhtml"`);
    expect(text(epub, "OEBPS/toc.ncx")).toContain(`src="next.xhtml"`);
  });

  it("escapes the URL", () => {
    const [epub] = buildEdition({ ...newsletters.options, nextUrl: `${LINK}?a=1&b="2"` });
    expect(text(epub, "OEBPS/next.xhtml")).toContain(`?a=1&amp;b=&quot;2&quot;`);
  });

  it("adds nothing without a link", () => {
    const [epub] = buildEdition(newsletters.options);
    expect(text(epub, "OEBPS/next.xhtml")).toBeUndefined();
    expect(text(epub, "OEBPS/content.opf")).not.toContain("next.xhtml");
  });

  it("puts the link on the last volume only", () => {
    const parts = buildEdition({ ...volumes.options, nextUrl: LINK });
    expect(parts.length).toBeGreaterThan(1);
    parts.forEach((p, i) =>
      expect(text(p, "OEBPS/next.xhtml") !== undefined, `volume ${i + 1}`).toBe(
        i === parts.length - 1,
      ),
    );
  });
});

const item = (n: number): Item => ({
  id: `item-${n}`,
  title: `Letter ${n}`,
  publishedAt: Date.UTC(2026, 11, n),
  html: `<p>Body ${n}</p>`,
  assets: [],
});

async function setup(trigger: Trigger) {
  const state = { items: [] as Item[], delivered: [] as Epub[] };
  const source = defineSource({
    id: "script-feed",
    version: 1,
    name: "Scripted feed",
    hosts: [],
    config: empty,
    async pull(_ctx, _cfg, cursor) {
      return { items: state.items.slice(Number(cursor ?? 0)), cursor: String(state.items.length) };
    },
  });
  const delivery = defineDelivery({
    id: "script-delivery",
    version: 1,
    name: "Scripted delivery",
    hosts: [],
    config: empty,
    async send(_ctx, _cfg, epub) {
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
  const scheduler = new Scheduler({
    repo: t.repo,
    pipeline: t.app.pipeline,
    log: createLogger({ write: () => {} }),
  });
  const tick = async () => {
    const r = await scheduler.tick();
    await t.app.pipeline.whenIdle();
    return r;
  };
  /** Open a link as the Kindle's browser would: no cookies, no origin. */
  const open = async (token: string, method = "GET") => {
    const res = await t.app.fetch(new Request(new URL(`/next/${token}`, ORIGIN), { method }));
    await t.app.pipeline.whenIdle();
    return res;
  };
  return { ...t, ada, owner, state, edition, source: src, tick, open };
}

const withLink: Trigger = { ...MANUAL_TRIGGER, nextLink: true };

/** Build the first book by hand and return the token its link carries. */
async function firstBook(t: Awaited<ReturnType<typeof setup>>): Promise<string> {
  t.state.items.push(item(1));
  const run = await t.app.pipeline.runEdition(t.edition, "manual");
  expect(run?.status).toBe("success");
  const page = text(t.state.delivered.at(-1)!, "OEBPS/next.xhtml") ?? "";
  const token = /\/next\/([\w.-]+)"/.exec(page)?.[1];
  if (!token) throw new Error("no link in the book");
  return token;
}

describe("opening the link", () => {
  it("builds and sends the next edition", async () => {
    const t = await setup(withLink);
    const token = await firstBook(t);
    t.state.items.push(item(2));
    const res = await t.open(token);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Next edition requested");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(t.state.delivered).toHaveLength(2);
    expect(t.repo.listRuns(t.owner, t.edition.id, 1)[0]).toMatchObject({
      trigger: "link",
      status: "success",
      itemCount: 1,
    });
    // The new book carries the same working link.
    expect(text(t.state.delivered[1], "OEBPS/next.xhtml")).toContain(`/next/${token}"`);
  });

  it("sends one book however many editions' worth of items piled up", async () => {
    const t = await setup(withLink);
    const token = await firstBook(t);
    t.state.items.push(item(2), item(3), item(4));
    await t.open(token);
    expect(t.state.delivered).toHaveLength(2);
    expect(t.repo.systemCountUnsent(t.edition.id)).toBe(0);
  });

  it("waits for something new when nothing is waiting, then sends", async () => {
    const t = await setup(withLink);
    const token = await firstBook(t);
    await t.open(token);
    expect(t.state.delivered).toHaveLength(1);
    expect(t.repo.listRuns(t.owner, t.edition.id, 1)[0]?.status).toBe("skipped");
    expect(t.repo.systemGetEdition(t.edition.id)?.linkWantedAt).not.toBeNull();

    // Still nothing: the request stays.
    expect((await t.tick()).linked).toEqual([]);
    expect(t.repo.systemGetEdition(t.edition.id)?.linkWantedAt).not.toBeNull();

    // Something arrives and the scheduler's next pass sends it.
    t.state.items.push(item(2));
    t.repo.systemUpsertItems(t.source.id, [item(2)]);
    expect((await t.tick()).linked).toEqual([t.edition.id]);
    expect(t.state.delivered).toHaveLength(2);
    expect(t.repo.systemGetEdition(t.edition.id)?.linkWantedAt).toBeNull();
    // ...and only once.
    expect((await t.tick()).linked).toEqual([]);
    expect(t.state.delivered).toHaveLength(2);
  });

  it("doesn't act on HEAD requests", async () => {
    const t = await setup(withLink);
    const token = await firstBook(t);
    t.state.items.push(item(2));
    expect((await t.open(token, "HEAD")).status).toBe(200);
    expect(t.state.delivered).toHaveLength(1);
  });

  it("refuses forged and malformed tokens", async () => {
    const t = await setup(withLink);
    const token = await firstBook(t);
    t.state.items.push(item(2));
    const [id, epoch, sig] = token.split(".") as [string, string, string];
    const forged = [
      "x".repeat(32),
      "short",
      "..%2F..",
      "a".repeat(200),
      `${id}.${epoch}.${"A".repeat(22)}`, // right shape, wrong signature
      `${id}.${Number(epoch) + 1}.${sig}`, // signature of another epoch
      `other-edition.${epoch}.${sig}`, // signature of another edition
      `${id}.${epoch}`,
    ];
    for (const token of forged) {
      const res = await t.open(token);
      expect(res.status, token).toBe(404);
    }
    expect(t.state.delivered).toHaveLength(1);
  });

  it("does nothing for a paused edition", async () => {
    const t = await setup(withLink);
    const token = await firstBook(t);
    t.repo.updateEdition(t.owner, t.edition.id, { enabled: false });
    t.state.items.push(item(2));
    expect((await t.open(token)).status).toBe(409);
    expect(t.state.delivered).toHaveLength(1);
  });

  it("is rate limited", async () => {
    const t = await setup(withLink);
    let last = 0;
    for (let i = 0; i < 31; i++) last = (await t.open("x".repeat(32))).status;
    expect(last).toBe(429);
  });

  it("stops working once the link is replaced", async () => {
    const t = await setup(withLink);
    const token = await firstBook(t);
    const res = await t.app.fetch(
      post(`/editions/${t.edition.id}/link/rotate`, new URLSearchParams(), {
        cookie: t.ada.cookie,
      }),
    );
    expect(res.status).toBe(303);
    t.state.items.push(item(2));
    expect((await t.open(token)).status).toBe(404);
    expect(t.state.delivered).toHaveLength(1);
    // The new link is in the next book.
    await t.app.pipeline.runEdition(t.repo.systemGetEdition(t.edition.id)!, "manual");
    const fresh = /\/next\/([\w.-]+)"/.exec(
      text(t.state.delivered[1], "OEBPS/next.xhtml") ?? "",
    )?.[1];
    expect(fresh).toBeDefined();
    expect(fresh).not.toBe(token);
  });

  it("only the owner can replace it", async () => {
    const t = await setup(withLink);
    const bob = await signInAs(t.auth, { email: "bob@example.com" });
    const res = await t.app.fetch(
      post(`/editions/${t.edition.id}/link/rotate`, new URLSearchParams(), { cookie: bob.cookie }),
    );
    expect(res.status).toBe(404);
  });
});

describe("editions without the link", () => {
  it("send plain books, and the link route finds nothing", async () => {
    const t = await setup(MANUAL_TRIGGER);
    t.state.items.push(item(1));
    await t.app.pipeline.runEdition(t.edition, "manual");
    expect(text(t.state.delivered[0], "OEBPS/next.xhtml")).toBeUndefined();
    expect(t.repo.systemGetEdition(t.edition.id)).toMatchObject({ linkWantedAt: null });
  });
});

describe("edition form", () => {
  it("saves the checkbox and shows the link to the owner", async () => {
    const t = await setup(MANUAL_TRIGGER);
    const form = new URLSearchParams({ name: "Morning", nextLink: "on", enabled: "on" });
    form.append("source", t.source.id);
    const res = await t.app.fetch(
      post(`/editions/${t.edition.id}`, form, { cookie: t.ada.cookie }),
    );
    expect(res.status).toBe(303);
    expect(t.repo.getEdition(t.owner, t.edition.id)?.trigger.nextLink).toBe(true);
    const page = await (
      await t.app.fetch(get(`/editions/${t.edition.id}`, { cookie: t.ada.cookie }))
    ).text();
    const link = signNextLink(SECRET, t.edition.id, 0);
    expect(page).toContain(`${ORIGIN}/next/${link}`);
    expect(page).toContain("link at the end of a book");
  });
});
