import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as z from "zod";
import { escapeHtml } from "../../../web/html.ts";
import { type Ctx, defineSource, type Item, PermanentError, RetryableError } from "../../types.ts";

/**
 * Instagram source (#47). Instagram has no API for reading the accounts you
 * follow, so this reads them as you: instaloader (a maintained Python tool)
 * runs with your browser's `sessionid` cookie. It never logs in with a
 * password, so 2FA and "was this you?" challenges happen in your browser.
 *
 * This is against Instagram's terms. To keep the account-lock risk low it
 * reads only the listed accounts, at most once per MIN_GAP_HOURS (plus random
 * jitter, whatever the poll interval or Build now asks), and backs off for a
 * day at the first rate limit or challenge instead of retrying.
 */

export const SESSION_SECRET = "sessionid";
/** Shortest gap between two reads of Instagram. */
export const MIN_GAP_HOURS = 3;
/** Extra random wait added to each gap, so reads don't happen like clockwork. */
export const JITTER_MINUTES = 60;
/** Wait after a rate limit, challenge or checkpoint. */
export const BLOCKED_BACKOFF_HOURS = 24;
const TIMEOUT_MS = 5 * 60_000;

export const InstagramConfig = z.object({
  accounts: z
    .array(
      z
        .string()
        .trim()
        .transform((s) => s.replace(/^@/, "").toLowerCase())
        .pipe(z.string().regex(/^[a-z0-9._]{1,30}$/, "Not an Instagram username")),
    )
    .min(1)
    .max(30)
    .describe("Instagram accounts to read (usernames)"),
  maxPostsPerAccount: z
    .number()
    .int()
    .min(1)
    .max(30)
    .default(12)
    .describe("Most new posts to take from one account per read"),
});
export type InstagramConfig = z.infer<typeof InstagramConfig>;

export interface FetchRequest {
  sessionid: string;
  accounts: string[];
  since: Record<string, number>;
  first_pull_posts: number;
  max_posts: number;
}

export interface FetchedPost {
  shortcode: string;
  account: string;
  owner: string;
  timestamp: number;
  caption: string;
  media: { url: string; video: boolean }[];
  pinned: boolean;
}

export interface FetchResponse {
  posts: FetchedPost[];
  errors: Record<string, string>;
  fatal: null | { kind: "session" | "blocked" | "error"; message: string };
}

export type Fetcher = (request: FetchRequest, signal: AbortSignal) => Promise<FetchResponse>;

const here = path.dirname(fileURLToPath(import.meta.url));

/** Runs fetch.py with the instaloader Python (INSTALOADER_PYTHON, default python3). */
export const instaloaderFetcher: Fetcher = (request, signal) =>
  new Promise((resolve, reject) => {
    const child = execFile(
      process.env.INSTALOADER_PYTHON ?? "python3",
      ["-I", path.join(here, "fetch.py")],
      {
        timeout: TIMEOUT_MS,
        killSignal: "SIGKILL",
        maxBuffer: 16 * 1024 * 1024,
        signal,
        // No HOME: instaloader keeps nothing on disk.
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          HOME: "/tmp",
          PYTHONDONTWRITEBYTECODE: "1",
        },
      },
      (err, stdout, stderr) => {
        if (err) {
          signal.throwIfAborted();
          reject(
            new Error(`instaloader failed: ${stderr.trim().split("\n").at(-1) || err.message}`),
          );
          return;
        }
        try {
          resolve(JSON.parse(stdout) as FetchResponse);
        } catch {
          reject(new Error("instaloader returned something that isn't JSON"));
        }
      },
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(JSON.stringify(request));
  });

type Cursor = Record<string, number>;

function parseCursor(raw?: string): Cursor {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === "object" ? (v as Cursor) : {};
  } catch {
    return {};
  }
}

/** The caption's first line, cut to a title-sized length. */
export function postTitle(post: FetchedPost): string {
  const first =
    post.caption
      .split("\n")
      .find((l) => l.trim())
      ?.trim() ?? "";
  const short = first.length > 80 ? `${first.slice(0, 79).trimEnd()}…` : first;
  return short ? `@${post.owner}: ${short}` : `@${post.owner}`;
}

/** A post as an article: its pictures (video posts show their cover), then the caption. */
export function postToItem(post: FetchedPost): Item {
  const url = `https://www.instagram.com/p/${post.shortcode}/`;
  const images = post.media.map(
    (m, i) =>
      `<figure><img src="${escapeHtml(m.url)}" alt="${escapeHtml(`Photo ${i + 1} of ${post.media.length}`)}">${
        m.video ? `<figcaption>Video: <a href="${url}">watch on Instagram</a></figcaption>` : ""
      }</figure>`,
  );
  const caption = post.caption
    .split(/\n{2,}/)
    .filter((p) => p.trim())
    .map((p) => `<p>${escapeHtml(p.trim()).replaceAll("\n", "<br>")}</p>`);
  return {
    id: `instagram:${post.shortcode}`,
    title: postTitle(post),
    author: `@${post.owner}`,
    publishedAt: post.timestamp,
    url,
    html: [...images, ...caption, `<p><a href="${url}">View on Instagram</a></p>`].join("\n"),
    // Fetched by the "Embed images" transform; Instagram's image links expire after a few days.
    assets: post.media.map((m) => ({ ref: m.url, mime: "image/jpeg" })),
  };
}

const holdUntil = async (ctx: Ctx, ms: number) => ctx.kv.set("next-read-at", String(ms));

export function createInstagramSource(
  opts: { fetcher?: Fetcher; now?: () => number; random?: () => number } = {},
) {
  const fetcher = opts.fetcher ?? instaloaderFetcher;
  const now = opts.now ?? Date.now;
  const random = opts.random ?? Math.random;

  return defineSource<InstagramConfig>({
    id: "instagram",
    version: 1,
    name: "Instagram accounts",
    description:
      "Posts from Instagram accounts, read as you with your browser's session. Against Instagram's terms; see the README for the risk.",
    // Instaloader makes its own requests; nothing goes through ctx.http.
    hosts: [],
    config: InstagramConfig,
    secrets: [SESSION_SECRET],
    async pull(ctx, cfg, rawCursor) {
      ctx.signal.throwIfAborted();
      const t = now();
      const nextReadAt = Number((await ctx.kv.get("next-read-at")) ?? 0);
      if (t < nextReadAt) {
        ctx.log.info("instagram: waiting before the next read", {
          at: new Date(nextReadAt).toISOString(),
        });
        return { items: [] };
      }
      const sessionid = await ctx.secrets.get(SESSION_SECRET);
      if (!sessionid) throw new PermanentError("No Instagram sessionid saved for this source");

      const cursor = parseCursor(rawCursor);
      const response = await fetcher(
        {
          sessionid,
          accounts: cfg.accounts,
          since: cursor,
          first_pull_posts: 3,
          max_posts: cfg.maxPostsPerAccount,
        },
        ctx.signal,
      );
      const gap = MIN_GAP_HOURS * 3_600_000 + Math.floor(random() * JITTER_MINUTES * 60_000);

      if (response.fatal?.kind === "session") {
        await holdUntil(ctx, t + gap);
        throw new PermanentError(
          "Instagram session expired. Sign in on instagram.com in your browser and paste a new sessionid on this source.",
        );
      }
      if (response.fatal?.kind === "blocked") {
        await holdUntil(ctx, t + BLOCKED_BACKOFF_HOURS * 3_600_000);
        throw new RetryableError(
          `Instagram is limiting requests (${response.fatal.message}). Pausing reads for ${BLOCKED_BACKOFF_HOURS} hours. If Instagram shows a "was this you?" prompt in your browser, confirm it.`,
        );
      }
      await holdUntil(ctx, t + gap);
      if (response.fatal)
        throw new RetryableError(`Instagram read failed: ${response.fatal.message}`);

      const next: Cursor = { ...cursor };
      for (const post of response.posts)
        next[post.account] = Math.max(next[post.account] ?? 0, post.timestamp);
      const failed = Object.entries(response.errors);
      if (failed.length)
        ctx.log.warn("instagram: some accounts could not be read", {
          errors: Object.fromEntries(failed),
        });
      if (failed.length === cfg.accounts.length && response.posts.length === 0)
        throw new RetryableError(
          `Could not read any account: ${failed.map(([a, e]) => `@${a}: ${e}`).join("; ")}`,
        );
      const seen = new Set<string>();
      const items = response.posts
        .filter((p) => !seen.has(p.shortcode) && seen.add(p.shortcode))
        .sort((a, b) => a.timestamp - b.timestamp)
        .map(postToItem);
      return { items, cursor: JSON.stringify(next) };
    },
  });
}

export const instagramSource = createInstagramSource();
