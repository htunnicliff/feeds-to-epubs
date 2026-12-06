import { mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { backup } from "node:sqlite";
import type { Db } from "../db/db.ts";
import type { Logger } from "../log.ts";

export interface BackupsOptions {
  /** Where backups go, e.g. `<dataDir>/backups`. */
  dir: string;
  /** Backups to keep, newest first. Default 14. */
  keep?: number;
  /** Hour of the day (UTC) after which the nightly backup is due. Default 9 (early morning in the Americas). */
  hourUtc?: number;
  log: Logger;
}

export interface BackupFile {
  name: string;
  path: string;
  /** When the backup was taken, from its name. */
  takenAt: number;
  bytes: number;
}

const NAME = /^app-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z\.db$/;
const DAY_MS = 86_400_000;

export function backupName(at: number): string {
  const stamp = new Date(at)
    .toISOString()
    .replaceAll(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
  return `app-${stamp}.db`;
}

function parseName(name: string): number | null {
  const m = NAME.exec(name);
  if (!m) return null;
  const [, y, mo, d, h, mi, s] = m.map(Number);
  return Date.UTC(y, mo - 1, d, h, mi, s);
}

/**
 * Nightly online backups of the app database (#45). `sqlite.backup()` copies
 * a consistent snapshot while the server keeps writing; the copy is written
 * under a temporary name and renamed, so a file named `app-*.db` is always
 * complete. Restoring is a file copy: see "Backups and restore" in the README.
 */
export class Backups {
  readonly #db: Db;
  readonly #opts: BackupsOptions;
  #running: Promise<BackupFile> | null = null;

  constructor(db: Db, opts: BackupsOptions) {
    this.#db = db;
    this.#opts = opts;
  }

  /** Backups on disk, newest first. */
  list(): BackupFile[] {
    let names: string[];
    try {
      names = readdirSync(this.#opts.dir);
    } catch {
      return [];
    }
    const files: BackupFile[] = [];
    for (const name of names) {
      const takenAt = parseName(name);
      if (takenAt === null) continue;
      const full = path.join(this.#opts.dir, name);
      files.push({ name, path: full, takenAt, bytes: statSync(full).size });
    }
    return files.sort((a, b) => b.takenAt - a.takenAt);
  }

  /** Due once a day: after today's backup hour, when no backup was taken since then. */
  isDue(now: number): boolean {
    const hour = this.#opts.hourUtc ?? 9;
    const dayStart = Math.floor(now / DAY_MS) * DAY_MS;
    let slot = dayStart + hour * 3_600_000;
    if (slot > now) slot -= DAY_MS;
    const latest = this.list()[0];
    return !latest || latest.takenAt < slot;
  }

  /** Take a backup now and prune old ones. Concurrent calls share one backup. */
  run(now: number = Date.now()): Promise<BackupFile> {
    this.#running ??= this.#take(now).finally(() => {
      this.#running = null;
    });
    return this.#running;
  }

  async #take(now: number): Promise<BackupFile> {
    const { dir, log } = this.#opts;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const name = backupName(now);
    const full = path.join(dir, name);
    const partial = `${full}.partial`;
    rmSync(partial, { force: true });
    try {
      await backup(this.#db, partial);
      renameSync(partial, full);
    } catch (err) {
      rmSync(partial, { force: true });
      throw err;
    }
    const file: BackupFile = { name, path: full, takenAt: now, bytes: statSync(full).size };
    const removed = this.prune();
    log.info("database backed up", { file: name, bytes: file.bytes, removed });
    return file;
  }

  /** Delete all but the newest `keep` backups. Returns the names removed. */
  prune(): string[] {
    const keep = Math.max(1, this.#opts.keep ?? 14);
    const removed: string[] = [];
    for (const old of this.list().slice(keep)) {
      rmSync(old.path, { force: true });
      removed.push(old.name);
    }
    return removed;
  }
}
