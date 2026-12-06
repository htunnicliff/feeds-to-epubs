import { execFile } from "node:child_process";
import { defineTransform, type ItemAsset, type TransformPlugin } from "../types.ts";
import { sniffImage } from "./images.ts";

/** Longest side after resizing; Kindle screens are at most 1264×1680 or so. */
export const MAX_SIDE = 1200;
export const JPEG_QUALITY = 75;
const TIMEOUT_MS = 20_000;
const MAX_OUTPUT_BYTES = 10 * 1024 * 1024;

/** ImageMagick coder for each input format; anything else is left alone. */
const CODERS: Record<string, string> = {
  "image/jpeg": "jpeg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
};

/** Formats every reader shows; a conversion that comes out bigger keeps these as they are. */
const READER_SAFE = new Set(["image/jpeg", "image/png", "image/gif"]);

/** Runs the converter: image bytes in on stdin, JPEG bytes out on stdout. */
export type Convert = (
  args: string[],
  input: Uint8Array,
  signal: AbortSignal,
) => Promise<Uint8Array>;

/**
 * Arguments for ImageMagick 6 `convert`. The input coder is fixed from the
 * sniffed format (never guessed by ImageMagick), only the first frame of an
 * animation is read, and the output is always a baseline grayscale JPEG.
 */
export function convertArgs(mime: string): string[] {
  const coder = CODERS[mime];
  if (!coder) throw new Error(`Unsupported image type ${mime}`);
  return [
    `${coder}:-[0]`,
    "-auto-orient",
    "-strip",
    "-background",
    "white",
    "-alpha",
    "remove",
    "-alpha",
    "off",
    "-colorspace",
    "Gray",
    "-resize",
    `${MAX_SIDE}x${MAX_SIDE}>`,
    "-quality",
    String(JPEG_QUALITY),
    "jpeg:-",
  ];
}

/** `convert` on the PATH, killed after 20 seconds. The ImageMagick policy limits it further. */
export const imageMagick: Convert = (args, input, signal) =>
  new Promise((resolve, reject) => {
    const child = execFile(
      "convert",
      args,
      {
        encoding: "buffer",
        maxBuffer: MAX_OUTPUT_BYTES,
        timeout: TIMEOUT_MS,
        killSignal: "SIGKILL",
        signal,
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", MAGICK_THREAD_LIMIT: "1" },
      },
      (err, stdout, stderr) => {
        if (err) {
          const detail = stderr.toString().trim().split("\n")[0];
          reject(new Error(detail || err.message));
        } else resolve(new Uint8Array(stdout));
      },
    );
    child.stdin?.on("error", () => {}); // reported through the exit status instead
    child.stdin?.end(input);
  });

/** Whether this process may start the converter (Node's permission model). */
export function childProcessAllowed(): boolean {
  const permission = (process as { permission?: { has(scope: string): boolean } }).permission;
  return !permission || permission.has("child");
}

export function createEinkTransform(
  opts: { convert?: Convert; enabled?: () => boolean } = {},
): TransformPlugin {
  const convert = opts.convert ?? imageMagick;
  const enabled =
    opts.enabled ?? (() => process.env.IMAGE_PROCESSING === "true" && childProcessAllowed());
  return defineTransform({
    id: "eink",
    version: 1,
    name: "Optimize images for e-ink",
    description:
      "Grayscale, at most 1200 px, JPEG: smaller books that look the same on a Kindle. Converts WebP too.",
    hosts: [],
    async apply(ctx, item) {
      if (!item.assets.some((a) => a.data)) return item;
      if (!enabled()) {
        ctx.log.info("image processing is off on this server (IMAGE_PROCESSING)", {
          item: item.id,
        });
        return item;
      }
      let failed = 0;
      const assets: ItemAsset[] = [];
      for (const asset of item.assets) {
        ctx.signal.throwIfAborted();
        const mime = asset.data ? (sniffImage(asset.data) ?? sniffWebp(asset.data)) : null;
        if (!asset.data || !mime) {
          assets.push(asset);
          continue;
        }
        try {
          const out = await convert(convertArgs(mime), asset.data, ctx.signal);
          if (sniffImage(out) !== "image/jpeg") throw new Error("converter returned no JPEG");
          const bigger = out.byteLength >= asset.data.byteLength && READER_SAFE.has(mime);
          assets.push(bigger ? asset : { ...asset, mime: "image/jpeg", data: out });
        } catch {
          ctx.signal.throwIfAborted();
          failed++;
          assets.push(asset);
        }
      }
      if (failed > 0) ctx.log.info("some images were left as they were", { item: item.id, failed });
      return { ...item, assets };
    },
  });
}

function sniffWebp(bytes: Uint8Array): "image/webp" | null {
  const tag = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));
  return bytes.byteLength > 12 && tag(0) === "RIFF" && tag(8) === "WEBP" ? "image/webp" : null;
}

export const einkTransform = createEinkTransform();
