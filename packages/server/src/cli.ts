// Operator CLI. In production run it inside the app container:
//   docker compose exec app node src/cli.ts invite --admin
// It opens the same database as the server; WAL mode makes that safe.
import { existsSync } from "node:fs";
import path from "node:path";
import { runCli } from "./cli/run.ts";
import { readSecret } from "./config.ts";
import { openDb } from "./db/db.ts";
import { currentVersion, loadMigrations } from "./db/migrate.ts";
import { parseKeyring, SecretStore } from "./plugins/secrets.ts";

const publicUrl = new URL(new URL(process.env.PUBLIC_URL ?? "http://localhost:3000").origin);
const dbPath = path.join(process.env.DATA_DIR ?? "/data", "app.db");

const out = (line: string) => process.stdout.write(`${line}\n`);
const err = (line: string) => process.stderr.write(`${line}\n`);

if (!existsSync(dbPath)) {
  err(
    `No database at ${dbPath}. Start the server once (it creates and migrates it), or set DATA_DIR.`,
  );
  process.exit(1);
}
const db = openDb(dbPath);
if (currentVersion(db) < loadMigrations().length) {
  err("The database is not fully migrated. Start the current server version once, then retry.");
  db.close();
  process.exit(1);
}
const secretStore = () => {
  const keyring = readSecret("PLUGIN_MASTER_KEY");
  if (!keyring) throw new Error("PLUGIN_MASTER_KEY is missing");
  return new SecretStore(db, parseKeyring(keyring));
};
const code = runCli(process.argv.slice(2), { db, publicUrl, out, err, secretStore });
db.close();
process.exit(code);
