import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vite-plus/test";
import { imageRefs, pickFromSrcset, sanitizeHtml, stripEmoji } from "../src/core/sanitize.ts";
import { assertWellFormedXml } from "./support/xml.ts";

const fixtureDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures/newsletters");
const embedAll = (ref: string) => `images/${encodeURIComponent(ref).slice(0, 20)}.png`;

describe("sanitizer: removes what doesn't belong in a book", () => {
  test.each([
    ["script", `<p>a</p><script>alert(1)</script>`, "<p>a</p>"],
    ["style element", `<style>p{}</style><p>a</p>`, "<p>a</p>"],
    ["iframe", `<iframe src="https://x.example"></iframe><p>a</p>`, "<p>a</p>"],
    ["form", `<form><input name="e"><button>Go</button></form><p>a</p>`, "<p>a</p>"],
    ["svg with script", `<svg><script>alert(1)</script></svg><p>a</p>`, "<p>a</p>"],
    [
      "event handlers and style attributes",
      `<p onclick="x()" style="color:red" class="c">a</p>`,
      "<p>a</p>",
    ],
    [
      "unknown elements, keeping their text",
      `<custom-thing x="1">hi <b>there</b></custom-thing>`,
      "hi <b>there</b>",
    ],
  ])("%s", (_name, input, expected) => {
    expect(sanitizeHtml(input)).toBe(expected);
  });

  test.each([
    `<a href="javascript:alert(1)">x</a>`,
    `<a href="JaVaScRiPt:alert(1)">x</a>`,
    `<a href="java&#x09;script:alert(1)">x</a>`,
    `<a href=" javascript:alert(1)">x</a>`,
    `<a href="data:text/html,<script>alert(1)</script>">x</a>`,
    `<a href="vbscript:x">x</a>`,
  ])("drops a dangerous href: %s", (input) => {
    expect(sanitizeHtml(input)).toBe("<a>x</a>");
  });

  test("keeps http(s) and mailto links, resolving relative ones", () => {
    expect(
      sanitizeHtml(`<a href="/post">p</a> <a href="mailto:a@b.c">m</a>`, {
        baseUrl: "https://ex.com/x/",
      }),
    ).toBe(`<a href="https://ex.com/post">p</a> <a href="mailto:a@b.c">m</a>`);
  });

  test("removes characters XML can't hold", () => {
    expect(sanitizeHtml("<p>a\u0001b￾c</p>")).toBe("<p>abc</p>");
  });
});

describe("sanitizer: images", () => {
  test("embedded images point at EPUB paths; others fall back to alt text", () => {
    const out = sanitizeHtml(
      `<img src="https://cdn.ex.com/a.png" alt="A" width="300" height="x"><img src="https://cdn.ex.com/b.png" alt="B">`,
      { resolveImage: (ref) => (ref.endsWith("a.png") ? "images/a.png" : null) },
    );
    expect(out).toBe(`<img src="images/a.png" alt="A" width="300"/>[B]`);
  });

  test.each([
    `<img src="https://ex.com/p.gif" width="1" height="1">`,
    `<img src="https://ex.com/p.gif" style="display:none">`,
    `<img src="https://ex.com/p.gif" style="width:0px">`,
    `<img src="https://open.list-manage.com/track/open.php?u=1">`,
    `<img src="https://ct.sendgrid.net/wf/open?upn=abc">`,
    `<img src="javascript:alert(1)">`,
  ])("drops tracking pixels and bad sources: %s", (input) => {
    expect(sanitizeHtml(input, { resolveImage: embedAll })).toBe("");
  });

  test("cid: images from email are kept for the resolver", () => {
    expect(
      sanitizeHtml(`<img src="cid:photo1@ex.com" alt="P">`, { resolveImage: () => "images/p.jpg" }),
    ).toBe(`<img src="images/p.jpg" alt="P"/>`);
  });

  test("imageRefs lists embeddable images and skips pixels", () => {
    const html = readFileSync(path.join(fixtureDir, "layout-table.html"), "utf8");
    expect(imageRefs(html)).toEqual(["https://cdn.example.com/logo.png", "cid:photo1@example.com"]);
  });

  test("images inside picture elements are kept (Substack wraps every photo in one)", () => {
    const html = `<picture><source type="image/webp" srcset="https://cdn.example.com/a.webp 1456w"><img src="https://cdn.example.com/a.jpg" alt="A"></picture>`;
    expect(imageRefs(html)).toEqual(["https://cdn.example.com/a.jpg"]);
    expect(sanitizeHtml(html, { resolveImage: () => "images/a.jpg" })).toBe(
      `<img src="images/a.jpg" alt="A"/>`,
    );
  });

  test("a picture whose img has no src uses its JPEG source over WebP", () => {
    const html = `<picture><source type="image/webp" srcset="https://x.example/a.webp 800w"><source type="image/jpeg" srcset="https://x.example/a-424.jpg 424w, https://x.example/a-848.jpg 848w"><img alt="A"></picture>`;
    expect(imageRefs(html)).toEqual(["https://x.example/a-848.jpg"]);
  });

  test("lazy-loaded images use data-src or srcset instead of the placeholder", () => {
    expect(
      imageRefs(
        `<img src="data:image/gif;base64,R0lGOD" data-src="https://x.example/lazy.jpg">` +
          `<img srcset="https://x.example/s.jpg 400w, https://x.example/m.jpg 1200w, https://x.example/l.jpg 2400w">` +
          `<img src="/rel.png">`,
        "https://x.example/post",
      ),
    ).toEqual([
      "https://x.example/lazy.jpg",
      "https://x.example/m.jpg",
      "https://x.example/rel.png",
    ]);
  });

  test("pickFromSrcset", () => {
    expect(pickFromSrcset("a.jpg 1x, b.jpg 2x, c.jpg 3x")).toBe("b.jpg");
    expect(pickFromSrcset("a.jpg 2000w, b.jpg 3000w")).toBe("a.jpg");
    expect(pickFromSrcset("https://x.example/w_1456,c_limit/a.jpg 1456w")).toBe(
      "https://x.example/w_1456,c_limit/a.jpg",
    );
    expect(pickFromSrcset("only.jpg")).toBe("only.jpg");
    expect(pickFromSrcset("")).toBeNull();
  });
});

describe("sanitizer: headings and leftovers", () => {
  test("a first heading that repeats the title is removed", () => {
    expect(
      sanitizeHtml(`<div><div> <h1>On Writing — Well!</h1></div><p>Body</p></div>`, {
        title: "On writing: well",
      }),
    ).toBe("<div><div> </div><p>Body</p></div>");
  });

  test("a heading after the text starts, or a different one, stays", () => {
    expect(sanitizeHtml(`<p>Intro</p><h1>Title</h1>`, { title: "Title" })).toBe(
      "<p>Intro</p><h1>Title</h1>",
    );
    expect(sanitizeHtml(`<h1>Other</h1><p>x</p>`, { title: "Title" })).toBe(
      "<h1>Other</h1><p>x</p>",
    );
  });

  test("headings are shifted below the chapter title, never promoted", () => {
    expect(sanitizeHtml(`<h1>A</h1><h2>B</h2><h6>C</h6>`, { topHeading: 3 })).toBe(
      "<h3>A</h3><h4>B</h4><h6>C</h6>",
    );
    expect(sanitizeHtml(`<h4>A</h4>`, { topHeading: 3 })).toBe("<h4>A</h4>");
  });

  test("empty inline leftovers are dropped", () => {
    expect(sanitizeHtml(`<p>a<strong> </strong>b<em></em></p><h2></h2>`)).toBe("<p>a b</p>");
  });
});

describe("sanitizer: in-page links", () => {
  const base = "https://writer.example.com/p/post";

  test("footnote links stay in the book", () => {
    const out = sanitizeHtml(
      `<p>Claim<sup><a href="#fn:1" id="fnref:1">1</a></sup> and <a href="${base}#fn2">2</a></p>` +
        `<ol><li id="fn:1">Note one <a href="#fnref:1">↩</a></li></ol><p><a name="fn2"></a>Note two</p>`,
      { baseUrl: base },
    );
    expect(out).toContain(`<a id="fnref_1" href="#fn_1">1</a>`);
    expect(out).toContain(`<a href="#fn2">2</a>`);
    expect(out).toContain(`<li id="fn_1">Note one <a href="#fnref_1">↩</a></li>`);
    expect(out).toContain(`<a id="fn2"></a>Note two`);
    assertWellFormedXml(`<div>${out}</div>`);
  });

  test("links to targets that don't exist lose their href; duplicate ids are dropped", () => {
    expect(sanitizeHtml(`<a href="#nowhere">x</a>`)).toBe("<a>x</a>");
    expect(sanitizeHtml(`<p id="a">1</p><p id="a">2</p><p id="1st">3</p>`)).toBe(
      `<p id="a">1</p><p>2</p><p id="x1st">3</p>`,
    );
  });

  test("links to other pages keep their absolute URL", () => {
    expect(sanitizeHtml(`<a href="/other#top">x</a>`, { baseUrl: base })).toBe(
      `<a href="https://writer.example.com/other#top">x</a>`,
    );
  });

  test("empty anchors with an id survive tidying", () => {
    expect(sanitizeHtml(`<span id="t"></span><a href="#t">top</a>`)).toBe(
      `<span id="t"></span><a href="#t">top</a>`,
    );
  });
});

describe("sanitizer: structure", () => {
  test("layout tables are flattened; data tables are kept", () => {
    const out = sanitizeHtml(
      `<table role="presentation"><tr><td><p>Intro</p></td></tr></table>` +
        `<table><tr><th>Plant</th><th>Days</th></tr><tr><td>Radish</td><td>25</td></tr></table>`,
    );
    expect(out).toBe(
      "<div><p>Intro</p></div><table><tbody><tr><th>Plant</th><th>Days</th></tr><tr><td>Radish</td><td>25</td></tr></tbody></table>",
    );
  });

  test("content-model repairs: blocks inside phrasing, stray list items", () => {
    expect(sanitizeHtml("<b><p>x</p></b>")).toBe("<p>x</p>");
    expect(sanitizeHtml("<h2><div>t</div></h2>")).toBe("<div><div>t</div></div>");
    expect(sanitizeHtml("<div><li>a</li><li>b</li></div>")).toBe(
      "<div><ul><li>a</li><li>b</li></ul></div>",
    );
  });

  test("legacy tags become safe equivalents", () => {
    expect(sanitizeHtml(`<center><font color="red">x</font></center>`)).toBe(
      "<div><span>x</span></div>",
    );
  });
});

describe("sanitizer: real-world newsletters", () => {
  const files = readdirSync(fixtureDir).filter((f) => f.endsWith(".html"));
  test.each(files)("%s produces well-formed XHTML with nothing executable", (file) => {
    const html = readFileSync(path.join(fixtureDir, file), "utf8");
    const out = sanitizeHtml(html, { resolveImage: embedAll, baseUrl: "https://example.com/" });
    assertWellFormedXml(`<body>${out}</body>`);
    expect(out).not.toMatch(/<script|<style|<iframe|<form|<input|\son\w+=|javascript:|style=/i);
    expect(out.length).toBeGreaterThan(50);
  });

  test("the layout-table newsletter keeps its content and loses its scaffolding", () => {
    const html = readFileSync(path.join(fixtureDir, "layout-table.html"), "utf8");
    const out = sanitizeHtml(html, { resolveImage: embedAll });
    expect(out).toContain("<h1>This week in <span>gardening</span></h1>");
    expect(out).toContain(`<a href="https://example.com/post?utm_source=x">the full post</a>`);
    expect(out).toContain("<a>this sneaky link</a>");
    expect(out).toContain("<li>Basil &lt;3</li>");
    expect(out).toContain("<th>Plant</th>");
    expect(out).not.toContain("list-manage.com/track");
    expect(out).not.toContain("Weekly Digest</title>");
  });
});

describe("the test's XML checker", () => {
  test("catches malformed output", () => {
    expect(() => assertWellFormedXml("<p>a<b>c</p></b>")).toThrow();
    expect(() => assertWellFormedXml("<p>a & b</p>")).toThrow(/&/);
    expect(() => assertWellFormedXml("<p>a < b</p>")).toThrow(/</);
    expect(() => assertWellFormedXml("<p>")).toThrow(/Unclosed/);
    expect(() => assertWellFormedXml(`<p a="1" a="2"/>`)).toThrow(/Duplicate/);
    expect(() => assertWellFormedXml(`<p>a &amp; <br/> &#160;</p>`)).not.toThrow();
  });
});

describe("stripEmoji", () => {
  test("removes color emoji and keeps symbols e-reader fonts have", () => {
    expect(stripEmoji("You're in. Ready to start listening? 🎧")).toBe(
      "You're in. Ready to start listening?",
    );
    expect(stripEmoji("📚 Explore our audiobook library")).toBe("Explore our audiobook library");
    expect(stripEmoji("⬇️ Take your listening offline")).toBe("⬇ Take your listening offline");
    expect(stripEmoji("Family 👩‍👩‍👧 trip 👍🏽 to 🇯🇵 at 1️⃣ pm")).toBe("Family trip to at pm");
    expect(stripEmoji("Plain text, 2 + 2 = 4 #1 *ok*")).toBe("Plain text, 2 + 2 = 4 #1 *ok*");
    expect(stripEmoji("Ünïcode — “quotes” ✓ ☀ 中文")).toBe("Ünïcode — “quotes” ✓ ☀ 中文");
  });

  test("applies to chapter text when asked", () => {
    const html = "<h3>🎧 Listen</h3><p>Hi 👋 there</p>";
    expect(sanitizeHtml(html, { stripEmoji: true })).toBe("<h3> Listen</h3><p>Hi there</p>");
    expect(sanitizeHtml(html)).toContain("🎧");
  });
});
