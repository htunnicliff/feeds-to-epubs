import { imageRefs } from "../../core/sanitize.ts";
import { defineTransform, type ItemAsset } from "../types.ts";

/** Most images fetched for one item; the rest keep their alt text. */
export const MAX_IMAGES = 40;
/** Largest single image. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
/** Largest total for one item, so one newsletter can't crowd out the rest. */
export const MAX_ITEM_IMAGE_BYTES = 20 * 1024 * 1024;
const CONCURRENCY = 4;

/**
 * Formats every EPUB reader, Kindle included, can show. WebP is valid EPUB
 * but Send to Kindle can reject a book for it, so it isn't requested or kept;
 * converting it needs the image-processing transform (#44).
 */
const FORMATS = ["image/jpeg", "image/png", "image/gif"] as const;

/** The real format from the file's magic bytes, whatever the server claimed. */
export function sniffImage(bytes: Uint8Array): (typeof FORMATS)[number] | null {
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a
  )
    return "image/png";
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38)
    return "image/gif";
  return null;
}

/**
 * Fetch the remote images an item's HTML shows and attach them as assets, so
 * the EPUB carries them instead of `[alt text]`. Only images the sanitizer
 * would keep are fetched: tracking pixels and hidden images never are. An
 * image that fails, is too big or isn't JPEG/PNG/GIF is skipped and keeps its
 * alt text; the item itself never fails.
 */
export const imagesTransform = defineTransform({
  id: "images",
  version: 1,
  name: "Embed images",
  description: "Download the pictures in each item so they show on the e-reader",
  hosts: [],
  hostsFromItem: true,
  async apply(ctx, item) {
    const have = new Set(item.assets.filter((a) => a.data).map((a) => a.ref));
    const wanted = imageRefs(item.html, item.url)
      .filter((ref) => /^https?:/i.test(ref) && !have.has(ref))
      .slice(0, MAX_IMAGES);
    if (wanted.length === 0) return item;

    const fetched = new Map<string, ItemAsset>();
    let total = 0;
    let failed = 0;
    const queue = [...wanted];
    const worker = async () => {
      for (let ref = queue.shift(); ref; ref = queue.shift()) {
        ctx.signal.throwIfAborted();
        try {
          const res = await ctx.http.fetch(ref, {
            headers: { accept: FORMATS.join(", ") },
            accept: ["image/"],
            maxBytes: MAX_IMAGE_BYTES,
            timeoutMs: 15_000,
          });
          const mime = res.status === 200 ? sniffImage(res.bytes) : null;
          if (!mime || total + res.bytes.byteLength > MAX_ITEM_IMAGE_BYTES) {
            failed++;
            continue;
          }
          total += res.bytes.byteLength;
          fetched.set(ref, { ref, mime, data: res.bytes });
        } catch {
          ctx.signal.throwIfAborted();
          failed++;
        }
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    if (failed > 0)
      ctx.log.info("some images were not embedded", {
        item: item.id,
        embedded: fetched.size,
        skipped: failed,
      });
    // Keep the document's order, and drop data-less placeholders now filled.
    const added = wanted.flatMap((ref) => fetched.get(ref) ?? []);
    const filled = new Set(added.map((a) => a.ref));
    return {
      ...item,
      assets: [...item.assets.filter((a) => a.data || !filled.has(a.ref)), ...added],
    };
  },
});
