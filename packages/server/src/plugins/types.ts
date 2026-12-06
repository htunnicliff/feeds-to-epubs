import type * as z from "zod";
import type { Logger } from "../log.ts";

/** An image or other file referenced by an item's HTML. */
export interface ItemAsset {
  /** How the item's HTML refers to the asset (an http(s) URL or `cid:...`). */
  ref: string;
  mime: string;
  /** Bytes, when the source already has them. Otherwise a transform may fetch `ref`. */
  data?: Uint8Array;
}

export interface Item {
  /** Stable across pulls; used for dedupe. */
  id: string;
  title: string;
  author?: string;
  /** Epoch milliseconds. */
  publishedAt: number;
  url?: string;
  html: string;
  assets: ItemAsset[];
  /** True when `html` is only a summary; the readability transform fetches the full text. */
  summaryOnly?: boolean;
}

/** A built EPUB, handed to delivery plugins. */
export interface Epub {
  filename: string;
  title: string;
  bytes: Uint8Array;
  /** 1-based volume number when an edition is split. */
  volume?: number;
  volumes?: number;
}

export interface HttpRequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  /** Default 10s. */
  timeoutMs?: number;
  /** Default 10 MiB. */
  maxBytes?: number;
  /** Allowed response content types (prefix match), e.g. ["text/html", "image/"]. */
  accept?: string[];
}

export interface HttpResponse {
  status: number;
  url: string;
  headers: Headers;
  contentType: string;
  bytes: Uint8Array;
  text(): string;
  json(): unknown;
}

/** SSRF-guarded, allowlisted fetch. */
export interface PluginHttp {
  fetch(url: string | URL, opts?: HttpRequestOptions): Promise<HttpResponse>;
}

export interface PluginSecrets {
  get(name: string): Promise<string | undefined>;
}

export interface PluginKv {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

/** Storage for built EPUBs, scoped to the edition's owner. Given to delivery plugins only. */
export interface EditionFiles {
  /** Save bytes; returns a path relative to the data directory. */
  save(filename: string, bytes: Uint8Array): Promise<string>;
  /** Keep only the newest `keep` stored EPUBs for this edition. */
  prune(keep: number): Promise<void>;
}

/** Capabilities a plugin receives. No raw database or filesystem access. */
export interface Ctx {
  http: PluginHttp;
  secrets: PluginSecrets;
  kv: PluginKv;
  log: Logger;
  signal: AbortSignal;
  files?: EditionFiles;
}

interface PluginBase {
  /** Lowercase kebab-case, unique across all plugins. */
  id: string;
  /** Positive integer; bump when stored config or cursors change shape. */
  version: number;
  name: string;
  description?: string;
  /** Hostnames `ctx.http` may contact. `*.example.com` matches subdomains. */
  hosts: string[];
}

export interface PullResult {
  items: Item[];
  cursor?: string;
}

export interface SourcePlugin<C = unknown> extends PluginBase {
  kind: "source";
  config: z.ZodType<C>;
  /** Names of write-only secrets the plugin reads through `ctx.secrets`. */
  secrets?: string[];
  pull(ctx: Ctx, cfg: C, cursor?: string): Promise<PullResult>;
  /**
   * Optional push channel, kept open while the source feeds an enabled
   * edition. Call `emit` with new items, or with no items to ask the host to
   * `pull()` now. Call `report` with an error message while the channel is
   * down (it should reconnect by itself) and with null once it works again;
   * the source page shows it. Throw to fail the start: the host retries with
   * backoff. Dispose (or `ctx.signal`) stops it.
   */
  watch?(
    ctx: Ctx,
    cfg: C,
    emit: (items: Item[]) => void,
    report?: (error: string | null) => void,
  ): Disposable | Promise<Disposable>;
  /** Optional: called after items were delivered (e.g. move emails out of the inbox). */
  acknowledge?(ctx: Ctx, cfg: C, itemIds: string[]): Promise<void>;
}

export interface TransformPlugin extends PluginBase {
  kind: "transform";
  /**
   * Also allow `ctx.http` to reach the item's own URL host and its image
   * hosts (still public addresses only). For transforms that follow links.
   */
  hostsFromItem?: boolean;
  apply(ctx: Ctx, item: Item): Promise<Item>;
}

export interface DeliveryPlugin<C = unknown> extends PluginBase {
  kind: "delivery";
  config: z.ZodType<C>;
  secrets?: string[];
  /** Largest EPUB this destination accepts, in bytes. The builder splits volumes below it. */
  maxBytes?: number;
  /**
   * False when the reader has no color emoji font (Kindle shows boxes); the
   * builder then removes emoji from titles and text. Default true.
   */
  emoji?: boolean;
  send(ctx: Ctx, cfg: C, epub: Epub): Promise<DeliveryResult | void>;
}

export interface DeliveryResult {
  /** Path under the data directory, for downloadable deliveries. */
  storedPath?: string;
  message?: string;
}

/**
 * Any plugin, for lists. Plugin methods use method syntax, so a
 * `SourcePlugin<MyConfig>` is assignable to `SourcePlugin<unknown>`.
 */
export type AnyPlugin = SourcePlugin | TransformPlugin | DeliveryPlugin;

/** Error a plugin throws for a failure that will not fix itself on retry. */
export class PermanentError extends Error {
  override name = "PermanentError";
}

/** Error a plugin throws for a failure worth retrying (network, 5xx, rate limit). */
export class RetryableError extends Error {
  override name = "RetryableError";
}

export function defineSource<C>(plugin: Omit<SourcePlugin<C>, "kind">): SourcePlugin<C> {
  return { kind: "source", ...plugin };
}

export function defineTransform(plugin: Omit<TransformPlugin, "kind">): TransformPlugin {
  return { kind: "transform", ...plugin };
}

export function defineDelivery<C>(plugin: Omit<DeliveryPlugin<C>, "kind">): DeliveryPlugin<C> {
  return { kind: "delivery", ...plugin };
}
