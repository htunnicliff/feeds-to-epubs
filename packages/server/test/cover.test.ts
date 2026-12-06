import { describe, expect, test } from "vite-plus/test";
import {
  COVER_HEIGHT,
  COVER_THEMES,
  COVER_WIDTH,
  coverTheme,
  renderCover,
  renderCoverSvg,
} from "../src/core/epub/cover.ts";
import { buildEdition } from "../src/core/epub/build.ts";
import { readZip } from "../src/core/epub/zip.ts";
import { fixtureEditions } from "./fixtures/editions.ts";
import { assertWellFormedXml } from "./support/xml.ts";

const input = {
  name: "Morning newsletters",
  date: new Date("2026-12-05T16:00:00Z"),
  timeZone: "America/Los_Angeles",
  issue: 42,
  sections: [
    { title: "Money Stuff", headlines: ["Everything is securities fraud", "Déjà vu at the Café"] },
    { title: "The Verge", headlines: ["A very long headline ".repeat(12)] },
  ],
};

function pngSize(png: Uint8Array): { width: number; height: number } {
  const b = Buffer.from(png);
  expect(b.subarray(1, 4).toString()).toBe("PNG");
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
}

describe("covers", () => {
  test.each(COVER_THEMES)("%s renders a PNG at Kindle's cover ratio", async (theme) => {
    const png = await renderCover(input, theme);
    expect(pngSize(png)).toEqual({ width: COVER_WIDTH, height: COVER_HEIGHT });
    expect(COVER_HEIGHT / COVER_WIDTH).toBe(1.6);
  });

  test("text becomes paths, so readers need no fonts", async () => {
    const svg = await renderCoverSvg(input);
    expect(svg).toContain("<path");
    expect(svg).not.toContain("<text");
  });

  test("an edition keeps its theme; editions differ", () => {
    expect(coverTheme("Morning newsletters")).toBe(coverTheme(" morning Newsletters "));
    const themes = new Set(
      ["Morning newsletters", "Evening reading", "Weekend", "Tech", "News", "Long reads"].map(
        coverTheme,
      ),
    );
    expect(themes.size).toBeGreaterThan(1);
  });

  test("copes with an empty edition and characters the fonts lack", async () => {
    const png = await renderCover({
      ...input,
      name: "日本のニュース",
      issue: undefined,
      sections: [{ title: "Источник", headlines: [] }],
    });
    expect(pngSize(png).width).toBe(COVER_WIDTH);
  });
});

describe("EPUB series and cover metadata", () => {
  const [newsletters] = fixtureEditions();
  const cover = { data: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), mime: "image/png" as const };
  const [epub] = buildEdition({ ...newsletters.options, issue: 7, cover });
  const files = readZip(epub.bytes);
  const opf = files.get("OEBPS/content.opf")?.toString() ?? "";

  test("marks the book as an issue of the edition's series", () => {
    assertWellFormedXml(opf);
    expect(opf).toContain(
      `<meta property="belongs-to-collection" id="series">Morning newsletters</meta>`,
    );
    expect(opf).toContain(`<meta refines="#series" property="collection-type">series</meta>`);
    expect(opf).toContain(`<meta refines="#series" property="group-position">7</meta>`);
    expect(opf).toContain(`<meta name="calibre:series" content="Morning newsletters"/>`);
    expect(opf).toContain(`<meta name="calibre:series_index" content="7"/>`);
  });

  test("declares the cover both ways (EPUB 3 and the EPUB 2 meta Kindle reads)", () => {
    expect(opf).toContain(
      `<item id="cover-image" href="images/cover.png" media-type="image/png" properties="cover-image"/>`,
    );
    expect(opf).toContain(`<meta name="cover" content="cover-image"/>`);
    expect(files.get("OEBPS/images/cover.png")).toBeDefined();
  });

  test("no cover, no cover metadata", () => {
    const [plain] = buildEdition(newsletters.options);
    const o = readZip(plain.bytes).get("OEBPS/content.opf")?.toString() ?? "";
    expect(o).not.toContain("cover");
    expect(o).toContain("calibre:series");
    expect(o).not.toContain("series_index");
  });
});
