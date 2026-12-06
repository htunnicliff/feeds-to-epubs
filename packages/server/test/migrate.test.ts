import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "vite-plus/test";
import { openDb } from "../src/db/db.ts";
import { currentVersion, loadMigrations, migrate } from "../src/db/migrate.ts";
import { MANUAL_TRIGGER } from "../src/core/trigger.ts";
import { makeTestApp, signInAs } from "./helpers.ts";

describe("migrations", () => {
  test("applies the bundled migrations once, tracked by user_version", () => {
    const db = openDb(":memory:");
    const all = loadMigrations();
    expect(migrate(db)).toEqual(all.map((m) => m.version));
    expect(currentVersion(db)).toBe(all.length);
    expect(migrate(db)).toEqual([]);
  });

  test("creates STRICT tables with foreign keys on", () => {
    const db = openDb(":memory:");
    migrate(db);
    const tables = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table'").all() as {
      name: string;
      sql: string;
    }[];
    for (const t of tables) expect(t.sql, t.name).toMatch(/STRICT\s*$/);
    expect(db.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
  });

  test("a failing migration rolls back the whole batch", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "mig-"));
    writeFileSync(path.join(dir, "001_a.sql"), "CREATE TABLE a (x INTEGER) STRICT;");
    writeFileSync(
      path.join(dir, "002_b.sql"),
      "CREATE TABLE b (x INTEGER) STRICT; THIS IS NOT SQL;",
    );
    const db = openDb(":memory:");
    expect(() => migrate(db, loadMigrations(dir))).toThrow();
    expect(currentVersion(db)).toBe(0);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'a'").get()).toBeUndefined();
  });

  test("rejects gaps in numbering", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "mig-"));
    writeFileSync(path.join(dir, "001_a.sql"), "SELECT 1;");
    writeFileSync(path.join(dir, "003_c.sql"), "SELECT 1;");
    expect(() => loadMigrations(dir)).toThrow(/without gaps/);
  });

  test("uses WAL for file databases", () => {
    const db = openDb(path.join(mkdtempSync(path.join(tmpdir(), "db-")), "app.db"));
    expect(db.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
  });
});

describe("005_embed_images", () => {
  test("turns the images transform on for existing editions once", async () => {
    const { db, repo, auth } = await makeTestApp();
    const owner = (await signInAs(auth, { email: "ada@example.com" })).user.id;
    const base = { trigger: MANUAL_TRIGGER, deliveryPluginId: "download", deliveryConfig: {} };
    const a = repo.createEdition(owner, { ...base, name: "A", transforms: [] });
    const b = repo.createEdition(owner, { ...base, name: "B", transforms: ["images"] });
    const sql = readFileSync(
      new URL("../src/db/migrations/005_embed_images.sql", import.meta.url),
      "utf8",
    );
    db.exec(sql);
    db.exec(sql);
    expect(repo.getEdition(owner, a.id)?.transforms).toEqual(["images"]);
    expect(repo.getEdition(owner, b.id)?.transforms).toEqual(["images"]);
  });
});
