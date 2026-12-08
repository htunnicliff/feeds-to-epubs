import type { Db } from "../db/db.ts";
import type { Logger } from "../log.ts";
import { createCtx, itemHosts } from "../plugins/ctx.ts";
import type { Resolver } from "../plugins/netguard.ts";
import type { Registry } from "../plugins/registry.ts";
import type { SecretStore } from "../plugins/secrets.ts";
import { type Item, PermanentError, RetryableError, type SourcePlugin } from "../plugins/types.ts";
import { buildEdition, type EditionSection, EpubTooLargeError, longDate } from "./epub/build.ts";
import { nextLinkUrl, signNextLink } from "./nextlink.ts";
import { renderCover } from "./epub/cover.ts";
import { createEditionFiles } from "./files.ts";
import { stripEmoji } from "./sanitize.ts";
import type { Edition, Repo, Run, SourceInstance, StoredItem } from "./repo.ts";

export interface PipelineDeps {
  db: Db;
  repo: Repo;
  registry: Registry;
  secrets: SecretStore;
  log: Logger;
  dataDir: string;
  /** The app's public URL; next-edition links in books point here. */
  publicUrl?: URL;
  /** Signs next-edition links (see core/nextlink.ts). Without it, books get no link. */
  linkSecret?: string;
  resolver?: Resolver;
  now?: () => Date;
  /** Longest a run may take before it is aborted. Default 10 minutes. */
  runTimeoutMs?: number;
  /** Longest one source pull may take. Default 2 minutes. */
  pullTimeoutMs?: number;
}

/** The run trigger for a build started by a next-edition link. */
export const LINK_TRIGGER = "link";

/** Most items one edition run takes; the rest wait for the next run. */
export const MAX_ITEMS_PER_RUN = 200;

/** Sources one run pulls at once. */
export const PULL_CONCURRENCY = 4;

/** Map with at most `limit` calls in flight; results keep the input order. */
async function mapLimit<T, R>(
  input: readonly T[],
  limit: number,
  fn: (value: T) => Promise<R>,
): Promise<R[]> {
  const out = Array.from<R>({ length: input.length });
  let next = 0;
  const worker = async () => {
    while (next < input.length) {
      const i = next++;
      out[i] = await fn(input[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, input.length) }, worker));
  return out;
}

/** Cover text without emoji (the cover fonts have none). */
const plain = (s: string) => stripEmoji(s, { trim: true }) || s;

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function errorKind(err: unknown): string {
  if (err instanceof PermanentError) return "permanent";
  if (err instanceof RetryableError) return "retryable";
  return "error";
}

/**
 * Pull sources → dedupe → transforms → sanitize + EPUB → deliver.
 * Items are marked as sent only after every volume was delivered, and an
 * edition with nothing new is skipped rather than sent empty.
 */
export class Pipeline {
  readonly #deps: PipelineDeps;
  readonly #active = new Map<string, AbortController>();
  readonly #background = new Set<Promise<void>>();
  /** Polls in flight by source id, so the scheduler and a run never pull one source twice at once. */
  readonly #polling = new Map<string, Promise<{ added: number; error?: string }>>();

  constructor(deps: PipelineDeps) {
    this.#deps = deps;
  }

  #ctxDeps() {
    const { db, secrets, log, resolver } = this.#deps;
    return { db, secrets, log, resolver };
  }

  /**
   * Pull one source and store new items. Records the cursor or the error.
   * A source already being pulled isn't pulled again: callers share that
   * pull's result, so cursors are never written out of order.
   */
  pollSource(
    source: SourceInstance,
    signal?: AbortSignal,
  ): Promise<{ added: number; error?: string }> {
    const inFlight = this.#polling.get(source.id);
    if (inFlight) return inFlight;
    const p = this.#pollSource(source, signal).finally(() => this.#polling.delete(source.id));
    this.#polling.set(source.id, p);
    return p;
  }

  async #pollSource(
    source: SourceInstance,
    signal?: AbortSignal,
  ): Promise<{ added: number; error?: string }> {
    const { registry, repo } = this.#deps;
    const plugin = registry.source(source.pluginId);
    if (!plugin) {
      const error = `The plugin "${source.pluginId}" is no longer installed`;
      repo.systemRecordPoll(source.id, { error });
      return { added: 0, error };
    }
    const timeout = AbortSignal.timeout(this.#deps.pullTimeoutMs ?? 120_000);
    const ctx = createCtx(this.#ctxDeps(), {
      plugin,
      ownerId: source.ownerId,
      instanceId: source.id,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    try {
      const cfg = plugin.config.parse(source.config);
      const result = await plugin.pull(ctx, cfg, source.cursor ?? undefined);
      const added = repo.systemUpsertItems(source.id, result.items);
      repo.systemRecordPoll(source.id, { cursor: result.cursor ?? null, error: null });
      return { added };
    } catch (err) {
      const error = errorMessage(err);
      repo.systemRecordPoll(source.id, { error });
      this.#deps.log.warn("source pull failed", {
        source: source.id,
        plugin: plugin.id,
        kind: errorKind(err),
        error,
      });
      return { added: 0, error };
    }
  }

  /**
   * Start a source's push channel (`watch()`), if its plugin has one. Returns
   * null for plugins without one. Throws when the channel can't be opened.
   */
  async watchSource(
    source: SourceInstance,
    signal: AbortSignal,
    emit: (items: Item[]) => void,
    report: (error: string | null) => void,
  ): Promise<Disposable | null> {
    const plugin = this.#deps.registry.source(source.pluginId);
    if (!plugin?.watch) return null;
    const ctx = createCtx(this.#ctxDeps(), {
      plugin,
      ownerId: source.ownerId,
      instanceId: source.id,
      signal,
    });
    return await plugin.watch(ctx, plugin.config.parse(source.config), emit, report);
  }

  /**
   * Take the edition's lock and record a run. Returns null when the edition
   * already has a run going. Call `execute` with the result.
   */
  start(edition: Edition, trigger: string): Run | null {
    return this.#deps.repo.systemStartRun(edition, trigger);
  }

  /** Start and finish a run. Null when the edition was already running. */
  async runEdition(edition: Edition, trigger: string): Promise<Run | null> {
    const run = this.start(edition, trigger);
    if (!run) return null;
    await this.execute(edition, run);
    return this.#deps.repo.systemGetRun(run.id);
  }

  /**
   * Start a run without waiting for it (the "Build now" button). Returns
   * null when the edition is already running.
   */
  startInBackground(edition: Edition, trigger: string): Run | null {
    const run = this.start(edition, trigger);
    if (!run) return null;
    const p = this.execute(edition, run).finally(() => this.#background.delete(p));
    this.#background.add(p);
    return run;
  }

  /** Resolves once every background run has finished (tests, shutdown). */
  async whenIdle(): Promise<void> {
    while (this.#background.size > 0) await Promise.all(this.#background);
  }

  /** Abort a run in progress (for shutdown). */
  abortAll(reason = "Shutting down"): void {
    for (const c of this.#active.values()) c.abort(new Error(reason));
  }

  async execute(edition: Edition, run: Run): Promise<void> {
    const { repo } = this.#deps;
    const controller = new AbortController();
    this.#active.set(run.id, controller);
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(this.#deps.runTimeoutMs ?? 600_000),
    ]);
    const log = (line: string) => repo.systemAppendRunLog(run.id, line);
    try {
      const result = await this.#execute(edition, run, signal, log);
      repo.systemFinishRun(run.id, result);
      // The next-edition link was opened but there was nothing to send:
      // remember it, and the scheduler sends a book once something arrives.
      if (result.status === "skipped" && run.trigger === LINK_TRIGGER)
        repo.systemSetLinkWanted(edition.id, Date.now());
    } catch (err) {
      const error = errorMessage(err);
      log(`Failed: ${error}`);
      repo.systemFinishRun(run.id, { status: "failed", error });
      this.#deps.log.warn("edition run failed", {
        edition: edition.id,
        run: run.id,
        kind: errorKind(err),
        error,
      });
    } finally {
      this.#active.delete(run.id);
    }
  }

  async #execute(
    edition: Edition,
    run: Run,
    signal: AbortSignal,
    log: (line: string) => void,
  ): Promise<{ status: "success" | "skipped"; itemCount: number }> {
    const { repo, registry } = this.#deps;
    const delivery = registry.delivery(edition.deliveryPluginId);
    if (!delivery)
      throw new PermanentError(`The plugin "${edition.deliveryPluginId}" is no longer installed`);
    const deliveryConfig = delivery.config.parse(edition.deliveryConfig);

    // 1. Pull every enabled source of the edition, a few at a time. A
    //    failing source is logged; items already stored from it still go out.
    const sources = repo
      .editionSourceIds(edition.ownerId, edition.id)
      .map((id) => repo.getSource(edition.ownerId, id))
      .filter((s): s is SourceInstance => s !== null);
    const enabled = sources.filter((s) => s.enabled);
    const results = await mapLimit(enabled, PULL_CONCURRENCY, (source) => {
      signal.throwIfAborted();
      return this.pollSource(source, signal);
    });
    signal.throwIfAborted();
    // Logged in the edition's source order, whatever order the pulls finished in.
    enabled.forEach((source, i) => {
      const { added, error } = results[i];
      log(
        error
          ? `Source "${source.name}" failed: ${error}`
          : `Source "${source.name}": ${added} new item${added === 1 ? "" : "s"}`,
      );
    });

    // 2. Dedupe: items this edition hasn't delivered yet.
    const pending = repo.systemUnsentItems(edition.id, MAX_ITEMS_PER_RUN);
    if (pending.length === 0) {
      log("Nothing new; skipped");
      return { status: "skipped", itemCount: 0 };
    }
    log(`${pending.length} item${pending.length === 1 ? "" : "s"} to deliver`);

    // 3. Transforms, in order. A failing transform keeps the item as it was.
    const transformed: StoredItem[] = [];
    for (const stored of pending) {
      signal.throwIfAborted();
      transformed.push({
        ...stored,
        item: await this.#transform(edition, stored.item, signal, log),
      });
    }

    // 4. Sanitize and build, grouped by source, sources in name order.
    const byName = new Intl.Collator("en", { sensitivity: "base", numeric: true });
    const sections: EditionSection[] = sources
      .toSorted((a, b) => byName.compare(a.name, b.name))
      .map((s) => ({
        title: s.name,
        items: transformed.filter((t) => t.sourceInstanceId === s.id).map((t) => t.item),
      }))
      .filter((s) => s.items.length > 0);
    const schedule = edition.trigger.schedule;
    const date = this.#deps.now?.() ?? new Date();
    const timeZone = schedule.kind === "none" ? undefined : schedule.timeZone;
    // The title names the day; a second book that day also gets the time.
    const previous = repo.systemLastSuccess(edition.id);
    const withTime =
      previous !== null &&
      longDate(new Date(previous.startedAt), timeZone) === longDate(date, timeZone);
    // Every book of an edition is one series; this book is its next issue.
    const issue = repo.systemSuccessCount(edition.id) + 1;
    let cover: { data: Uint8Array; mime: "image/png" } | undefined;
    try {
      cover = {
        mime: "image/png",
        data: await renderCover({
          name: plain(edition.name),
          date,
          timeZone,
          issue,
          withTime,
          sections: sections.map((s) => ({
            title: plain(s.title),
            headlines: s.items.map((i) => plain(i.title)),
          })),
        }),
      };
    } catch (err) {
      // A book without a cover is still worth sending.
      log(`Cover failed, sending without one: ${errorMessage(err)}`);
    }
    let epubs;
    try {
      epubs = buildEdition({
        issue,
        cover,
        name: edition.name,
        date,
        timeZone,
        withTime,
        sections,
        nextUrl: this.#nextUrl(edition),
        maxBytes: delivery.maxBytes,
        stripEmoji: delivery.emoji === false,
      });
    } catch (err) {
      if (err instanceof EpubTooLargeError) throw new PermanentError(err.message, { cause: err });
      throw err;
    }
    log(`Built ${epubs.length === 1 ? "1 EPUB" : `${epubs.length} volumes`}`);

    // 5. Deliver every volume. Any failure fails the run and nothing is
    //    marked as sent, so the next run tries again.
    const files = createEditionFiles(
      { dataDir: this.#deps.dataDir, repo },
      { ownerId: edition.ownerId, editionId: edition.id, runId: run.id },
    );
    const ctx = createCtx(this.#ctxDeps(), {
      plugin: delivery,
      ownerId: edition.ownerId,
      instanceId: edition.id,
      signal,
      files,
    });
    for (const epub of epubs) {
      signal.throwIfAborted();
      const result = await delivery.send(ctx, deliveryConfig, epub);
      log(result?.message ?? `Delivered ${epub.filename}`);
    }

    // 6. Mark as sent, then let sources tidy up (e.g. move emails). Only now.
    repo.systemMarkSent(
      edition.id,
      pending.map((p) => p.pk),
      run.id,
    );
    await this.#acknowledge(sources, pending, signal, log);
    return { status: "success", itemCount: pending.length };
  }

  /** The link that ends each book, when the edition has one. */
  #nextUrl(edition: Edition): string | undefined {
    const { publicUrl, linkSecret } = this.#deps;
    if (!edition.trigger.nextLink || !publicUrl || !linkSecret) return undefined;
    return nextLinkUrl(publicUrl, signNextLink(linkSecret, edition.id, edition.linkEpoch));
  }

  async #transform(
    edition: Edition,
    item: Item,
    signal: AbortSignal,
    log: (line: string) => void,
  ): Promise<Item> {
    let current = item;
    for (const id of edition.transforms) {
      const plugin = this.#deps.registry.transform(id);
      if (!plugin) {
        log(`Transform "${id}" is no longer installed; skipped`);
        continue;
      }
      const ctx = createCtx(this.#ctxDeps(), {
        plugin,
        ownerId: edition.ownerId,
        instanceId: edition.id,
        signal,
        extraHosts: plugin.hostsFromItem ? itemHosts(current) : undefined,
      });
      try {
        current = await plugin.apply(ctx, current);
      } catch (err) {
        signal.throwIfAborted();
        log(`Transform "${plugin.name}" failed on "${current.title}": ${errorMessage(err)}`);
      }
    }
    return current;
  }

  async #acknowledge(
    sources: SourceInstance[],
    sent: StoredItem[],
    signal: AbortSignal,
    log: (line: string) => void,
  ): Promise<void> {
    for (const source of sources) {
      const plugin: SourcePlugin | undefined = this.#deps.registry.source(source.pluginId);
      const ids = sent.filter((s) => s.sourceInstanceId === source.id).map((s) => s.item.id);
      if (!plugin?.acknowledge || ids.length === 0) continue;
      const ctx = createCtx(this.#ctxDeps(), {
        plugin,
        ownerId: source.ownerId,
        instanceId: source.id,
        signal,
      });
      try {
        await plugin.acknowledge(ctx, plugin.config.parse(source.config), ids);
      } catch (err) {
        log(`Source "${source.name}" couldn't tidy up delivered items: ${errorMessage(err)}`);
      }
    }
  }
}
