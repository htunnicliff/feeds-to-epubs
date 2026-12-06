import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseKeyring } from "./plugins/secrets.ts";

export interface AppConfig {
  /** Public origin of the app, e.g. `https://feeds.example.com`. */
  publicUrl: URL;
  host: string;
  port: number;
  dataDir: string;
  /** Directory holding the built web client (`packages/web/dist`). */
  webDir: string;
  /** Load the client from the `vp dev` server (`WEB_DEV=true`); local development only. */
  webDev: boolean;
  /** Signs Better Auth cookies and tokens. */
  betterAuthSecret: string;
  /** Plugin secret keyring: current key first, then previous keys (see parseKeyring). */
  pluginKeys: Buffer[];
  /** Trust `CF-Connecting-IP` for the client address (only safe behind cloudflared). */
  trustCfConnectingIp: boolean;
  /** Maximum accepted request body, in bytes. */
  maxBodyBytes: number;
  /** Nightly database backups to keep (`BACKUP_KEEP`, default 14). */
  backupKeep: number;
}

const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * Read a secret from `NAME_FILE` (preferred; compose file-based secrets),
 * then `/run/secrets/<name>`, then the `NAME` env var (dev only).
 */
export function readSecret(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const file = env[`${name}_FILE`];
  const candidates = file
    ? [file]
    : [path.join(env.SECRETS_DIR ?? "/run/secrets", name.toLowerCase())];
  for (const candidate of candidates) {
    try {
      const value = readFileSync(candidate, "utf8").trim();
      if (value) return value;
    } catch {
      // fall through
    }
  }
  return env[name]?.trim() || undefined;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const publicUrl = new URL(env.PUBLIC_URL ?? "http://localhost:3000");
  const isLocal = publicUrl.hostname === "localhost" || publicUrl.hostname === "127.0.0.1";
  if (publicUrl.protocol !== "https:" && !isLocal) {
    throw new Error("PUBLIC_URL must be https unless it points at localhost");
  }
  const betterAuthSecret = readSecret("BETTER_AUTH_SECRET", env);
  if (!betterAuthSecret || betterAuthSecret.length < 32) {
    throw new Error("BETTER_AUTH_SECRET is missing or shorter than 32 characters");
  }
  const keyring = readSecret("PLUGIN_MASTER_KEY", env);
  if (!keyring) throw new Error("PLUGIN_MASTER_KEY is missing");
  return {
    betterAuthSecret,
    pluginKeys: parseKeyring(keyring),
    publicUrl: new URL(publicUrl.origin),
    host: env.HOST ?? "0.0.0.0",
    port: Number(env.PORT ?? 3000),
    dataDir: env.DATA_DIR ?? "/data",
    webDir: env.WEB_DIR ?? path.resolve(here, "../../web/dist"),
    webDev: env.WEB_DEV === "true",
    trustCfConnectingIp: (env.TRUST_CF_CONNECTING_IP ?? "true") === "true",
    maxBodyBytes: Number(env.MAX_BODY_BYTES ?? 1024 * 1024),
    backupKeep: Number(env.BACKUP_KEEP ?? 14),
  };
}
