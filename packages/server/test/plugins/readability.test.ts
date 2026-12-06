import { describe, expect, it } from "vite-plus/test";
import {
  decodePage,
  extractArticle,
  readabilityTransform,
} from "../../src/plugins/transforms/readability.ts";
import { plugins } from "../../src/plugins/registry.ts";
import type { Item } from "../../src/plugins/types.ts";
import { describeTransformContract, fakeCtx, type Fixtures } from "../kit/plugin-kit.ts";

const paragraph = (n: number) =>
  `<p>Paragraph ${n}. The river rose overnight and the town gathered on the bridge to watch it, talking about the last flood and the one before that.</p>`;
const articlePage = `<!doctype html><html><head><meta charset="utf-8"><title>The flood - Daily</title>
<meta name="author" content="Ada Reporter"></head><body>
<nav><a href="/">Home</a> <a href="/sports">Sports</a></nav>
<article><h1>The flood</h1>${[1, 2, 3, 4, 5, 6].map(paragraph).join("")}
<p><img src="/img/bridge.jpg" alt="The bridge"> <a href="../more">More</a></p></article>
<footer>© Daily · <a href="/subscribe">Subscribe</a></footer></body></html>`;

const item: Item = {
  id: "f1",
  title: "The flood",
  publishedAt: Date.UTC(2026, 11, 5),
  url: "https://news.example.com/2026/flood",
  html: "<p>The river rose overnight…</p>",
  assets: [],
  summaryOnly: true,
};

const fixtures: Fixtures = {
  "https://news.example.com/2026/flood": { body: articlePage, contentType: "text/html" },
};

describeTransformContract(readabilityTransform, { item, fixtures });

describe("readability transform", () => {
  it("replaces a summary with the article's main text", async () => {
    const f = fakeCtx({ hosts: ["news.example.com"], fixtures });
    const out = await readabilityTransform.apply(f.ctx, structuredClone(item));
    expect(out.summaryOnly).toBe(false);
    expect(out.author).toBe("Ada Reporter");
    expect(out.html).toContain("Paragraph 6.");
    expect(out.html).not.toContain("Subscribe");
    expect(out.html).not.toContain("Sports");
    // Links and images resolve against the article's address.
    expect(out.html).toContain('src="https://news.example.com/img/bridge.jpg"');
    expect(out.html).toContain('href="https://news.example.com/more"');
    expect(f.requests).toHaveLength(1);
  });

  it("leaves items that already have full text alone", async () => {
    const f = fakeCtx({ hosts: ["news.example.com"], fixtures });
    const full = { ...item, summaryOnly: false };
    expect(await readabilityTransform.apply(f.ctx, full)).toBe(full);
    const noUrl = { ...item, url: undefined };
    expect(await readabilityTransform.apply(f.ctx, noUrl)).toBe(noUrl);
    expect(f.requests).toHaveLength(0);
  });

  it.each([
    ["an error page", { status: 404, body: "gone", contentType: "text/html" }],
    [
      "a page without an article",
      { body: "<html><head></head><body><p>Hi</p></body></html>", contentType: "text/html" },
    ],
    ["a non-HTML response", { body: "{}", contentType: "application/json" }],
  ])("keeps the summary on %s", async (_name, fixture) => {
    const f = fakeCtx({
      hosts: ["news.example.com"],
      fixtures: { "https://news.example.com/2026/flood": fixture },
    });
    const original = structuredClone(item);
    expect(await readabilityTransform.apply(f.ctx, original)).toBe(original);
  });

  it("keeps a summary that is longer than what the page yields", async () => {
    const long = { ...item, html: [1, 2, 3, 4, 5, 6, 7, 8].map(paragraph).join("") };
    const f = fakeCtx({ hosts: ["news.example.com"], fixtures });
    expect(await readabilityTransform.apply(f.ctx, long)).toBe(long);
  });

  it("decodes the page's declared charset", () => {
    const latin1 = new Uint8Array([0x63, 0x61, 0x66, 0xe9]); // "café" in ISO-8859-1
    expect(decodePage(latin1, "text/html; charset=iso-8859-1")).toBe("café");
    const meta = new TextEncoder().encode('<meta charset="windows-1252">');
    expect(decodePage(new Uint8Array([...meta, 0x93, 0x94]), "text/html")).toContain("“”");
    expect(decodePage(new TextEncoder().encode("café"), "text/html")).toBe("café");
  });

  it("finds nothing in an empty page", () => {
    expect(extractArticle("", "https://x.example/")).toBeNull();
  });

  it("runs before the images transform", () => {
    const ids = plugins.filter((p) => p.kind === "transform").map((p) => p.id);
    expect(ids.indexOf("readability")).toBeLessThan(ids.indexOf("images"));
  });
});
