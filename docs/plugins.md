# Writing a plugin

Plugins are how feeds-to-epubs gets content in, changes it, and sends EPUBs out. There are three kinds:

| Kind          | Does                                  | Implements                                         |
| ------------- | ------------------------------------- | -------------------------------------------------- |
| **Source**    | Fetches items (newsletters, posts)    | `pull()`, optionally `watch()` and `acknowledge()` |
| **Transform** | Rewrites one item (full text, images) | `apply()`                                          |
| **Delivery**  | Sends a built EPUB somewhere          | `send()`                                           |

Plugins are compiled into the app. There is no runtime install, marketplace or dynamic import: the list in `packages/server/src/plugins/registry.ts` is the whole set.

## Adding one

1. Write one file under `packages/server/src/plugins/sources/`, `transforms/` or `delivery/`.
2. Add one line to the `plugins` array in `registry.ts`.
3. Add a contract test under `packages/server/test/plugins/` with the test kit (see below).

```ts
// packages/server/src/plugins/sources/example-feed.ts
import * as z from "zod";
import { defineSource, RetryableError } from "../types.ts";

export const exampleFeed = defineSource({
  id: "example-feed", // lowercase kebab-case, unique, never changes
  version: 1, // bump when stored config or cursors change shape
  name: "Example feed",
  hosts: ["example.com", "*.cdn.example.com"], // all ctx.http may reach
  config: z.object({ url: z.url().describe("Feed URL") }),
  secrets: ["apiToken"], // write-only; read with ctx.secrets.get("apiToken")
  async pull(ctx, cfg, cursor) {
    const res = await ctx.http.fetch(cfg.url, { accept: ["application/json"] });
    if (res.status >= 500) throw new RetryableError(`upstream ${res.status}`);
    // ...map to items
    return { items: [], cursor };
  },
});
```

At boot the registry checks every plugin: id format and uniqueness, a positive integer version, a name, valid host patterns, the method for its kind, and a zod config schema for sources and deliveries. A bad plugin stops the server from starting.

## What a plugin gets: `ctx`

A plugin never touches the database, the filesystem or the network directly. It gets a `ctx`:

- `ctx.http.fetch(url, opts)`: fetch that only reaches the plugin's `hosts`, refuses private and local addresses (the Pi is on a home LAN), re-checks every redirect, and enforces timeouts and size limits.
- `ctx.secrets.get(name)`: the user's secrets for this plugin instance, decrypted on demand.
- `ctx.kv`: small key-value storage scoped to this plugin instance.
- `ctx.log`: structured logger tagged with the plugin and instance.
- `ctx.signal`: abort signal; pass it on and stop work when it fires.
- `ctx.files` (deliveries only): stores built EPUBs for download.

## Items

```ts
interface Item {
  id: string; // stable across pulls: used to dedupe
  title: string;
  author?: string;
  publishedAt: number; // epoch ms
  url?: string;
  html: string; // sanitized later; don't trust it
  assets: { ref: string; mime: string; data?: Uint8Array }[];
  summaryOnly?: boolean; // ask the readability transform for full text
}
```

## Errors

Throw `RetryableError` for failures worth retrying (network, 5xx, rate limits) and `PermanentError` for ones that won't fix themselves (bad credentials, a deleted mailbox). Anything else counts as retryable.

## Config forms

The source and edition pages build their forms from the plugin's zod schema. Supported field types are strings, numbers, booleans, enums and arrays of strings. Use `.describe()` for the field label's help text, and `.default()` for defaults. The same schema validates submissions on the server.

## Contract tests

Every plugin in the registry needs `packages/server/test/plugins/<id>.test.ts`; a test fails CI otherwise. The kit in `packages/server/test/kit/plugin-kit.ts` makes that a few lines:

```ts
import { describeSourceContract } from "../kit/plugin-kit.ts";
import { exampleFeed } from "../../src/plugins/sources/example-feed.ts";

describeSourceContract(exampleFeed, {
  config: { url: "https://example.com/feed.json" },
  secrets: { apiToken: "test" },
  fixtures: {
    "https://example.com/feed.json": { body: feedJson, contentType: "application/json" },
  },
  emptyFixtures: {
    "https://example.com/feed.json": { body: "[]", contentType: "application/json" },
  },
});
```

The kit runs the plugin against a fake `ctx`: requests are answered from fixtures (a request without one fails the test, so nothing reaches the network), and `kv` and `secrets` live in memory. It checks that:

- only hosts on the plugin's allowlist are contacted;
- items have the right shape, unique ids within a pull, and the same ids on every pull;
- pulling again with the returned cursor doesn't repeat items (pass `cursorSkipsSeen: false` if your cursor works differently);
- an empty result is an empty list, not an error;
- an aborted `ctx.signal` makes the call reject.

`describeTransformContract` and `describeDeliveryContract` do the same for the other kinds (a transform must keep the item's id). For plugin-specific behavior, use `fakeCtx()` directly: it returns the `ctx` plus the recorded `requests`.

## Plugins with their own HTTP client

Some protocols come with a client library that fetches by itself. The JMAP plugins use [`json-meta-client`](https://json-meta-client.dev), which has no option for a custom `fetch`, so their requests can't go through `ctx.http`. `src/lib/jmap.ts` keeps the same rules another way:

- A `beforeFetch` and `beforeEventSourceConnect` hook calls `assertUrlAllowed` on every URL, including the API, download, upload and event-source URLs the session hands out. The URL must be https, on the plugin's host list, and resolve only to public addresses.
- The client is disposed when `ctx.signal` aborts.
- `mapJmapError` turns library errors into `RetryableError` or `PermanentError`. A refused host is permanent.

Such a plugin takes an optional `resolver` through a factory (for example `createJmapMailboxSource({ resolver })`) so tests never touch DNS. Its tests install `test/support/jmap-server.ts`, an in-memory JMAP server, with `vi.stubGlobal("fetch", server.fetch)`, and pass empty `fixtures` to the contract kit.

## Built-in plugins

| id             | kind      | what it does                                                                                                                                                                                                                                                                                                                                                                                            |
| -------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `jmap-mailbox` | source    | Turns emails in a mailbox (a Newsletters folder, say) into articles, with inline `cid:` images. Needs a read-only JMAP API token (on Fastmail: Settings → Privacy & Security → API tokens, with Email read access). New mail triggers a pull through JMAP push. Can move delivered emails to another mailbox, which needs write access.                                                                 |
| `readability`  | transform | For items a source marks `summaryOnly`, fetches the article at `item.url` and keeps its main text (Mozilla Readability on linkedom). An error page, an unreadable page or text no longer than the summary keeps the summary. Runs before `images`, so the article's pictures are embedded. No built-in source marks items `summaryOnly` yet; a feed source would.                                       |
| `images`       | transform | Downloads the remote pictures an item shows (JPEG, PNG and GIF; at most 40 per item, 5 MB each, 20 MB in all) so they're in the EPUB instead of `[alt text]`. Tracking pixels and hidden images are never fetched. On by default.                                                                                                                                                                       |
| `eink`         | transform | Converts each embedded image to a grayscale JPEG of at most 1200 px (quality 75, metadata stripped, first frame of animations, WebP included) with ImageMagick. Keeps an image as it was if conversion fails or makes a JPEG/PNG/GIF bigger. Needs `IMAGE_PROCESSING=true`, which also lets the server start child processes (see `docker/start.sh`); otherwise it does nothing.                        |
| `download`     | delivery  | Keeps each EPUB under `DATA_DIR/editions/<owner>/<edition>/<run>/` and lists it on the edition's page for the owner to download. Keeps the newest N runs (default 10).                                                                                                                                                                                                                                  |
| `kindle-jmap`  | delivery  | Emails the EPUB to a Send-to-Kindle address from your own JMAP account: uploads the file, then creates the draft and submits it in one request, and moves it to Sent. Refuses EPUBs over 35 MB (Amazon's 50 MB email cap, after attachment encoding); the builder splits larger editions into volumes. Needs a token with email submission access. See the README for approving the sender with Amazon. |
