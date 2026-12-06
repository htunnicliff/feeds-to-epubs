import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import { defineTransform } from "../types.ts";

/** Largest article page fetched. */
export const MAX_PAGE_BYTES = 5 * 1024 * 1024;
/** Extracted text shorter than this is treated as a failed extraction. */
const MIN_TEXT = 200;

export interface Article {
  title?: string;
  byline?: string;
  html: string;
  textLength: number;
}

/** Decode a page using the charset from its Content-Type or `<meta>`, defaulting to UTF-8. */
export function decodePage(bytes: Uint8Array, contentType: string): string {
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 2048));
  const label =
    /charset\s*=\s*["']?([\w.:-]+)/i.exec(contentType)?.[1] ??
    /<meta[^>]+charset\s*=\s*["']?([\w.:-]+)/i.exec(head)?.[1] ??
    "utf-8";
  try {
    return new TextDecoder(label).decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
}

function textLength(html: string): number {
  const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
  return (document.body.textContent ?? "").replaceAll(/\s+/g, " ").trim().length;
}

/**
 * The main content of an article page, with links and images made absolute
 * against `url`, or null when Readability finds nothing worth keeping.
 */
export function extractArticle(page: string, url: string): Article | null {
  try {
    return extract(page, url);
  } catch {
    // linkedom and Readability throw on some malformed pages.
    return null;
  }
}

function extract(page: string, url: string): Article | null {
  const { document } = parseHTML(page);
  if (!document.head) return null;
  const base = document.createElement("base");
  base.setAttribute("href", url);
  document.head.prepend(base);
  const parsed = new Readability(document).parse();
  if (!parsed?.content) return null;
  const length = textLength(parsed.content);
  if (length < MIN_TEXT) return null;
  return {
    title: parsed.title?.trim() || undefined,
    byline: parsed.byline?.trim() || undefined,
    html: parsed.content,
    textLength: length,
  };
}

/**
 * For items whose source only had a summary (`summaryOnly`), fetch the
 * article at `item.url` and use its main text instead. Anything that goes
 * wrong (an error page, a paywall, a page Readability can't read, text no
 * longer than the summary) keeps the original summary; the item never fails.
 * Run it before "Embed images" so the article's pictures are embedded too.
 */
export const readabilityTransform = defineTransform({
  id: "readability",
  version: 1,
  name: "Full text",
  description: "For items that are only a summary, fetch the full article from its link",
  hosts: [],
  hostsFromItem: true,
  async apply(ctx, item) {
    if (!item.summaryOnly || !item.url || !/^https?:/i.test(item.url)) return item;
    const keep = (reason: string) => {
      ctx.log.info("kept the summary", { item: item.id, reason });
      return item;
    };
    let res;
    try {
      res = await ctx.http.fetch(item.url, {
        headers: { accept: "text/html, application/xhtml+xml" },
        accept: ["text/html", "application/xhtml+xml"],
        maxBytes: MAX_PAGE_BYTES,
        timeoutMs: 20_000,
      });
    } catch (err) {
      ctx.signal.throwIfAborted();
      return keep(err instanceof Error ? err.message : String(err));
    }
    if (res.status !== 200) return keep(`HTTP ${res.status}`);
    const article = extractArticle(decodePage(res.bytes, res.contentType), res.url || item.url);
    if (!article) return keep("no article found on the page");
    if (article.textLength <= textLength(item.html))
      return keep("article is no longer than the summary");
    return {
      ...item,
      html: article.html,
      author: item.author ?? article.byline,
      summaryOnly: false,
    };
  },
});
