import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vite-plus/test";
import {
  convertArgs,
  createEinkTransform,
  imageMagick,
  MAX_SIDE,
} from "../../src/plugins/transforms/eink.ts";
import type { Item } from "../../src/plugins/types.ts";
import { describeTransformContract, fakeCtx } from "../kit/plugin-kit.ts";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Array(200).fill(1)]);
const WEBP = new TextEncoder().encode("RIFF\0\0\0\0WEBPVP8 data");
const JPEG_OUT = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16]);

const item: Item = {
  id: "m1",
  title: "Pictures",
  publishedAt: Date.UTC(2026, 11, 5),
  html: '<p><img src="cid:a"><img src="cid:b"><img src="https://x.example/c.png"></p>',
  assets: [
    { ref: "cid:a", mime: "image/png", data: PNG },
    { ref: "cid:b", mime: "image/webp", data: WEBP },
    { ref: "https://x.example/c.png", mime: "image/png" },
  ],
};

function fake(out: (args: string[]) => Uint8Array | Error = () => JPEG_OUT) {
  const calls: string[][] = [];
  const transform = createEinkTransform({
    enabled: () => true,
    convert: async (args) => {
      calls.push(args);
      const r = out(args);
      if (r instanceof Error) throw r;
      return r;
    },
  });
  return { transform, calls };
}

describeTransformContract(fake().transform, { item });

describe("eink transform", () => {
  it("converts every embedded image to a grayscale JPEG", async () => {
    const { transform, calls } = fake();
    const out = await transform.apply(fakeCtx({ hosts: [] }).ctx, structuredClone(item));
    expect(out.assets.map((a) => [a.ref, a.mime, a.data?.byteLength])).toEqual([
      ["cid:a", "image/jpeg", JPEG_OUT.byteLength],
      ["cid:b", "image/jpeg", JPEG_OUT.byteLength],
      ["https://x.example/c.png", "image/png", undefined],
    ]);
    // The input coder comes from the sniffed bytes, never from a guess.
    expect(calls.map((a) => a[0])).toEqual(["png:-[0]", "webp:-[0]"]);
  });

  it("keeps the original when conversion fails, grows a safe format, or returns junk", async () => {
    const big = new Uint8Array([0xff, 0xd8, 0xff, ...Array(500).fill(0)]);
    const { transform } = fake((args) =>
      args[0] === "png:-[0]" ? big : new Error("policy denied"),
    );
    const out = await transform.apply(fakeCtx({ hosts: [] }).ctx, structuredClone(item));
    expect(out.assets.map((a) => a.mime)).toEqual(["image/png", "image/webp", "image/png"]);

    const junk = fake(() => new Uint8Array([1, 2, 3]));
    const out2 = await junk.transform.apply(fakeCtx({ hosts: [] }).ctx, structuredClone(item));
    expect(out2.assets[0]?.mime).toBe("image/png");
  });

  it("does nothing when image processing is off", async () => {
    const transform = createEinkTransform({
      enabled: () => false,
      convert: () => Promise.reject(new Error("should not run")),
    });
    const input = structuredClone(item);
    expect(await transform.apply(fakeCtx({ hosts: [] }).ctx, input)).toBe(input);
  });

  it("builds fixed ImageMagick arguments", () => {
    expect(convertArgs("image/gif")).toEqual(
      expect.arrayContaining(["gif:-[0]", "-strip", "Gray", `${MAX_SIDE}x${MAX_SIDE}>`, "jpeg:-"]),
    );
    expect(() => convertArgs("image/svg+xml")).toThrow();
  });
});

const hasConvert = (() => {
  try {
    execFileSync("convert", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!hasConvert)("eink transform with ImageMagick", () => {
  it("shrinks and grays a real image", async () => {
    const png = execFileSync("convert", ["-size", "2400x1600", "gradient:red-blue", "png:-"]);
    const out = await imageMagick(convertArgs("image/png"), png, new AbortController().signal);
    const info = execFileSync("identify", ["-format", "%m %w %h %[colorspace]", "-"], {
      input: out,
    }).toString();
    expect(info).toBe("JPEG 1200 800 Gray");
  });
});
