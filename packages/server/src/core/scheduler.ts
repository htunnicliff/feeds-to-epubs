import type { Logger } from "../log.ts";
import type { Backups } from "./backups.ts";
import { LINK_TRIGGER, type Pipeline } from "./pipeline.ts";
import type { Edition, Repo } from "./repo.ts";
import { nextOccurrence } from "./schedule.ts";
import type { Watchers } from "./watchers.ts";

export interface SchedulerDeps {
  repo: Repo;
  pipeline: Pipeline;
  log: Logger;
  now?: () => number;
  /** Time between ticks. Default 30 seconds. */
  intervalMs?: number;
  /** After a failed threshold build, wait this long before trying again. Default 30 minutes. */
  thresholdRetryMs?: number;
  /** Sources pulled at once. Default 4. */
  pollConcurrency?: number;
  /** Push channels to keep in step with sources on every tick (#42). */
  watchers?: Watchers;
  /** Nightly database backups (#45). */
  backups?: Backups;
  /**
   * How long items keep their full content (HTML and images). Older items
   * are compacted once a day; see Repo.systemCompactItems. Default 30 days.
   */
  itemRetentionMs?: number;
}

/** Items keep their content this long by default. */
export const ITEM_RETENTION_MS = 30 * 24 * 60 * 60_000;
const COMPACT_EVERY_MS = 24 * 60 * 60_000;

export interface TickResult {
  /** Edition ids whose schedule started a run. */
  scheduled: string[];
  /** Edition ids whose item threshold started a run. */
  threshold: string[];
  /** Edition ids built because their next-edition link was opened and items have since arrived. */
  linked: string[];
  /** Source ids pulled because their interval passed. */
  polled: string[];
  /** File name of the backup taken this tick, if one was due. */
  backup?: string;
}

/**
 * Drives everything that happens without a click: scheduled editions,
 * item-threshold editions, requested ones (see systemEditionsLinkWanted), source polling and the nightly backup. State lives in the database
 * (`edition.next_run_at`, `source_instance.next_poll_at`), so a restart
 * picks up where it left off. A slot missed during downtime is due at the
 * next tick, and the following slot is computed from "now", so an edition
 * that missed three mornings builds once, not three times.
 */
export class Scheduler {
  readonly #deps: SchedulerDeps;
  #timer: NodeJS.Timeout | null = null;
  #ticking: Promise<unknown> | null = null;
  #stopped = true;
  /** Set by stop(): a tick in progress stops starting new work. */
  #halted = false;
  #abort = new AbortController();
  #lastCompactAt = Number.NEGATIVE_INFINITY;

  constructor(deps: SchedulerDeps) {
    this.#deps = deps;
  }

  #now(): number {
    return this.#deps.now?.() ?? Date.now();
  }

  /** Tick now, then every interval until `stop()`. */
  start(): void {
    if (!this.#stopped) return;
    this.#stopped = false;
    this.#halted = false;
    if (this.#abort.signal.aborted) this.#abort = new AbortController();
    this.#loop();
  }

  #loop(): void {
    if (this.#stopped) return;
    this.#ticking = this.tick()
      .catch((err: unknown) => this.#deps.log.error("scheduler tick failed", { err }))
      .finally(() => {
        this.#ticking = null;
        if (this.#stopped) return;
        this.#timer = setTimeout(() => this.#loop(), this.#deps.intervalMs ?? 30_000);
        this.#timer.unref();
      });
  }

  /**
   * Stop ticking, abort its source pulls and wait for the tick in progress.
   * Edition runs it started belong to the pipeline (see Pipeline.abortAll).
   */
  async stop(): Promise<void> {
    this.#stopped = true;
    this.#halted = true;
    this.#abort.abort(new Error("Shutting down"));
    this.#deps.watchers?.stopAll();
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    await this.#ticking;
  }

  /** One pass: start due editions, pull due sources, then check thresholds. */
  async tick(): Promise<TickResult> {
    const { repo, log } = this.#deps;
    const now = this.#now();
    this.#deps.watchers?.sync();

    // Editions saved before the scheduler existed have no next run yet.
    for (const e of repo.systemEditionsMissingNextRun())
      repo.systemSetNextRun(e.id, nextOccurrence(e.trigger.schedule, now));

    const scheduled: string[] = [];
    for (const e of repo.systemEditionsDue(now)) {
      if (this.#halted) break;
      if (e.trigger.schedule.kind === "none") {
        repo.systemSetNextRun(e.id, null);
        continue;
      }
      // Already running (say, from Build now): leave next_run_at alone and
      // try again next tick, so the scheduled build still happens.
      if (!this.#deps.pipeline.startInBackground(e, "schedule")) continue;
      repo.systemSetNextRun(e.id, nextOccurrence(e.trigger.schedule, now));
      scheduled.push(e.id);
      log.info("scheduled build started", { edition: e.id });
    }

    const polled = await this.#pollDueSources(now);
    const threshold = this.#checkThresholds(now);
    const linked = this.#checkLinks();
    this.#compactIfDue(now);
    const backup = await this.#backupIfDue(now);
    return { scheduled, threshold, linked, polled, ...(backup ? { backup } : {}) };
  }

  /** Once a day (and on start), compact items past their retention. */
  #compactIfDue(now: number): void {
    if (this.#halted || now - this.#lastCompactAt < COMPACT_EVERY_MS) return;
    this.#lastCompactAt = now;
    const { repo, log } = this.#deps;
    try {
      const n = repo.systemCompactItems(
        now - (this.#deps.itemRetentionMs ?? ITEM_RETENTION_MS),
        now,
      );
      if (n > 0) log.info("old items compacted", { items: n });
    } catch (err) {
      log.error("item compaction failed", { err });
    }
  }

  async #backupIfDue(now: number): Promise<string | undefined> {
    const { backups, log } = this.#deps;
    if (!backups || this.#halted || !backups.isDue(now)) return undefined;
    try {
      return (await backups.run(now)).name;
    } catch (err) {
      // Retried next tick; the log makes a persistent failure visible.
      log.error("database backup failed", { err });
      return undefined;
    }
  }

  async #pollDueSources(now: number): Promise<string[]> {
    const due = this.#deps.repo.systemSourcesDueForPoll(now);
    const polled: string[] = [];
    const worker = async () => {
      for (let s = due.shift(); s; s = due.shift()) {
        if (this.#halted) return;
        await this.#deps.pipeline.pollSource(s, this.#abort.signal);
        polled.push(s.id);
      }
    };
    await Promise.all(Array.from({ length: this.#deps.pollConcurrency ?? 4 }, worker));
    return polled;
  }

  /** Check item thresholds now (after a watch added items) rather than at the next tick. */
  checkThresholdsNow(): string[] {
    if (this.#halted) return [];
    return this.#checkThresholds(this.#now());
  }

  #checkThresholds(now: number): string[] {
    const { repo, pipeline, log } = this.#deps;
    const started: string[] = [];
    for (const e of repo.systemEditionsWithThreshold()) {
      if (!this.#thresholdReached(e, now)) continue;
      if (!pipeline.startInBackground(e, "threshold")) continue;
      started.push(e.id);
      log.info("threshold build started", { edition: e.id });
    }
    return started;
  }

  /**
   * Editions whose next-edition link was opened when nothing was waiting:
   * send their book as soon as something is.
   */
  #checkLinks(): string[] {
    const { repo, pipeline, log } = this.#deps;
    const started: string[] = [];
    for (const e of repo.systemEditionsLinkWanted()) {
      if (this.#halted) break;
      if (repo.systemCountUnsent(e.id) === 0) continue;
      if (!pipeline.startInBackground(e, LINK_TRIGGER)) continue;
      repo.systemSetLinkWanted(e.id, null);
      started.push(e.id);
      log.info("requested build started", { edition: e.id });
    }
    return started;
  }

  #thresholdReached(e: Edition, now: number): boolean {
    const { repo } = this.#deps;
    const threshold = e.trigger.threshold;
    if (threshold === null) return false;
    const last = repo.systemLastRun(e.id);
    if (last?.status === "running") return false;
    // Don't hammer a broken delivery every tick.
    const retryMs = this.#deps.thresholdRetryMs ?? 30 * 60_000;
    if (last?.status === "failed" && (last.finishedAt ?? last.startedAt) > now - retryMs)
      return false;
    return repo.systemCountUnsent(e.id) >= threshold;
  }
}
