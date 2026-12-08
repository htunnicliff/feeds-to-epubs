import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { backupName, Backups } from "../src/core/backups.ts";
import { Scheduler } from "../src/core/scheduler.ts";
import { openDb } from "../src/db/db.ts";
import { createLogger } from "../src/log.ts";

const log = createLogger({ write: () => {} });
const at = (iso: string) => Date.parse(iso);
const dirs: string[] = [];

function setup(keep?: number) {
  const dir = mkdtempSync(path.join(tmpdir(), "backups-"));
  dirs.push(dir);
  const db = openDb(path.join(dir, "app.db"));
  db.exec("CREATE TABLE note (body TEXT); INSERT INTO note VALUES ('hello');");
  const backups = new Backups(db, { dir: path.join(dir, "backups"), keep, log });
  return { dir, db, backups };
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("Backups", () => {
  it("names backups by UTC time", () => {
    expect(backupName(at("2026-12-06T09:00:05.123Z"))).toBe("app-20261206T090005Z.db");
  });

  it("writes a complete, readable copy of the database", async () => {
    const { db, backups } = setup();
    const file = await backups.run(at("2026-12-06T09:00:00Z"));
    expect(file.name).toBe("app-20261206T090000Z.db");
    expect(file.bytes).toBeGreaterThan(0);
    const copy = openDb(file.path);
    expect(copy.prepare("SELECT body FROM note").get()).toEqual({ body: "hello" });
    copy.close();
    db.close();
    expect(readdirSync(path.dirname(file.path))).toEqual([file.name]);
  });

  it("is due once a day after the backup hour", async () => {
    const { backups } = setup();
    expect(backups.isDue(at("2026-12-06T08:00:00Z"))).toBe(true);
    await backups.run(at("2026-12-06T08:00:00Z"));
    // Taken before today's 09:00 slot, so the slot is still due.
    expect(backups.isDue(at("2026-12-06T08:30:00Z"))).toBe(false);
    expect(backups.isDue(at("2026-12-06T09:00:00Z"))).toBe(true);
    await backups.run(at("2026-12-06T09:00:30Z"));
    expect(backups.isDue(at("2026-12-06T23:59:00Z"))).toBe(false);
    expect(backups.isDue(at("2026-12-07T08:59:00Z"))).toBe(false);
    expect(backups.isDue(at("2026-12-07T09:00:00Z"))).toBe(true);
  });

  it("keeps only the newest backups and ignores other files", async () => {
    const { backups, dir } = setup(2);
    await backups.run(at("2026-12-04T09:00:00Z"));
    writeFileSync(path.join(dir, "backups", "notes.txt"), "mine");
    await backups.run(at("2026-12-05T09:00:00Z"));
    await backups.run(at("2026-12-06T09:00:00Z"));
    expect(backups.list().map((b) => b.name)).toEqual([
      "app-20261206T090000Z.db",
      "app-20261205T090000Z.db",
    ]);
    expect(readdirSync(path.join(dir, "backups"))).toContain("notes.txt");
  });

  it("shares one backup between concurrent calls", async () => {
    const { backups } = setup();
    const now = at("2026-12-06T09:00:00Z");
    const [a, b] = await Promise.all([backups.run(now), backups.run(now)]);
    expect(a).toBe(b);
  });

  it("runs from the scheduler tick when due, and logs a failure without throwing", async () => {
    const { db, backups } = setup();
    let now = at("2026-12-06T09:05:00Z");
    const repo = {
      systemEditionsMissingNextRun: () => [],
      systemEditionsDue: () => [],
      systemSourcesDueForPoll: () => [],
      systemEditionsWithThreshold: () => [],
      systemEditionsLinkWanted: () => [],
    };
    const lines: string[] = [];
    const scheduler = new Scheduler({
      repo: repo as never,
      pipeline: {} as never,
      log: createLogger({ write: (l) => lines.push(l) }),
      backups,
      now: () => now,
    });
    expect((await scheduler.tick()).backup).toBe("app-20261206T090500Z.db");
    expect((await scheduler.tick()).backup).toBeUndefined();

    db.close();
    now = at("2026-12-07T09:05:00Z");
    expect((await scheduler.tick()).backup).toBeUndefined();
    expect(lines.join("\n")).toContain("database backup failed");
  });
});
