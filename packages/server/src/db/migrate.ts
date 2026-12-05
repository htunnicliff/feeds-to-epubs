import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type Db, transaction } from "./db.ts";

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

const defaultDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "migrations");

/** Load numbered `NNN_name.sql` files, sorted by number. */
export function loadMigrations(dir = defaultDir): Migration[] {
  const migrations = readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .map((f) => {
      const match = /^(\d+)_(.+)\.sql$/.exec(f);
      if (!match) throw new Error(`Bad migration file name: ${f}`);
      return {
        version: Number(match[1]),
        name: match[2],
        sql: readFileSync(path.join(dir, f), "utf8"),
      };
    })
    .sort((a, b) => a.version - b.version);
  migrations.forEach((m, i) => {
    if (m.version !== i + 1)
      throw new Error(
        `Migrations must be numbered 1..n without gaps; found ${m.version} at ${i + 1}`,
      );
  });
  return migrations;
}

export function currentVersion(db: Db): number {
  const row = db.prepare("PRAGMA user_version").get() as { user_version: number };
  return row.user_version;
}

/**
 * Apply pending migrations in one transaction, tracking progress with
 * `PRAGMA user_version`. Returns the versions applied.
 */
export function migrate(db: Db, migrations: Migration[] = loadMigrations()): number[] {
  const from = currentVersion(db);
  const pending = migrations.filter((m) => m.version > from);
  if (pending.length === 0) return [];
  transaction(db, () => {
    for (const m of pending) {
      db.exec(m.sql);
      db.exec(`PRAGMA user_version = ${m.version}`);
    }
  });
  return pending.map((m) => m.version);
}
