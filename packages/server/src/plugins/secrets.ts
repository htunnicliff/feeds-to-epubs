import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { type Db, transaction } from "../db/db.ts";
import type { PluginKv, PluginSecrets } from "./types.ts";

/**
 * Parse PLUGIN_MASTER_KEY: one or more 32-byte keys (64 hex characters or
 * base64), one per line. The first is current; the rest are previous keys,
 * kept only to read and re-encrypt older records after a rotation.
 */
export function parseKeyring(text: string): Buffer[] {
  const keys = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line, i) => {
      const key = /^[0-9a-f]{64}$/i.test(line)
        ? Buffer.from(line, "hex")
        : Buffer.from(line, "base64");
      if (key.length !== 32)
        throw new Error(`PLUGIN_MASTER_KEY line ${i + 1} is not a 32-byte key`);
      return key;
    });
  if (keys.length === 0) throw new Error("PLUGIN_MASTER_KEY is empty");
  return keys;
}

/** Short, non-secret identifier for a key, stored with each record. */
export function keyId(key: Buffer): string {
  return createHash("sha256").update("f2e-plugin-key-id\0").update(key).digest("hex").slice(0, 16);
}

interface SecretRow {
  owner_id: string;
  instance_id: string;
  name: string;
  key_id: string;
  iv: Uint8Array;
  tag: Uint8Array;
  ciphertext: Uint8Array;
}

function aad(ownerId: string, instanceId: string, name: string): Buffer {
  return Buffer.from(`${ownerId}|${instanceId}|${name}`, "utf8");
}

function encrypt(key: Buffer, additional: Buffer, plaintext: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(additional);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return { iv, tag: cipher.getAuthTag(), ciphertext };
}

function decrypt(
  key: Buffer,
  additional: Buffer,
  row: Pick<SecretRow, "iv" | "tag" | "ciphertext">,
): string {
  const decipher = createDecipheriv("aes-256-gcm", key, row.iv);
  decipher.setAAD(additional);
  decipher.setAuthTag(row.tag);
  return Buffer.concat([decipher.update(row.ciphertext), decipher.final()]).toString("utf8");
}

export class SecretUnavailableError extends Error {
  override name = "SecretUnavailableError";
}

/**
 * Per-user plugin secrets, encrypted with AES-256-GCM under the current
 * master key. Each record has a random 96-bit IV, and its AAD binds it to
 * `ownerId|instanceId|name`, so a ciphertext can't be moved to another
 * user, instance or field. Values are write-only for the UI: only `names()`
 * is shown, and plugins read values through `scoped()`.
 */
export class SecretStore {
  readonly #db: Db;
  readonly #keys: Map<string, Buffer>;
  readonly #currentId: string;

  constructor(db: Db, keyring: readonly Buffer[]) {
    if (keyring.length === 0) throw new Error("No plugin master key");
    for (const k of keyring) if (k.length !== 32) throw new Error("Master keys must be 32 bytes");
    this.#db = db;
    this.#keys = new Map(keyring.map((k) => [keyId(k), k]));
    this.#currentId = keyId(keyring[0]);
  }

  set(ownerId: string, instanceId: string, name: string, value: string): void {
    const key = this.#keys.get(this.#currentId)!;
    const enc = encrypt(key, aad(ownerId, instanceId, name), value);
    this.#db
      .prepare(
        `INSERT INTO plugin_secret (owner_id, instance_id, name, key_id, iv, tag, ciphertext, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (owner_id, instance_id, name) DO UPDATE SET key_id = excluded.key_id,
           iv = excluded.iv, tag = excluded.tag, ciphertext = excluded.ciphertext, updated_at = excluded.updated_at`,
      )
      .run(ownerId, instanceId, name, this.#currentId, enc.iv, enc.tag, enc.ciphertext, Date.now());
  }

  get(ownerId: string, instanceId: string, name: string): string | undefined {
    const row = this.#db
      .prepare(
        "SELECT key_id, iv, tag, ciphertext FROM plugin_secret WHERE owner_id = ? AND instance_id = ? AND name = ?",
      )
      .get(ownerId, instanceId, name) as
      | Omit<SecretRow, "owner_id" | "instance_id" | "name">
      | undefined;
    if (!row) return undefined;
    const key = this.#keys.get(row.key_id);
    if (!key)
      throw new SecretUnavailableError(
        `Secret "${name}" was encrypted with a master key that is no longer configured; enter it again`,
      );
    return decrypt(key, aad(ownerId, instanceId, name), row);
  }

  /** Names of stored secrets. Values are never returned to the UI. */
  names(ownerId: string, instanceId: string): string[] {
    return (
      this.#db
        .prepare(
          "SELECT name FROM plugin_secret WHERE owner_id = ? AND instance_id = ? ORDER BY name",
        )
        .all(ownerId, instanceId) as { name: string }[]
    ).map((r) => r.name);
  }

  delete(ownerId: string, instanceId: string, name?: string): void {
    if (name === undefined)
      this.#db
        .prepare("DELETE FROM plugin_secret WHERE owner_id = ? AND instance_id = ?")
        .run(ownerId, instanceId);
    else
      this.#db
        .prepare("DELETE FROM plugin_secret WHERE owner_id = ? AND instance_id = ? AND name = ?")
        .run(ownerId, instanceId, name);
  }

  /** A plugin's read-only view of its own instance's secrets. */
  scoped(ownerId: string, instanceId: string): PluginSecrets {
    return { get: async (name) => this.get(ownerId, instanceId, name) };
  }

  /**
   * Re-encrypt every record that isn't under the current key, in one
   * transaction. Records whose key isn't in the keyring are left alone and
   * counted as unreadable.
   */
  reencrypt(): { updated: number; unreadable: number } {
    const current = this.#keys.get(this.#currentId)!;
    return transaction(this.#db, () => {
      const rows = this.#db
        .prepare("SELECT * FROM plugin_secret WHERE key_id != ?")
        .all(this.#currentId) as unknown as SecretRow[];
      const update = this.#db.prepare(
        `UPDATE plugin_secret SET key_id = ?, iv = ?, tag = ?, ciphertext = ?, updated_at = ?
         WHERE owner_id = ? AND instance_id = ? AND name = ?`,
      );
      let updated = 0;
      let unreadable = 0;
      for (const r of rows) {
        const old = this.#keys.get(r.key_id);
        if (!old) {
          unreadable++;
          continue;
        }
        const additional = aad(r.owner_id, r.instance_id, r.name);
        const enc = encrypt(current, additional, decrypt(old, additional, r));
        update.run(
          this.#currentId,
          enc.iv,
          enc.tag,
          enc.ciphertext,
          Date.now(),
          r.owner_id,
          r.instance_id,
          r.name,
        );
        updated++;
      }
      return { updated, unreadable };
    });
  }
}

export const KV_MAX_KEY = 200;
export const KV_MAX_VALUE = 64 * 1024;

/** Key/value storage scoped to one plugin instance. Small values only (cursors, ids). */
export function scopedKv(db: Db, scope: string): PluginKv {
  return {
    get: async (key) =>
      (
        db.prepare("SELECT value FROM plugin_kv WHERE scope = ? AND key = ?").get(scope, key) as
          | { value: string }
          | undefined
      )?.value,
    set: async (key, value) => {
      if (key.length === 0 || key.length > KV_MAX_KEY)
        throw new Error(`kv keys must be 1–${KV_MAX_KEY} characters`);
      if (Buffer.byteLength(value) > KV_MAX_VALUE)
        throw new Error(`kv values must be at most ${KV_MAX_VALUE} bytes`);
      db.prepare(
        `INSERT INTO plugin_kv (scope, key, value, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (scope, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      ).run(scope, key, value, Date.now());
    },
    delete: async (key) => {
      db.prepare("DELETE FROM plugin_kv WHERE scope = ? AND key = ?").run(scope, key);
    },
  };
}

/** The kv scope for a plugin instance (a source or an edition's delivery). */
export const kvScope = (pluginId: string, instanceId: string) => `${pluginId}:${instanceId}`;

/** Remove everything stored for a scope (when its instance is deleted). */
export function clearKv(db: Db, scope: string): void {
  db.prepare("DELETE FROM plugin_kv WHERE scope = ?").run(scope);
}
