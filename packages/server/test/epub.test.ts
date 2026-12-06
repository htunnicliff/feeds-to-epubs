import { describe, expect, test } from "vite-plus/test";
import {
  buildEdition,
  editionTitle,
  EpubTooLargeError,
  formatMinutes,
  longDate,
  readingMinutes,
  slugify,
} from "../src/core/epub/build.ts";
import { createZip, readZip } from "../src/core/epub/zip.ts";
import { fixtureEditions } from "./fixtures/editions.ts";
import { assertWellFormedXml } from "./support/xml.ts";

const [newsletters, volumes] = fixtureEditions();

describe("zip writer", () => {
  test("mimetype is the first entry, stored uncompressed", () => {
    const zip = Buffer.from(
      createZip([
        { name: "mimetype", data: "application/epub+zip", store: true },
        { name: "a.txt", data: "hello ".repeat(100) },
      ]),
    );
    // Local header: signature, then method 0 (stored) at offset 8, name at 30.
    expect(zip.readUInt32LE(0)).toBe(0x04034b50);
    expect(zip.readUInt16LE(8)).toBe(0);
    expect(zip.subarray(30, 38).toString()).toBe("mimetype");
    expect(zip.subarray(38, 58).toString()).toBe("application/epub+zip");
    const files = readZip(zip);
    expect(files.get("a.txt")?.toString()).toBe("hello ".repeat(100));
  });

  test("refuses duplicate names", () => {
    expect(() =>
      createZip([
        { name: "a", data: "1" },
        { name: "a", data: "2" },
      ]),
    ).toThrow(/Duplicate/);
  });
});

describe("EPUB builder", () => {
  const [epub] = buildEdition(newsletters.options);
  const files = readZip(epub.bytes);

  test("has the EPUB 3 package files", () => {
    expect([...files.keys()][0]).toBe("mimetype");
    expect(files.get("META-INF/container.xml")?.toString()).toContain("full-path=");
    const opf = [...files.entries()].find(([n]) => n.endsWith(".opf"))?.[1].toString() ?? "";
    expect(opf).toContain(`version="3.0"`);
    expect(opf).toMatch(
      /<dc:title[^>]*>Morning newsletters for Saturday, the 5th of December, 2026<\/dc:title>/,
    );
    expect(opf).toMatch(
      /<meta property="dcterms:modified">\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ<\/meta>/,
    );
    expect([...files.keys()].some((n) => n.endsWith("nav.xhtml"))).toBe(true);
  });

  test("every XHTML document is well-formed", () => {
    const docs = [...files.entries()].filter(([n]) => /\.(xhtml|opf|xml)$/.test(n));
    expect(docs.length).toBeGreaterThan(4);
    for (const [name, data] of docs) {
      try {
        assertWellFormedXml(data.toString());
      } catch (error) {
        throw new Error(`${name}: ${(error as Error).message}`, { cause: error });
      }
    }
  });

  test("chapters are grouped by source and images are embedded", () => {
    const nav = [...files.entries()].find(([n]) => n.endsWith("nav.xhtml"))?.[1].toString() ?? "";
    expect(nav.indexOf("Gardening Weekly")).toBeLessThan(nav.indexOf("Essays"));
    expect(nav).toContain("On writing well &amp; other &lt;things&gt;");
    const images = [...files.keys()].filter((n) => n.includes("images/"));
    expect(images).toHaveLength(1); // the cid: photo and the logo are the same bytes
    const chapter = files.get("OEBPS/text/c0001.xhtml")?.toString() ?? "";
    expect(chapter).toContain("This week in");
    expect(chapter).toMatch(/<img src="\.\.\/images\/[0-9a-f]{16}\.png"/);
    expect(chapter).not.toMatch(/list-manage\.com\/track|<script|javascript:/);
  });

  test("the title carries the long date and the filename the date and time", () => {
    expect(epub.title).toBe("Morning newsletters for Saturday, the 5th of December, 2026");
    expect(epub.filename).toBe("morning-newsletters-2026-12-05-0100.epub");
    // The date is the edition's local date.
    expect(editionTitle("X", new Date("2025-12-31T20:00:00Z"), "Asia/Tokyo")).toBe(
      "X for Thursday, the 1st of January, 2026",
    );
    expect(
      [1, 2, 3, 4, 11, 12, 13, 21, 22, 23, 31].map(
        (d) => longDate(new Date(Date.UTC(2026, 0, d, 12))).split(" ")[2],
      ),
    ).toEqual(["1st", "2nd", "3rd", "4th", "11th", "12th", "13th", "21st", "22nd", "23rd", "31st"]);
    expect(slugify("Café Société!")).toBe("cafe-societe");
  });

  test("the title page shows the date, and the contents page links every article", () => {
    const title = files.get("OEBPS/title.xhtml")?.toString() ?? "";
    expect(title).toContain(`<p class="edition-date">Saturday, the 5th of December, 2026</p>`);
    expect(title).not.toContain(`"edition-date"> for`);
    const contents = files.get("OEBPS/contents.xhtml")?.toString() ?? "";
    expect(contents).toContain("In this issue");
    for (const ch of ["c0001", "c0002", "c0003"])
      expect(contents).toContain(`<a href="text/${ch}.xhtml">`);
    const opf = files.get("OEBPS/content.opf")?.toString() ?? "";
    expect(opf.indexOf(`idref="title"`)).toBeLessThan(opf.indexOf(`idref="contents"`));
  });

  test("reading times: per article, in the contents and in total", () => {
    expect(readingMinutes("<p>word</p>")).toBe(1);
    expect(readingMinutes(`<p>${"word ".repeat(2300)}</p><img src="x.png" alt=""/>`)).toBe(10);
    expect(readingMinutes("<p>&amp; — · 1</p>")).toBe(1);
    expect(formatMinutes(7)).toBe("7 min");
    expect(formatMinutes(60)).toBe("1 hr");
    expect(formatMinutes(95)).toBe("1 hr 35 min");
    expect(files.get("OEBPS/text/c0002.xhtml")?.toString()).toContain(" · 1 min read · ");
    expect(files.get("OEBPS/contents.xhtml")?.toString()).toContain(
      `<span class="contents-time">1 min</span>`,
    );
    expect(files.get("OEBPS/title.xhtml")?.toString()).toContain(
      "3 articles · about 3 min of reading",
    );
  });

  test("landmarks and guide open the book at the first article; the blurb lists headlines", () => {
    const nav = files.get("OEBPS/nav.xhtml")?.toString() ?? "";
    expect(nav).toContain(`<a epub:type="bodymatter" href="text/c0001.xhtml">`);
    expect(nav).toContain(`<a epub:type="toc" href="contents.xhtml">`);
    const opf = files.get("OEBPS/content.opf")?.toString() ?? "";
    expect(opf).toContain(`<reference type="text" title="Start reading" href="text/c0001.xhtml"/>`);
    expect(opf).toContain(`<reference type="toc" title="In this issue" href="contents.xhtml"/>`);
    expect(opf).toContain(
      "<dc:description>In this issue: This week in gardening; On writing well &amp; other &lt;things&gt;; Plain text only.</dc:description>",
    );
  });

  test("a one-source edition has no divider page and a flat contents", () => {
    const [one] = buildEdition({
      ...newsletters.options,
      sections: [newsletters.options.sections[1]],
    });
    const z = readZip(one.bytes);
    expect([...z.keys()].some((n) => /text\/s\d+\.xhtml/.test(n))).toBe(false);
    const nav = z.get("OEBPS/nav.xhtml")?.toString() ?? "";
    expect(nav).not.toContain("Essays");
    expect(nav).toContain(`<li><a href="text/c0001.xhtml">`);
    expect(z.get("OEBPS/contents.xhtml")?.toString()).not.toContain("contents-section");
    // With two sources, each gets its divider.
    expect([...files.keys()].filter((n) => /text\/s\d+\.xhtml/.test(n))).toHaveLength(2);
  });

  test("splits into numbered volumes under the size cap", () => {
    const parts = buildEdition(volumes.options);
    expect(parts.length).toBeGreaterThan(1);
    parts.forEach((p, i) => {
      expect(p.bytes.byteLength).toBeLessThanOrEqual(12_000);
      expect(p).toMatchObject({ volume: i + 1, volumes: parts.length });
      expect(p.title).toContain(`(${i + 1} of ${parts.length})`);
      expect(readZip(p.bytes).get("OEBPS/title.xhtml")?.toString()).toContain(
        `Part ${i + 1} of ${parts.length}`,
      );
    });
    const ids = parts.flatMap((p) =>
      [...readZip(p.bytes).values()]
        .map((d) => /Long item (\d+)/.exec(d.toString())?.[1])
        .filter(Boolean),
    );
    expect(new Set(ids).size).toBe(6);
  });

  test("an item too large for any volume is an error", () => {
    expect(() => buildEdition({ ...volumes.options, maxBytes: 2_000 })).toThrow(EpubTooLargeError);
  });
});

describe("emoji for Kindle", () => {
  const sections = [
    {
      title: "Mail 📬",
      items: [
        {
          id: "e1",
          title: "Ready to start listening? 🎧",
          author: "Reader 📖",
          publishedAt: Date.UTC(2026, 11, 5),
          html: "<h3>📚 Explore</h3><p>Body</p>",
          assets: [],
        },
        { id: "e2", title: "🎉", publishedAt: Date.UTC(2026, 11, 5), html: "<p>x</p>", assets: [] },
      ],
    },
  ];
  const text = (stripEmoji: boolean) => {
    const [epub] = buildEdition({ name: "Morning ☕️", date: new Date(), sections, stripEmoji });
    return [...readZip(epub.bytes).values()].map((b) => b.toString()).join("\n");
  };

  test("removes them from titles, the TOC and text when the delivery asks", () => {
    const all = text(true);
    expect(all.match(/.{0,40}\p{Extended_Pictographic}.{0,10}/gu)).toBeNull();
    expect(all).toContain("Ready to start listening?</");
    expect(all).toContain("Untitled");
  });

  test("keeps them otherwise", () => {
    expect(text(false)).toContain("🎧");
  });
});
