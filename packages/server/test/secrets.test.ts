import { randomBytes } from "node:crypto";
import { describe, expect, test } from "vite-plus/test";
import { runCli } from "../src/cli/run.ts";
import {
  keyId,
  parseKeyring,
  scopedKv,
  SecretStore,
  SecretUnavailableError,
} from "../src/plugins/secrets.ts";
import { makeTestApp, publicUrl, signInAs } from "./helpers.ts";

async function setup() {
  const t = await makeTestApp();
  const ada = await signInAs(t.auth, { email: "ada@example.com" });
  const bob = await signInAs(t.auth, { email: "bob@example.com" });
  return { ...t, ada: ada.user.id, bob: bob.user.id };
}

const rows = (db: Awaited<ReturnType<typeof setup>>["db"]) =>
  db.prepare("SELECT * FROM plugin_secret ORDER BY name").all() as Record<string, unknown>[];

describe("plugin secrets", () => {
  test("round-trips, encrypted at rest with a fresh IV per write", async () => {
    const { db, ada } = await setup();
    const store = new SecretStore(db, [randomBytes(32)]);
    store.set(ada, "inst-1", "apiToken", "s3cret-value");
    store.set(ada, "inst-1", "other", "s3cret-value");
    expect(store.get(ada, "inst-1", "apiToken")).toBe("s3cret-value");
    expect(JSON.stringify(rows(db))).not.toContain("s3cret");
    const [a, b] = rows(db);
    expect(Buffer.from(a.iv as Uint8Array).equals(Buffer.from(b.iv as Uint8Array))).toBe(false);
    expect(store.names(ada, "inst-1")).toEqual(["apiToken", "other"]);
    expect(await store.scoped(ada, "inst-1").get("apiToken")).toBe("s3cret-value");
    expect(await store.scoped(ada, "inst-2").get("apiToken")).toBeUndefined();
  });

  test("a ciphertext moved to another user, instance or name fails to decrypt", async () => {
    const { db, ada, bob } = await setup();
    const store = new SecretStore(db, [randomBytes(32)]);
    store.set(ada, "inst-1", "apiToken", "value");
    for (const [owner, instance, name] of [
      [bob, "inst-1", "apiToken"],
      [ada, "inst-2", "apiToken"],
      [ada, "inst-1", "password"],
    ]) {
      db.prepare(
        `INSERT INTO plugin_secret (owner_id, instance_id, name, key_id, iv, tag, ciphertext, updated_at)
         SELECT ?, ?, ?, key_id, iv, tag, ciphertext, updated_at FROM plugin_secret WHERE owner_id = ? AND name = 'apiToken' AND instance_id = 'inst-1'`,
      ).run(owner, instance, name, ada);
      expect(() => store.get(owner, instance, name)).toThrow();
    }
  });

  test("a tampered ciphertext fails to decrypt", async () => {
    const { db, ada } = await setup();
    const store = new SecretStore(db, [randomBytes(32)]);
    store.set(ada, "i", "n", "value");
    db.prepare("UPDATE plugin_secret SET ciphertext = ?").run(Buffer.from("XXXXX"));
    expect(() => store.get(ada, "i", "n")).toThrow();
  });

  test("delete removes one or all of an instance's secrets", async () => {
    const { db, ada } = await setup();
    const store = new SecretStore(db, [randomBytes(32)]);
    store.set(ada, "i", "a", "1");
    store.set(ada, "i", "b", "2");
    store.delete(ada, "i", "a");
    expect(store.names(ada, "i")).toEqual(["b"]);
    store.delete(ada, "i");
    expect(store.names(ada, "i")).toEqual([]);
  });
});

describe("key rotation", () => {
  test("a keyring reads old records and re-encrypts them under the current key", async () => {
    const { db, ada } = await setup();
    const oldKey = randomBytes(32);
    const newKey = randomBytes(32);
    new SecretStore(db, [oldKey]).set(ada, "i", "token", "value");

    const rotated = new SecretStore(db, [newKey, oldKey]);
    expect(rotated.get(ada, "i", "token")).toBe("value");
    expect(rotated.reencrypt()).toEqual({ updated: 1, unreadable: 0 });
    expect(rows(db)[0].key_id).toBe(keyId(newKey));
    expect(rotated.reencrypt()).toEqual({ updated: 0, unreadable: 0 });

    // The old key can now be dropped.
    expect(new SecretStore(db, [newKey]).get(ada, "i", "token")).toBe("value");
  });

  test("records under an unknown key are reported, not lost", async () => {
    const { db, ada } = await setup();
    new SecretStore(db, [randomBytes(32)]).set(ada, "i", "token", "value");
    const store = new SecretStore(db, [randomBytes(32)]);
    expect(() => store.get(ada, "i", "token")).toThrow(SecretUnavailableError);
    expect(store.reencrypt()).toEqual({ updated: 0, unreadable: 1 });
    expect(rows(db)).toHaveLength(1);
  });

  test("the rotate-key CLI command", async () => {
    const { db, ada } = await setup();
    const oldKey = randomBytes(32);
    const newKey = randomBytes(32);
    new SecretStore(db, [oldKey]).set(ada, "i", "token", "value");
    const out: string[] = [];
    const err: string[] = [];
    const io = { out: (l: string) => out.push(l), err: (l: string) => err.push(l) };
    const code = runCli(["rotate-key"], {
      db,
      publicUrl,
      ...io,
      secretStore: () => new SecretStore(db, [newKey, oldKey]),
    });
    expect(code).toBe(0);
    expect(out).toEqual(["Re-encrypted 1 plugin secret under the current key."]);
    const lost = runCli(["rotate-key"], {
      db,
      publicUrl,
      ...io,
      secretStore: () => new SecretStore(db, [randomBytes(32)]),
    });
    expect(lost).toBe(1);
    expect(err.at(-1)).toMatch(/must enter it again/);
  });

  test("parseKeyring accepts hex and base64, one key per line", () => {
    const k = randomBytes(32);
    expect(parseKeyring(`${k.toString("hex")}\n\n${k.toString("base64")}`)).toEqual([k, k]);
    expect(() => parseKeyring("")).toThrow(/empty/);
    expect(() => parseKeyring(randomBytes(16).toString("hex"))).toThrow(/32-byte/);
  });
});

describe("plugin kv", () => {
  test("is scoped to one instance and bounded", async () => {
    const { db } = await setup();
    const a = scopedKv(db, "feed:inst-1");
    const b = scopedKv(db, "feed:inst-2");
    await a.set("cursor", "42");
    expect(await a.get("cursor")).toBe("42");
    expect(await b.get("cursor")).toBeUndefined();
    await a.set("cursor", "43");
    expect(await a.get("cursor")).toBe("43");
    await a.delete("cursor");
    expect(await a.get("cursor")).toBeUndefined();
    await expect(a.set("", "x")).rejects.toThrow();
    await expect(a.set("big", "x".repeat(70_000))).rejects.toThrow();
  });
});
