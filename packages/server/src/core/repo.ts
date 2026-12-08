import { randomBytes, randomUUID } from "node:crypto";
import { type Db, transaction } from "../db/db.ts";
import type { Item } from "../plugins/types.ts";
import { nextOccurrence } from "./schedule.ts";
import { Trigger } from "./trigger.ts";

/**
 * Data access for sources, editions, items and runs. Every function a
 * request handler can reach takes `ownerId` and scopes its query by it, so
 * one user can never read or change another's rows. Functions without an
 * owner (`system*`) are for the scheduler and pipeline only.
 */

export interface SourceInstance {
  id: string;
  ownerId: string;
  pluginId: string;
  pluginVersion: number;
  name: string;
  config: unknown;
  enabled: boolean;
  cursor: string | null;
  pollIntervalMinutes: number;
  nextPollAt: number | null;
  lastPolledAt: number | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface Edition {
  id: string;
  ownerId: string;
  name: string;
  enabled: boolean;
  trigger: Trigger;
  nextRunAt: number | null;
  /** Set when the next-edition link was opened with nothing new to send. */
  linkWantedAt: number | null;
  transforms: string[];
  deliveryPluginId: string;
  deliveryConfig: unknown;
  createdAt: number;
  updatedAt: number;
}

export type RunStatus = "running" | "success" | "failed" | "skipped";

export interface Run {
  id: string;
  editionId: string;
  ownerId: string;
  status: RunStatus;
  trigger: string;
  startedAt: number;
  finishedAt: number | null;
  itemCount: number;
  log: string;
  error: string | null;
  epubPath: string | null;
}

export interface UnsentSummary {
  title: string;
  /** The source instance's name. */
  source: string;
  publishedAt: number;
  author: string | null;
  url: string | null;
}

export interface StoredItem {
  pk: number;
  sourceInstanceId: string;
  item: Item;
  fetchedAt: number;
}

type Row = Record<string, unknown>;

const toSource = (r: Row): SourceInstance => ({
  id: r.id as string,
  ownerId: r.owner_id as string,
  pluginId: r.plugin_id as string,
  pluginVersion: r.plugin_version as number,
  name: r.name as string,
  config: JSON.parse(r.config as string),
  enabled: r.enabled === 1,
  cursor: (r.cursor as string | null) ?? null,
  pollIntervalMinutes: r.poll_interval_minutes as number,
  nextPollAt: (r.next_poll_at as number | null) ?? null,
  lastPolledAt: (r.last_polled_at as number | null) ?? null,
  lastError: (r.last_error as string | null) ?? null,
  createdAt: r.created_at as number,
  updatedAt: r.updated_at as number,
});

const toEdition = (r: Row): Edition => ({
  id: r.id as string,
  ownerId: r.owner_id as string,
  name: r.name as string,
  enabled: r.enabled === 1,
  trigger: Trigger.parse(JSON.parse(r.trigger as string)),
  nextRunAt: (r.next_run_at as number | null) ?? null,
  linkWantedAt: (r.link_wanted_at as number | null) ?? null,
  transforms: JSON.parse(r.transforms as string) as string[],
  deliveryPluginId: r.delivery_plugin_id as string,
  deliveryConfig: JSON.parse(r.delivery_config as string),
  createdAt: r.created_at as number,
  updatedAt: r.updated_at as number,
});

const toRun = (r: Row): Run => ({
  id: r.id as string,
  editionId: r.edition_id as string,
  ownerId: r.owner_id as string,
  status: r.status as RunStatus,
  trigger: r.trigger as string,
  startedAt: r.started_at as number,
  finishedAt: (r.finished_at as number | null) ?? null,
  itemCount: r.item_count as number,
  log: r.log as string,
  error: (r.error as string | null) ?? null,
  epubPath: (r.epub_path as string | null) ?? null,
});

/** Item bytes are base64 inside the stored JSON payload. */
function encodeItem(item: Item): string {
  return JSON.stringify({
    ...item,
    assets: item.assets.map((a) => ({
      ...a,
      data: a.data ? Buffer.from(a.data).toString("base64") : undefined,
    })),
  });
}

function decodeItem(payload: string): Item {
  const raw = JSON.parse(payload) as Omit<Item, "assets"> & {
    assets: { ref: string; mime: string; data?: string }[];
  };
  return {
    ...raw,
    assets: raw.assets.map((a) => ({
      ...a,
      data: a.data ? new Uint8Array(Buffer.from(a.data, "base64")) : undefined,
    })),
  };
}

export class Repo {
  readonly db: Db;
  constructor(db: Db) {
    this.db = db;
  }

  // ---- sources ------------------------------------------------------------

  listSources(ownerId: string): SourceInstance[] {
    return (
      this.db
        .prepare("SELECT * FROM source_instance WHERE owner_id = ? ORDER BY name")
        .all(ownerId) as Row[]
    ).map(toSource);
  }

  getSource(ownerId: string, id: string): SourceInstance | null {
    const r = this.db
      .prepare("SELECT * FROM source_instance WHERE owner_id = ? AND id = ?")
      .get(ownerId, id) as Row | undefined;
    return r ? toSource(r) : null;
  }

  createSource(
    ownerId: string,
    input: {
      pluginId: string;
      pluginVersion: number;
      name: string;
      config: unknown;
      pollIntervalMinutes?: number;
      enabled?: boolean;
    },
  ): SourceInstance {
    const id = randomUUID();
    const t = Date.now();
    this.db
      .prepare(
        `INSERT INTO source_instance (id, owner_id, plugin_id, plugin_version, name, config, enabled, poll_interval_minutes, next_poll_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        ownerId,
        input.pluginId,
        input.pluginVersion,
        input.name,
        JSON.stringify(input.config),
        input.enabled === false ? 0 : 1,
        input.pollIntervalMinutes ?? 60,
        t,
        t,
        t,
      );
    return this.getSource(ownerId, id)!;
  }

  updateSource(
    ownerId: string,
    id: string,
    patch: { name?: string; config?: unknown; enabled?: boolean; pollIntervalMinutes?: number },
  ): SourceInstance | null {
    const current = this.getSource(ownerId, id);
    if (!current) return null;
    this.db
      .prepare(
        "UPDATE source_instance SET name = ?, config = ?, enabled = ?, poll_interval_minutes = ?, updated_at = ? WHERE owner_id = ? AND id = ?",
      )
      .run(
        patch.name ?? current.name,
        JSON.stringify(patch.config ?? current.config),
        (patch.enabled ?? current.enabled) ? 1 : 0,
        patch.pollIntervalMinutes ?? current.pollIntervalMinutes,
        Date.now(),
        ownerId,
        id,
      );
    return this.getSource(ownerId, id);
  }

  deleteSource(ownerId: string, id: string): boolean {
    return (
      this.db.prepare("DELETE FROM source_instance WHERE owner_id = ? AND id = ?").run(ownerId, id)
        .changes === 1
    );
  }

  systemGetSource(id: string): SourceInstance | null {
    const r = this.db.prepare("SELECT * FROM source_instance WHERE id = ?").get(id) as
      | Row
      | undefined;
    return r ? toSource(r) : null;
  }

  systemEnabledSources(): SourceInstance[] {
    return (this.db.prepare("SELECT * FROM source_instance WHERE enabled = 1").all() as Row[]).map(
      toSource,
    );
  }

  /** Enabled sources whose poll interval has passed and that feed at least one enabled edition. */
  systemSourcesDueForPoll(now: number): SourceInstance[] {
    return (
      this.db
        .prepare(
          `SELECT * FROM source_instance s WHERE s.enabled = 1 AND (s.next_poll_at IS NULL OR s.next_poll_at <= ?)
           AND EXISTS (SELECT 1 FROM edition_source es JOIN edition e ON e.id = es.edition_id
                       WHERE es.source_instance_id = s.id AND e.enabled = 1)
           ORDER BY s.next_poll_at`,
        )
        .all(now) as Row[]
    ).map(toSource);
  }

  /** Enabled sources that feed at least one enabled edition: the ones worth watching. */
  systemActiveSources(): SourceInstance[] {
    return (
      this.db
        .prepare(
          `SELECT * FROM source_instance s WHERE s.enabled = 1
           AND EXISTS (SELECT 1 FROM edition_source es JOIN edition e ON e.id = es.edition_id
                       WHERE es.source_instance_id = s.id AND e.enabled = 1)`,
        )
        .all() as Row[]
    ).map(toSource);
  }

  systemRecordPoll(
    id: string,
    result: { cursor?: string | null; error?: string | null; now?: number },
  ): void {
    const t = result.now ?? Date.now();
    const src = this.systemGetSource(id);
    if (!src) return;
    this.db
      .prepare(
        "UPDATE source_instance SET cursor = COALESCE(?, cursor), last_polled_at = ?, next_poll_at = ?, last_error = ? WHERE id = ?",
      )
      .run(
        result.cursor ?? null,
        t,
        t + src.pollIntervalMinutes * 60_000,
        result.error ?? null,
        id,
      );
  }

  // ---- editions -----------------------------------------------------------

  listEditions(ownerId: string): Edition[] {
    return (
      this.db
        .prepare("SELECT * FROM edition WHERE owner_id = ? ORDER BY name")
        .all(ownerId) as Row[]
    ).map(toEdition);
  }

  getEdition(ownerId: string, id: string): Edition | null {
    const r = this.db
      .prepare("SELECT * FROM edition WHERE owner_id = ? AND id = ?")
      .get(ownerId, id) as Row | undefined;
    return r ? toEdition(r) : null;
  }

  systemGetEdition(id: string): Edition | null {
    const r = this.db.prepare("SELECT * FROM edition WHERE id = ?").get(id) as Row | undefined;
    return r ? toEdition(r) : null;
  }

  createEdition(
    ownerId: string,
    input: {
      name: string;
      trigger: Trigger;
      transforms: string[];
      deliveryPluginId: string;
      deliveryConfig: unknown;
      /** Defaults to the schedule's next slot. */
      nextRunAt?: number | null;
      enabled?: boolean;
    },
  ): Edition {
    const id = randomUUID();
    const t = Date.now();
    const nextRunAt =
      input.nextRunAt === undefined ? nextOccurrence(input.trigger.schedule, t) : input.nextRunAt;
    this.db
      .prepare(
        `INSERT INTO edition (id, owner_id, name, enabled, trigger, next_run_at, transforms, delivery_plugin_id, delivery_config, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        ownerId,
        input.name,
        input.enabled === false ? 0 : 1,
        JSON.stringify(input.trigger),
        nextRunAt,
        JSON.stringify(input.transforms),
        input.deliveryPluginId,
        JSON.stringify(input.deliveryConfig),
        t,
        t,
      );
    return this.getEdition(ownerId, id)!;
  }

  updateEdition(
    ownerId: string,
    id: string,
    patch: {
      name?: string;
      trigger?: Trigger;
      transforms?: string[];
      deliveryConfig?: unknown;
      /** Defaults to the next slot when the schedule changes or the edition is re-enabled. */
      nextRunAt?: number | null;
      enabled?: boolean;
    },
  ): Edition | null {
    const e = this.getEdition(ownerId, id);
    if (!e) return null;
    let nextRunAt = patch.nextRunAt === undefined ? e.nextRunAt : patch.nextRunAt;
    const schedule = patch.trigger?.schedule ?? e.trigger.schedule;
    const rescheduled = JSON.stringify(schedule) !== JSON.stringify(e.trigger.schedule);
    const reenabled = patch.enabled === true && !e.enabled;
    if (patch.nextRunAt === undefined && (rescheduled || reenabled))
      nextRunAt = nextOccurrence(schedule, Date.now());
    this.db
      .prepare(
        "UPDATE edition SET name = ?, enabled = ?, trigger = ?, next_run_at = ?, transforms = ?, delivery_config = ?, updated_at = ? WHERE owner_id = ? AND id = ?",
      )
      .run(
        patch.name ?? e.name,
        (patch.enabled ?? e.enabled) ? 1 : 0,
        JSON.stringify(patch.trigger ?? e.trigger),
        nextRunAt,
        JSON.stringify(patch.transforms ?? e.transforms),
        JSON.stringify(patch.deliveryConfig ?? e.deliveryConfig),
        Date.now(),
        ownerId,
        id,
      );
    return this.getEdition(ownerId, id);
  }

  deleteEdition(ownerId: string, id: string): boolean {
    return (
      this.db.prepare("DELETE FROM edition WHERE owner_id = ? AND id = ?").run(ownerId, id)
        .changes === 1
    );
  }

  /** Replace an edition's sources. Ignores ids the owner doesn't own. */
  setEditionSources(ownerId: string, editionId: string, sourceIds: string[]): void {
    if (!this.getEdition(ownerId, editionId)) throw new Error("Edition not found");
    transaction(this.db, () => {
      this.db.prepare("DELETE FROM edition_source WHERE edition_id = ?").run(editionId);
      const insert = this.db.prepare(
        "INSERT INTO edition_source (edition_id, source_instance_id) SELECT ?, id FROM source_instance WHERE id = ? AND owner_id = ?",
      );
      for (const sid of new Set(sourceIds)) insert.run(editionId, sid, ownerId);
    });
  }

  editionSourceIds(ownerId: string, editionId: string): string[] {
    return (
      this.db
        .prepare(
          `SELECT es.source_instance_id FROM edition_source es JOIN edition e ON e.id = es.edition_id
           WHERE e.owner_id = ? AND es.edition_id = ? ORDER BY es.source_instance_id`,
        )
        .all(ownerId, editionId) as { source_instance_id: string }[]
    ).map((r) => r.source_instance_id);
  }

  systemEditionsDue(now: number): Edition[] {
    return (
      this.db
        .prepare(
          "SELECT * FROM edition WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?",
        )
        .all(now) as Row[]
    ).map(toEdition);
  }

  systemEditionsWithThreshold(): Edition[] {
    return (
      this.db
        .prepare(
          "SELECT * FROM edition WHERE enabled = 1 AND json_extract(trigger, '$.threshold') IS NOT NULL",
        )
        .all() as Row[]
    ).map(toEdition);
  }

  systemEditionsForSource(sourceId: string): Edition[] {
    return (
      this.db
        .prepare(
          "SELECT e.* FROM edition e JOIN edition_source es ON es.edition_id = e.id WHERE es.source_instance_id = ? AND e.enabled = 1",
        )
        .all(sourceId) as Row[]
    ).map(toEdition);
  }

  /** Scheduled editions with no next run yet (created before the scheduler existed). */
  systemEditionsMissingNextRun(): Edition[] {
    return (
      this.db
        .prepare(
          "SELECT * FROM edition WHERE enabled = 1 AND next_run_at IS NULL AND json_extract(trigger, '$.schedule.kind') <> 'none'",
        )
        .all() as Row[]
    ).map(toEdition);
  }

  systemSetNextRun(editionId: string, next: number | null): void {
    this.db.prepare("UPDATE edition SET next_run_at = ? WHERE id = ?").run(next, editionId);
  }

  // ---- next-edition links ---------------------------------------------------

  /** The edition's link token, made on first use. It goes into every book. */
  systemLinkToken(editionId: string): string {
    const existing = this.db
      .prepare("SELECT link_token FROM edition WHERE id = ?")
      .get(editionId) as { link_token: string | null } | undefined;
    if (!existing) throw new Error("Edition not found");
    if (existing.link_token) return existing.link_token;
    const token = randomBytes(24).toString("base64url");
    this.db.prepare("UPDATE edition SET link_token = ? WHERE id = ?").run(token, editionId);
    return token;
  }

  /** Replace the token: links in books already sent stop working. Null if not the owner's. */
  rotateLinkToken(ownerId: string, editionId: string): string | null {
    const token = randomBytes(24).toString("base64url");
    const changes = this.db
      .prepare("UPDATE edition SET link_token = ? WHERE owner_id = ? AND id = ?")
      .run(token, ownerId, editionId).changes;
    return changes === 1 ? token : null;
  }

  /** The edition a link token belongs to. Callers must check the token's shape first. */
  systemEditionByLinkToken(token: string): Edition | null {
    const r = this.db.prepare("SELECT * FROM edition WHERE link_token = ?").get(token) as
      | Row
      | undefined;
    return r ? toEdition(r) : null;
  }

  systemSetLinkWanted(editionId: string, at: number | null): void {
    this.db.prepare("UPDATE edition SET link_wanted_at = ? WHERE id = ?").run(at, editionId);
  }

  /** Editions whose next-edition link was opened and are waiting for something new. */
  systemEditionsLinkWanted(): Edition[] {
    return (
      this.db
        .prepare("SELECT * FROM edition WHERE enabled = 1 AND link_wanted_at IS NOT NULL")
        .all() as Row[]
    ).map(toEdition);
  }

  // ---- items --------------------------------------------------------------

  /** Insert new items; ones already seen (same source + item id) are ignored. Returns how many were new. */
  systemUpsertItems(sourceInstanceId: string, items: Item[], now = Date.now()): number {
    const insert = this.db.prepare(
      "INSERT INTO item (source_instance_id, item_id, title, published_at, payload, fetched_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (source_instance_id, item_id) DO NOTHING",
    );
    return transaction(this.db, () => {
      let added = 0;
      for (const item of items)
        added += Number(
          insert.run(sourceInstanceId, item.id, item.title, item.publishedAt, encodeItem(item), now)
            .changes,
        );
      return added;
    });
  }

  /** Items in the edition's sources that this edition hasn't delivered, oldest first. */
  systemUnsentItems(editionId: string, limit = 200): StoredItem[] {
    const rows = this.db
      .prepare(
        `SELECT i.id, i.source_instance_id, i.payload, i.fetched_at FROM item i
         JOIN edition_source es ON es.source_instance_id = i.source_instance_id AND es.edition_id = ?
         WHERE i.compacted_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM edition_item ei WHERE ei.edition_id = ? AND ei.item_id = i.id)
         ORDER BY i.published_at, i.id LIMIT ?`,
      )
      .all(editionId, editionId, limit) as {
      id: number;
      source_instance_id: string;
      payload: string;
      fetched_at: number;
    }[];
    return rows.map((r) => ({
      pk: r.id,
      sourceInstanceId: r.source_instance_id,
      item: decodeItem(r.payload),
      fetchedAt: r.fetched_at,
    }));
  }

  /**
   * What the edition's next book would hold, oldest first, without loading
   * the items' content: title, source name, author, link and date.
   */
  systemUnsentSummaries(editionId: string, limit = 50): UnsentSummary[] {
    const rows = this.db
      .prepare(
        `SELECT i.title, i.published_at, s.name AS source,
                json_extract(i.payload, '$.author') AS author, json_extract(i.payload, '$.url') AS url
         FROM item i
         JOIN edition_source es ON es.source_instance_id = i.source_instance_id AND es.edition_id = ?
         JOIN source_instance s ON s.id = i.source_instance_id
         WHERE i.compacted_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM edition_item ei WHERE ei.edition_id = ? AND ei.item_id = i.id)
         ORDER BY i.published_at, i.id LIMIT ?`,
      )
      .all(editionId, editionId, limit) as {
      title: string;
      published_at: number;
      source: string;
      author: string | null;
      url: string | null;
    }[];
    return rows.map((r) => ({
      title: r.title,
      source: r.source,
      publishedAt: r.published_at,
      author: r.author,
      url: r.url,
    }));
  }

  systemCountUnsent(editionId: string): number {
    const r = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM item i JOIN edition_source es ON es.source_instance_id = i.source_instance_id AND es.edition_id = ?
         WHERE i.compacted_at IS NULL AND NOT EXISTS (SELECT 1 FROM edition_item ei WHERE ei.edition_id = ? AND ei.item_id = i.id)`,
      )
      .get(editionId, editionId) as { n: number };
    return r.n;
  }

  /**
   * Cut items fetched before `before` down to a stub: no HTML, no images.
   * The row stays, so the source's dedupe still recognises the item, but it
   * is never sent again (see systemUnsentItems). Returns how many were cut.
   */
  systemCompactItems(before: number, now = Date.now()): number {
    return Number(
      this.db
        .prepare(
          // json_patch drops keys whose value is null (an item without a url).
          `UPDATE item SET compacted_at = ?, payload = json_patch(
             json_object(
               'id', json_extract(payload, '$.id'),
               'title', json_extract(payload, '$.title'),
               'publishedAt', json_extract(payload, '$.publishedAt'),
               'html', '',
               'assets', json('[]')),
             json_object('url', json_extract(payload, '$.url')))
           WHERE fetched_at < ? AND compacted_at IS NULL`,
        )
        .run(now, before).changes,
    );
  }

  systemMarkSent(editionId: string, itemPks: number[], runId: string): void {
    const insert = this.db.prepare(
      "INSERT OR IGNORE INTO edition_item (edition_id, item_id, run_id) VALUES (?, ?, ?)",
    );
    transaction(this.db, () => {
      for (const pk of itemPks) insert.run(editionId, pk, runId);
    });
  }

  // ---- runs ---------------------------------------------------------------

  /** Start a run; returns null if the edition already has one running (the per-edition lock). */
  systemStartRun(edition: Edition, trigger: string): Run | null {
    const id = randomUUID();
    try {
      this.db
        .prepare(
          "INSERT INTO run (id, edition_id, owner_id, status, trigger, started_at) VALUES (?, ?, ?, 'running', ?, ?)",
        )
        .run(id, edition.id, edition.ownerId, trigger, Date.now());
    } catch (err) {
      if (err instanceof Error && /UNIQUE constraint failed/.test(err.message)) return null;
      throw err;
    }
    return this.systemGetRun(id);
  }

  systemAppendRunLog(runId: string, line: string): void {
    this.db
      .prepare("UPDATE run SET log = log || ? WHERE id = ?")
      .run(`${new Date().toISOString()} ${line}\n`, runId);
  }

  systemFinishRun(
    runId: string,
    result: {
      status: Exclude<RunStatus, "running">;
      itemCount?: number;
      error?: string | null;
      epubPath?: string | null;
    },
  ): void {
    this.db
      .prepare(
        "UPDATE run SET status = ?, finished_at = ?, item_count = ?, error = ?, epub_path = COALESCE(?, epub_path) WHERE id = ?",
      )
      .run(
        result.status,
        Date.now(),
        result.itemCount ?? 0,
        result.error ?? null,
        result.epubPath ?? null,
        runId,
      );
  }

  systemGetRun(id: string): Run | null {
    const r = this.db.prepare("SELECT * FROM run WHERE id = ?").get(id) as Row | undefined;
    return r ? toRun(r) : null;
  }

  getRun(ownerId: string, id: string): Run | null {
    const r = this.db
      .prepare("SELECT * FROM run WHERE owner_id = ? AND id = ?")
      .get(ownerId, id) as Row | undefined;
    return r ? toRun(r) : null;
  }

  listRuns(ownerId: string, editionId: string, limit = 50): Run[] {
    return (
      this.db
        .prepare(
          "SELECT * FROM run WHERE owner_id = ? AND edition_id = ? ORDER BY started_at DESC LIMIT ?",
        )
        .all(ownerId, editionId, limit) as Row[]
    ).map(toRun);
  }

  systemLastRun(editionId: string): Run | null {
    const r = this.db
      .prepare("SELECT * FROM run WHERE edition_id = ? ORDER BY started_at DESC LIMIT 1")
      .get(editionId) as Row | undefined;
    return r ? toRun(r) : null;
  }

  /** The edition's most recent successful run, if any. */
  systemLastSuccess(editionId: string): Run | null {
    const r = this.db
      .prepare(
        "SELECT * FROM run WHERE edition_id = ? AND status = 'success' ORDER BY started_at DESC LIMIT 1",
      )
      .get(editionId) as Row | undefined;
    return r ? toRun(r) : null;
  }

  /** How many books the edition has delivered (successful runs). */
  systemSuccessCount(editionId: string): number {
    const r = this.db
      .prepare("SELECT COUNT(*) AS n FROM run WHERE edition_id = ? AND status = 'success'")
      .get(editionId) as { n: number };
    return r.n;
  }

  /** At boot, runs left "running" by a crash are marked failed so the lock frees. */
  systemFailInterruptedRuns(): number {
    return this.db
      .prepare(
        "UPDATE run SET status = 'failed', finished_at = ?, error = 'Interrupted by restart' WHERE status = 'running'",
      )
      .run(Date.now()).changes as number;
  }

  /** Stored EPUB paths for an edition's runs, newest first. */
  systemStoredEpubs(editionId: string): { runId: string; path: string }[] {
    return (
      this.db
        .prepare(
          "SELECT id, epub_path FROM run WHERE edition_id = ? AND epub_path IS NOT NULL ORDER BY started_at DESC",
        )
        .all(editionId) as { id: string; epub_path: string }[]
    ).map((r) => ({ runId: r.id, path: r.epub_path }));
  }

  /** Record where a run's EPUBs are stored (a directory under the data dir). */
  systemSetRunEpubPath(runId: string, epubPath: string): void {
    this.db.prepare("UPDATE run SET epub_path = ? WHERE id = ?").run(epubPath, runId);
  }

  systemClearEpubPath(runId: string): void {
    this.db.prepare("UPDATE run SET epub_path = NULL WHERE id = ?").run(runId);
  }
}
