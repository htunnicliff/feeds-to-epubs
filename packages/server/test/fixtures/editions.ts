import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import { crc32 } from "node:zlib";
import type { BuildEditionOptions } from "../../src/core/epub/build.ts";

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "newsletters");
export const fixtureHtml = (name: string): string => readFileSync(path.join(dir, name), "utf8");

/** A valid 2×2 grayscale PNG, generated so no binary fixture is needed. */
export function tinyPng(): Uint8Array {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(2, 0);
  ihdr.writeUInt32BE(2, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // grayscale
  const raw = Buffer.from([0, 0x00, 0xff, 0, 0xff, 0x00]);
  return new Uint8Array(
    Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]),
  );
}

export function fixtureEditions(): { name: string; options: BuildEditionOptions }[] {
  const png = tinyPng();
  const date = new Date("2026-12-05T08:00:00Z");
  return [
    {
      name: "newsletters",
      options: {
        name: "Morning newsletters",
        date,
        timeZone: "America/Denver",
        sections: [
          {
            title: "Gardening Weekly",
            items: [
              {
                id: "m1",
                title: "This week in gardening",
                author: "Gardening Weekly <news@example.com>",
                publishedAt: date.getTime() - 3_600_000,
                url: "https://example.com/post",
                html: fixtureHtml("layout-table.html"),
                assets: [
                  { ref: "cid:photo1@example.com", mime: "image/png", data: png },
                  { ref: "https://cdn.example.com/logo.png", mime: "image/png", data: png },
                ],
              },
            ],
          },
          {
            title: "Essays",
            items: [
              {
                id: "s1",
                title: "On writing well & other <things>",
                publishedAt: date.getTime() - 7_200_000,
                url: "https://writer.example.com/p/on-writing",
                html: fixtureHtml("substack-like.html"),
                assets: [],
              },
              { id: "s2", title: "Plain text only", publishedAt: date.getTime(), html: "Just some text\nwith a newline", assets: [] },
            ],
          },
        ],
      },
    },
    {
      name: "volumes",
      options: {
        name: "Split edition",
        date,
        maxBytes: 12_000,
        sections: [
          {
            title: "Big source",
            items: Array.from({ length: 6 }, (_, i) => ({
              id: `b${i}`,
              title: `Long item ${i + 1}`,
              publishedAt: date.getTime(),
              html: `<p>${"Lorem ipsum dolor sit amet, consectetur adipiscing elit. ".repeat(40)}</p>`.repeat(3) + `<p>${i}-${"x".repeat(2000)}</p>`,
              assets: [],
            })),
          },
        ],
      },
    },
  ];
}
