import * as z from "zod";
import { defineDelivery, PermanentError } from "../types.ts";

export const DownloadConfig = z.object({
  keep: z
    .number()
    .int()
    .min(1)
    .max(365)
    .default(10)
    .describe("How many past editions to keep for download"),
});
export type DownloadConfig = z.infer<typeof DownloadConfig>;

/** Keeps EPUBs on the server for download from the edition's page. */
export const downloadDelivery = defineDelivery<DownloadConfig>({
  id: "download",
  version: 1,
  name: "Download from this site",
  description: "Keeps each EPUB here so you can download it from the edition's page.",
  hosts: [],
  config: DownloadConfig,
  async send(ctx, cfg, epub) {
    ctx.signal.throwIfAborted();
    if (!ctx.files) throw new PermanentError("File storage is not available");
    const storedPath = await ctx.files.save(epub.filename, epub.bytes);
    await ctx.files.prune(cfg.keep);
    return { storedPath, message: `Stored ${epub.filename}` };
  },
});
