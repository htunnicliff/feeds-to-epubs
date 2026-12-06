import type { Logger } from "../log.ts";
import type { Registry } from "../plugins/registry.ts";
import type { Item } from "../plugins/types.ts";
import type { Pipeline } from "./pipeline.ts";
import type { Repo, SourceInstance } from "./repo.ts";

export type WatchState = "connecting" | "live" | "reconnecting" | "retrying";

export interface WatchStatus {
  state: WatchState;
  /** Last error while not live. */
  error: string | null;
  /** Epoch ms the state began. */
  since: number;
}

export interface WatchersDeps {
  repo: Repo;
  registry: Registry;
  pipeline: Pipeline;
  log: Logger;
  /** Called after a watch added items (the scheduler checks thresholds). Settable later. */
  onItems?: () => void;
  now?: () => number;
  /** Wait after an "ask to pull" before pulling, to batch bursts. Default 5 s. */
  debounceMs?: number;
  /** First retry delay after a failed start; doubles up to maxRetryMs. Default 30 s. */
  retryMs?: number;
  /** Default 30 minutes. */
  maxRetryMs?: number;
}

interface Running {
  /** Changes when the source's config does, so an edit restarts the watch. */
  key: string;
  controller: AbortController;
  disposable: Disposable | null;
  status: WatchStatus;
  attempt: number;
  retry: NodeJS.Timeout | null;
  debounce: NodeJS.Timeout | null;
}

/**
 * Keeps `watch()` push channels open for every enabled source that feeds an
 * enabled edition and whose plugin has one (#42). `sync()` is cheap and is
 * called on every scheduler tick, so enabling, disabling or editing a source
 * takes effect within one tick. A start that fails is retried with
 * exponential backoff; the plugin's own client handles reconnecting an open
 * channel and reports its state, shown on the source page.
 */
export class Watchers {
  readonly #deps: WatchersDeps;
  readonly #running = new Map<string, Running>();
  #stopped = false;

  constructor(deps: WatchersDeps) {
    this.#deps = deps;
  }

  #now(): number {
    return this.#deps.now?.() ?? Date.now();
  }

  /** Called after a watch adds items; main.ts points it at the scheduler. */
  set onItems(fn: () => void) {
    this.#deps.onItems = fn;
  }

  status(sourceId: string): WatchStatus | undefined {
    return this.#running.get(sourceId)?.status;
  }

  /** Start watches that should run and stop ones that shouldn't. */
  sync(): void {
    if (this.#stopped) return;
    const { repo, registry } = this.#deps;
    const wanted = new Map<string, SourceInstance>();
    for (const s of repo.systemActiveSources())
      if (registry.source(s.pluginId)?.watch) wanted.set(s.id, s);
    for (const [id, r] of this.#running) {
      const s = wanted.get(id);
      if (!s || keyOf(s) !== r.key) this.#stop(id);
    }
    for (const [id, s] of wanted) if (!this.#running.has(id)) this.#start(s);
  }

  /** Stop every watch (shutdown). */
  stopAll(): void {
    this.#stopped = true;
    for (const id of this.#running.keys()) this.#stop(id);
  }

  #setState(r: Running, state: WatchState, error: string | null): void {
    if (r.status.state === state && r.status.error === error) return;
    r.status = { state, error, since: this.#now() };
  }

  #start(source: SourceInstance): void {
    const r: Running = {
      key: keyOf(source),
      controller: new AbortController(),
      disposable: null,
      status: { state: "connecting", error: null, since: this.#now() },
      attempt: 0,
      retry: null,
      debounce: null,
    };
    this.#running.set(source.id, r);
    this.#open(source, r);
  }

  #open(source: SourceInstance, r: Running): void {
    const signal = r.controller.signal;
    const emit = (items: Item[]) => {
      if (signal.aborted) return;
      if (items.length > 0) {
        const added = this.#deps.repo.systemUpsertItems(source.id, items);
        if (added > 0) this.#deps.onItems?.();
        return;
      }
      // "Something changed": pull soon, once per burst.
      if (r.debounce) return;
      r.debounce = setTimeout(() => {
        r.debounce = null;
        if (signal.aborted) return;
        void this.#pull(source, signal);
      }, this.#deps.debounceMs ?? 5000);
      r.debounce.unref();
    };
    const report = (error: string | null) => {
      if (signal.aborted) return;
      this.#setState(r, error === null ? "live" : "reconnecting", error);
    };
    void this.#connect(source, r, emit, report);
  }

  async #pull(source: SourceInstance, signal: AbortSignal): Promise<void> {
    const { added } = await this.#deps.pipeline.pollSource(source, signal);
    if (added > 0) this.#deps.onItems?.();
  }

  async #connect(
    source: SourceInstance,
    r: Running,
    emit: (items: Item[]) => void,
    report: (error: string | null) => void,
  ): Promise<void> {
    const { pipeline, log } = this.#deps;
    const signal = r.controller.signal;
    try {
      const disposable = await pipeline.watchSource(source, signal, emit, report);
      if (signal.aborted) {
        disposable?.[Symbol.dispose]();
        return;
      }
      r.disposable = disposable;
      r.attempt = 0;
      this.#setState(r, "live", null);
      log.info("source watch started", { source: source.id });
    } catch (err) {
      if (signal.aborted) return;
      const error = err instanceof Error ? err.message : String(err);
      const delay = Math.min(
        (this.#deps.retryMs ?? 30_000) * 2 ** r.attempt++,
        this.#deps.maxRetryMs ?? 30 * 60_000,
      );
      this.#setState(r, "retrying", error);
      log.warn("source watch failed to start", { source: source.id, error, retryInMs: delay });
      r.retry = setTimeout(() => {
        r.retry = null;
        if (!signal.aborted) this.#open(source, r);
      }, delay);
      r.retry.unref();
    }
  }

  #stop(id: string): void {
    const r = this.#running.get(id);
    if (!r) return;
    this.#running.delete(id);
    if (r.retry) clearTimeout(r.retry);
    if (r.debounce) clearTimeout(r.debounce);
    r.controller.abort(new Error("Watch stopped"));
    try {
      r.disposable?.[Symbol.dispose]();
    } catch (err) {
      this.#deps.log.warn("source watch failed to stop", { source: id, err });
    }
  }
}

function keyOf(s: SourceInstance): string {
  return `${s.pluginId}@${s.pluginVersion}:${s.updatedAt}:${JSON.stringify(s.config)}`;
}
