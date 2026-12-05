import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { mapJmapError } from "../../src/lib/jmap.ts";
import {
  completeTimestamps,
  createJmapMailboxSource,
  hostsFor,
  JmapMailboxConfig,
  TOKEN_SECRET,
} from "../../src/plugins/sources/jmap-mailbox.ts";
import { isHostAllowed } from "../../src/plugins/netguard.ts";
import { PermanentError, RetryableError } from "../../src/plugins/types.ts";
import { checkSource, fakeCtx } from "../kit/plugin-kit.ts";
import { type FakeEmail, fakeJmapServer, publicResolver } from "../support/jmap-server.ts";

const TOKEN = "fmu1-test-token";
const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
const source = createJmapMailboxSource({ resolver: publicResolver });
const config = { mailbox: "Newsletters" };
const secrets = { [TOKEN_SECRET]: TOKEN };

function sampleEmails(): FakeEmail[] {
  return [
    {
      id: "M1",
      messageId: "<one@news.example>",
      subject: "Issue 1",
      from: { name: "Weekly News", email: "news@example.com" },
      receivedAt: "2026-12-01T08:00:00Z",
      html: '<p>Hello <img src="cid:logo@news"></p>',
      images: [{ cid: "logo@news", blobId: "Gimg1", type: "image/png", data: png }],
      mailboxIds: { nl: true },
    },
    {
      id: "M2",
      subject: "Plain text one",
      from: { email: "letters@example.com" },
      receivedAt: "2026-12-02T08:00:00Z",
      text: "First paragraph\nstill first\n\nSecond <b>not bold</b>",
      mailboxIds: { nl: true },
    },
    {
      id: "M3",
      subject: "Somewhere else",
      receivedAt: "2026-12-03T08:00:00Z",
      html: "<p>inbox mail</p>",
      mailboxIds: { inbox: true },
    },
  ];
}

const mailboxes = [
  { id: "inbox", name: "Inbox", role: "inbox" },
  { id: "nl", name: "Newsletters" },
  { id: "done", name: "Read newsletters" },
];

let server: ReturnType<typeof fakeJmapServer>;
beforeEach(() => {
  server = fakeJmapServer({ token: TOKEN, mailboxes, emails: sampleEmails() });
  vi.stubGlobal("fetch", server.fetch);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function pull(cfg: unknown = config, cursor?: string, s: Record<string, string> = secrets) {
  const f = fakeCtx({ hosts: source.hosts, secrets: s });
  return source.pull(f.ctx, JmapMailboxConfig.parse(cfg), cursor);
}

describe("jmap-mailbox contract", () => {
  it("passes the source contract", async () => {
    // json-meta-client fetches by itself, so the fixtures live in the fake server.
    await checkSource(source, { config, fixtures: {}, secrets });
    for (const r of server.requests) expect(hostsFor({})).toContain(r.host);
  });
});

describe("jmap-mailbox pull", () => {
  it("turns emails in the mailbox into items, in one batched request", async () => {
    const { items, cursor } = await pull();
    expect(items.map((i) => i.id)).toEqual(["<one@news.example>", "M2"]);
    expect(items[0]).toMatchObject({ title: "Issue 1", author: "Weekly News" });
    expect(items[1]?.author).toBe("letters@example.com");
    expect(items[0]?.publishedAt).toBe(Date.parse("2026-12-01T08:00:00Z"));
    expect(cursor).toBe("2026-12-02T08:00:00Z");

    const posts = server.requests.filter((r) => r.method === "POST");
    // Mailbox lookup, then Email/query + Email/get together.
    expect(posts).toHaveLength(2);
    const batched = server.calls.filter((c) => c[0].startsWith("Email/")).map((c) => c[0]);
    expect(batched).toEqual(["Email/query", "Email/get"]);
    expect(server.calls.find((c) => c[0] === "Email/get")?.[1]).toHaveProperty("#ids");
  });

  it("downloads inline cid: images as assets", async () => {
    const { items } = await pull();
    expect(items[0]?.assets).toEqual([{ ref: "cid:logo@news", mime: "image/png", data: png }]);
    expect(server.requests.some((r) => r.host === "www.fastmailusercontent.com")).toBe(true);
  });

  it("escapes plain-text bodies into paragraphs", async () => {
    const { items } = await pull();
    expect(items[1]?.html).toBe(
      "<p>First paragraph<br>still first</p>\n<p>Second &lt;b&gt;not bold&lt;/b&gt;</p>",
    );
  });

  it("accepts a mailbox id or role and caches the lookup", async () => {
    expect((await pull({ mailbox: "nl" })).items).toHaveLength(2);
    expect((await pull({ mailbox: "inbox" })).items.map((i) => i.id)).toEqual(["M3"]);
    const kv = new Map<string, string>();
    const f = fakeCtx({ hosts: source.hosts, secrets, kv });
    await source.pull(f.ctx, JmapMailboxConfig.parse(config));
    expect(kv.get("mailbox:Newsletters")).toBe("nl");
    const before = server.calls.filter((c) => c[0] === "Mailbox/get").length;
    await source.pull(f.ctx, JmapMailboxConfig.parse(config));
    expect(server.calls.filter((c) => c[0] === "Mailbox/get").length).toBe(before);
  });

  it("fails permanently for an unknown mailbox or a missing token", async () => {
    await expect(pull({ mailbox: "Nope" })).rejects.toThrow(PermanentError);
    await expect(pull(config, undefined, {})).rejects.toThrow(/No JMAP API token/);
  });

  it("maps a rejected token to a permanent error", async () => {
    await expect(pull(config, undefined, { [TOKEN_SECRET]: "wrong" })).rejects.toThrow(
      /token was rejected/,
    );
  });

  it("maps server errors to retryable errors", async () => {
    // Prime the mailbox cache so the failure lands on the email request.
    const kv = new Map([["mailbox:Newsletters", "nl"]]);
    const f = fakeCtx({ hosts: source.hosts, secrets, kv });
    server.failNextRequest(503);
    await expect(source.pull(f.ctx, JmapMailboxConfig.parse(config))).rejects.toThrow(
      RetryableError,
    );
  });

  it("refuses session URLs that point at private addresses", async () => {
    const local = createJmapMailboxSource({
      resolver: async () => [{ address: "10.0.0.5", family: 4 }],
    });
    const f = fakeCtx({ hosts: local.hosts, secrets });
    await expect(local.pull(f.ctx, JmapMailboxConfig.parse(config))).rejects.toThrow(
      PermanentError,
    );
    expect(server.requests).toEqual([]);
  });

  it("allows Fastmail's regional API hosts, and nothing that merely looks like them", () => {
    const hosts = hostsFor({});
    expect(isHostAllowed("phl.api.fastmail.com", hosts)).toBe(true);
    expect(isHostAllowed("api.fastmail.com", hosts)).toBe(true);
    expect(isHostAllowed("evilapi.fastmail.com.example", hosts)).toBe(false);
    expect(isHostAllowed("phl-api.fastmail.com", hosts)).toBe(false);
  });

  it("requires an https session URL", () => {
    expect(() => JmapMailboxConfig.parse({ ...config, sessionUrl: "http://x.test/s" })).toThrow();
  });

  it("doesn't skip emails that share the last timestamp when a pull hits its limit", async () => {
    server.emails.push({
      id: "M4",
      subject: "Same second",
      receivedAt: "2026-12-02T08:00:00Z",
      html: "<p>twin</p>",
      mailboxIds: { nl: true },
    });
    const first = await pull({ ...config, maxPerPull: 2 });
    expect(first.items.map((i) => i.id)).toEqual(["<one@news.example>"]);
    const second = await pull({ ...config, maxPerPull: 2 }, first.cursor);
    expect(second.items.map((i) => i.id).toSorted()).toEqual(["M2", "M4"]);
  });

  it("completeTimestamps keeps a batch that shares one timestamp", () => {
    const same = [{ receivedAt: "a" }, { receivedAt: "a" }];
    expect(completeTimestamps(same, 2)).toEqual(same);
    expect(completeTimestamps([{ receivedAt: "a" }], 2)).toHaveLength(1);
  });
});

describe("jmap-mailbox watch", () => {
  it("asks for a pull when mail changes, and stops when disposed", async () => {
    const controller = new AbortController();
    const f = fakeCtx({ hosts: source.hosts, secrets, signal: controller.signal });
    const emitted: unknown[][] = [];
    const { promise, resolve } = Promise.withResolvers<void>();
    const sub = await source.watch?.(f.ctx, JmapMailboxConfig.parse(config), (items) => {
      emitted.push(items);
      resolve();
    });
    await promise;
    expect(emitted[0]).toEqual([]);
    expect(server.requests.some((r) => r.url.includes("/jmap/event/"))).toBe(true);
    sub?.[Symbol.dispose]();
    controller.abort();
  });
});

describe("jmap-mailbox acknowledge", () => {
  it("moves delivered emails to the configured mailbox", async () => {
    const f = fakeCtx({ hosts: source.hosts, secrets });
    const cfg = JmapMailboxConfig.parse({ ...config, moveTo: "Read newsletters" });
    await source.acknowledge?.(f.ctx, cfg, ["<one@news.example>"]);
    expect(server.emails.find((e) => e.id === "M1")?.mailboxIds).toEqual({ done: true });
    expect(server.emails.find((e) => e.id === "M2")?.mailboxIds).toEqual({ nl: true });
  });

  it("does nothing without a target mailbox", async () => {
    const f = fakeCtx({ hosts: source.hosts, secrets });
    await source.acknowledge?.(f.ctx, JmapMailboxConfig.parse(config), ["<one@news.example>"]);
    expect(server.requests).toEqual([]);
  });
});

describe("mapJmapError", () => {
  it("passes plugin errors through and wraps unknown values", () => {
    const p = new PermanentError("x");
    expect(mapJmapError(p)).toBe(p);
    expect(mapJmapError("boom").message).toBe("boom");
  });
});
