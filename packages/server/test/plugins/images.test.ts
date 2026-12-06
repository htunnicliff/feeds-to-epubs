import { describe, expect, it } from "vite-plus/test";
import { buildEdition } from "../../src/core/epub/build.ts";
import {
  imagesTransform,
  MAX_IMAGE_BYTES,
  sniffImage,
} from "../../src/plugins/transforms/images.ts";
import type { Item } from "../../src/plugins/types.ts";
import { describeTransformContract, fakeCtx, type Fixtures } from "../kit/plugin-kit.ts";
import { readZip } from "../../src/core/epub/zip.ts";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46]);
const WEBP = new TextEncoder().encode("RIFF\0\0\0\0WEBPVP8 ");

const item: Item = {
  id: "m1",
  title: "Welcome",
  publishedAt: Date.UTC(2026, 11, 5),
  url: "https://news.example.com/issues/1",
  html: `<p><img src="https://cdn.example.com/logo.png" alt="Logo">
    <img src="/hero.jpg" alt="Hero" width="600">
    <img src="https://track.example.net/open.gif" width="1" height="1" alt="">
    <img src="https://cdn.example.com/hidden.png" style="display:none" alt="hidden">
    <img src="https://cdn.example.com/photo.webp" alt="Photo">
    <img src="https://cdn.example.com/broken.png" alt="Broken">
    <img src="cid:inline-1" alt="Inline"></p>`,
  assets: [{ ref: "cid:inline-1", mime: "image/png", data: PNG }],
};

const fixtures: Fixtures = {
  "https://cdn.example.com/logo.png": { body: PNG, contentType: "image/png" },
  // Servers sometimes mislabel: the bytes decide.
  "https://news.example.com/hero.jpg": { body: JPEG, contentType: "image/png" },
  "https://cdn.example.com/photo.webp": { body: WEBP, contentType: "image/webp" },
  "https://cdn.example.com/broken.png": { status: 404, body: "nope", contentType: "text/html" },
};

describeTransformContract(imagesTransform, { item, fixtures });

describe("images transform", () => {
  it("embeds the images a reader would see, and nothing else", async () => {
    const f = fakeCtx({
      hosts: ["cdn.example.com", "news.example.com", "track.example.net"],
      fixtures,
    });
    const out = await imagesTransform.apply(f.ctx, structuredClone(item));
    expect(out.assets.map((a) => [a.ref, a.mime])).toEqual([
      ["cid:inline-1", "image/png"],
      ["https://cdn.example.com/logo.png", "image/png"],
      ["https://news.example.com/hero.jpg", "image/jpeg"],
    ]);
    const fetched = f.requests.map((r) => r.url);
    // Tracking pixels and hidden images are never requested.
    expect(fetched).not.toContain("https://track.example.net/open.gif");
    expect(fetched).not.toContain("https://cdn.example.com/hidden.png");
    expect(f.requests[0]?.headers.accept).toBe("image/jpeg, image/png, image/gif");
  });

  it("puts the images in the EPUB instead of alt text", async () => {
    const f = fakeCtx({ hosts: ["cdn.example.com", "news.example.com"], fixtures });
    const out = await imagesTransform.apply(f.ctx, structuredClone(item));
    const [epub] = buildEdition({
      name: "Morning",
      date: new Date(Date.UTC(2026, 11, 5, 6)),
      sections: [{ title: "Mail", items: [out] }],
    });
    const files = readZip(epub.bytes);
    const chapter = [...files.entries()].find(([n]) => n.endsWith("c0001.xhtml"))![1].toString();
    expect(chapter.match(/<img /g)).toHaveLength(3);
    expect(chapter).not.toContain("[Logo]");
    expect(chapter).toContain("[Photo]");
    expect(chapter).toContain("[Broken]");
    // The logo and the inline image have the same bytes, so they share a file.
    expect([...files.keys()].filter((n) => n.includes("/images/"))).toHaveLength(2);
  });

  it("leaves an item without remote images alone", async () => {
    const plain = { ...item, html: "<p>No pictures</p>" };
    const f = fakeCtx({ hosts: [] });
    expect(await imagesTransform.apply(f.ctx, plain)).toBe(plain);
  });

  it("skips images over the size limit", async () => {
    const big = new Uint8Array(MAX_IMAGE_BYTES + 1);
    big.set(PNG);
    const f = fakeCtx({
      hosts: ["cdn.example.com"],
      fixtures: { "https://cdn.example.com/logo.png": { body: big, contentType: "image/png" } },
    });
    const out = await imagesTransform.apply(f.ctx, {
      ...item,
      html: `<img src="https://cdn.example.com/logo.png" alt="Logo">`,
      assets: [],
    });
    expect(out.assets).toEqual([]);
  });

  it("sniffs formats from bytes", () => {
    expect(sniffImage(PNG)).toBe("image/png");
    expect(sniffImage(JPEG)).toBe("image/jpeg");
    expect(sniffImage(new TextEncoder().encode("GIF89a"))).toBe("image/gif");
    expect(sniffImage(WEBP)).toBeNull();
    expect(sniffImage(new TextEncoder().encode("<html>"))).toBeNull();
  });
});
