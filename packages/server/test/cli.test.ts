import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vite-plus/test";
import { migrateAuth } from "../src/auth/auth.ts";
import { findLiveInvite, listInvites } from "../src/auth/invites.ts";
import { ensureFirstAdminInvite } from "../src/auth/ops.ts";
import { runCli } from "../src/cli/run.ts";
import { openDb } from "../src/db/db.ts";
import { migrate } from "../src/db/migrate.ts";
import { createLogger, silentLogger } from "../src/log.ts";
import { get, makeTestApp, publicUrl, SECRET, signInAs } from "./helpers.ts";

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (l: string) => out.push(l), err: (l: string) => err.push(l) } };
}

const tokenFrom = (url: string) => new URL(url).pathname.split("/").pop()!;

describe("first-boot admin invite", () => {
  test("is created and logged once when there are no users", async () => {
    const { db } = await makeTestApp();
    const lines: string[] = [];
    const log = createLogger({ write: (l) => lines.push(l) });
    const url = ensureFirstAdminInvite(db, publicUrl, log);
    expect(url).toMatch(/^https:\/\/feeds\.example\.com\/invite\/[\w-]{43}$/);
    expect(findLiveInvite(db, tokenFrom(url!))).toMatchObject({ purpose: "signup", role: "admin" });
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toMatchObject({ level: "info", url });

    expect(ensureFirstAdminInvite(db, publicUrl, log)).toBeNull();
    expect(lines).toHaveLength(1);
    expect(listInvites(db)).toHaveLength(1);
  });

  test("is not created once a user exists", async () => {
    const { db, auth } = await makeTestApp();
    await signInAs(auth, { email: "a@example.com", role: "admin" });
    expect(ensureFirstAdminInvite(db, publicUrl, silentLogger)).toBeNull();
    expect(listInvites(db)).toHaveLength(0);
  });

  test("is created again after the previous one expires unused", async () => {
    const { db } = await makeTestApp();
    ensureFirstAdminInvite(db, publicUrl, silentLogger);
    db.prepare("UPDATE invite SET expires_at = 0").run();
    expect(ensureFirstAdminInvite(db, publicUrl, silentLogger)).not.toBeNull();
  });
});

describe("cli", () => {
  test("invite prints a working signup URL", async () => {
    const { db } = await makeTestApp();
    const c = capture();
    expect(runCli(["invite"], { db, publicUrl, ...c.io })).toBe(0);
    expect(c.out[0]).toMatch(/^Invite, expires /);
    expect(findLiveInvite(db, tokenFrom(c.out[1]))).toMatchObject({ role: "user", email: null });
  });

  test("invite --email --admin fixes the email and role", async () => {
    const { db } = await makeTestApp();
    const c = capture();
    const code = runCli(["invite", "--email", "Ada@Example.com", "--admin"], {
      db,
      publicUrl,
      ...c.io,
    });
    expect(code).toBe(0);
    expect(c.out[0]).toMatch(/^Admin invite for ada@example\.com/);
    expect(findLiveInvite(db, tokenFrom(c.out[1]))).toMatchObject({
      role: "admin",
      email: "ada@example.com",
    });
  });

  test("invite rejects an existing email, a bad email and unknown flags", async () => {
    const { db, auth } = await makeTestApp();
    await signInAs(auth, { email: "taken@example.com" });
    for (const args of [
      ["invite", "--email", "taken@example.com"],
      ["invite", "--email", "nope"],
      ["invite", "--role", "admin"],
    ]) {
      const c = capture();
      expect(runCli(args, { db, publicUrl, ...c.io })).toBe(1);
      expect(c.err[0]).toMatch(/^Error: /);
    }
    expect(listInvites(db)).toHaveLength(0);
  });

  test("recover creates a recovery invite for the user", async () => {
    const { db, auth } = await makeTestApp();
    const { user } = await signInAs(auth, { email: "ada@example.com" });
    const c = capture();
    expect(runCli(["recover", "ADA@example.com"], { db, publicUrl, ...c.io })).toBe(0);
    expect(findLiveInvite(db, tokenFrom(c.out[1]))).toMatchObject({
      purpose: "recover",
      userId: user.id,
    });
  });

  test("recover fails for an unknown user or missing argument", async () => {
    const { db } = await makeTestApp();
    for (const args of [["recover", "who@example.com"], ["recover"]]) {
      const c = capture();
      expect(runCli(args, { db, publicUrl, ...c.io })).toBe(1);
    }
    expect(listInvites(db)).toHaveLength(0);
  });

  test("revoke-sessions signs the user out everywhere, and only them", async () => {
    const { db, auth, app } = await makeTestApp();
    const ada = await signInAs(auth, { email: "ada@example.com" });
    const bob = await signInAs(auth, { email: "bob@example.com" });
    const c = capture();
    expect(runCli(["revoke-sessions", "ada@example.com"], { db, publicUrl, ...c.io })).toBe(0);
    expect(c.out).toEqual(["Revoked 1 session for ada@example.com."]);
    const session = async (cookie: string) =>
      (await app.fetch(get("/api/auth/get-session", { cookie }))).json();
    expect(await session(ada.cookie)).toBeNull();
    expect(await session(bob.cookie)).not.toBeNull();
  });

  test("unknown commands and no command exit 2 with usage", async () => {
    const { db } = await makeTestApp();
    for (const args of [["frobnicate"], []]) {
      const c = capture();
      expect(runCli(args, { db, publicUrl, ...c.io })).toBe(2);
      expect(c.err.join("\n")).toContain("Usage: node src/cli.ts");
    }
  });
});

describe("cli entry point", () => {
  const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/cli.ts");
  const run = promisify(execFile);

  test("runs against a migrated database file", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "f2e-cli-"));
    try {
      const db = openDb(path.join(dir, "app.db"));
      await migrateAuth({ db, publicUrl, secret: SECRET, log: silentLogger });
      migrate(db);
      db.close();
      const env = { ...process.env, DATA_DIR: dir, PUBLIC_URL: publicUrl.origin };
      const { stdout } = await run(process.execPath, [cli, "invite", "--admin"], { env });
      expect(stdout).toMatch(/^Admin invite, expires .*\nhttps:\/\/feeds\.example\.com\/invite\//);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("refuses to create a database that does not exist", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "f2e-cli-"));
    try {
      const env = { ...process.env, DATA_DIR: dir };
      await expect(run(process.execPath, [cli, "invite"], { env })).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining("No database"),
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
