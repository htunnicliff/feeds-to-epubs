// Entry point. Runs directly on Node 26 with type stripping: `node src/main.ts`.
import path from "node:path";
import { createApp } from "./app.ts";
import { createAuth, migrateAuth } from "./auth/auth.ts";
import { ensureFirstAdminInvite } from "./auth/ops.ts";
import { loadConfig } from "./config.ts";
import { Backups } from "./core/backups.ts";
import { Repo } from "./core/repo.ts";
import { Scheduler } from "./core/scheduler.ts";
import { openDb } from "./db/db.ts";
import { migrate } from "./db/migrate.ts";
import { createNodeServer } from "./http/node-adapter.ts";
import { createLogger } from "./log.ts";
import { createRegistry } from "./plugins/registry.ts";
import { SecretStore } from "./plugins/secrets.ts";
import { loadAssets } from "./web/assets.ts";

const log = createLogger();
const config = loadConfig();
// Fails fast on a bad plugin id, version or host list.
const registry = createRegistry();
log.info("plugins loaded", { plugins: registry.all.map((p) => `${p.kind}:${p.id}@${p.version}`) });
const db = openDb(path.join(config.dataDir, "app.db"));
const authDeps = { db, log, publicUrl: config.publicUrl, secret: config.betterAuthSecret };
// Better Auth's tables first: app tables reference "user".
await migrateAuth(authDeps);
const applied = migrate(db);
if (applied.length) log.info("migrations applied", { versions: applied });
ensureFirstAdminInvite(db, config.publicUrl, log);

const repo = new Repo(db);
const interrupted = repo.systemFailInterruptedRuns();
if (interrupted) log.warn("marked interrupted runs as failed", { count: interrupted });

const secrets = new SecretStore(db, config.pluginKeys);
// After a key rotation, move records from the previous key to the current one.
const rotated = secrets.reencrypt();
if (rotated.updated || rotated.unreadable) log.warn("plugin secrets re-encrypted", rotated);

const auth = createAuth(authDeps);
const assets = loadAssets(config.webDir, { dev: config.webDev, log });
const app = createApp({
  db,
  auth,
  log,
  publicUrl: config.publicUrl,
  linkSecret: config.betterAuthSecret,
  assets,
  registry,
  secrets,
  dataDir: config.dataDir,
});
const server = createNodeServer({
  handler: app.fetch,
  publicUrl: config.publicUrl,
  trustCfConnectingIp: config.trustCfConnectingIp,
  maxBodyBytes: config.maxBodyBytes,
  log,
});

const scheduler = new Scheduler({
  repo,
  pipeline: app.pipeline,
  log: log.child({ component: "scheduler" }),
  watchers: app.watchers,
  backups: new Backups(db, {
    dir: path.join(config.dataDir, "backups"),
    keep: config.backupKeep,
    log: log.child({ component: "backups" }),
  }),
});
// New items from a push channel can satisfy a threshold right away.
app.watchers.onItems = () => scheduler.checkThresholdsNow();

server.listen(config.port, config.host, () => {
  log.info("listening", {
    host: config.host,
    port: config.port,
    publicUrl: config.publicUrl.origin,
  });
  scheduler.start();
});

let stopping = false;
function shutdown(signal: string): void {
  if (stopping) return;
  stopping = true;
  log.info("shutting down", { signal });
  const force = setTimeout(() => {
    log.warn("forcing exit after timeout");
    process.exit(1);
  }, 10_000);
  force.unref();
  // Stop scheduling and abort runs in progress; their items stay unsent and
  // go out next time.
  const schedulerStopped = scheduler.stop();
  app.pipeline.abortAll();
  server.close(async () => {
    await schedulerStopped;
    await app.pipeline.whenIdle();
    db.close();
    log.info("stopped");
    process.exit(0);
  });
  server.closeIdleConnections();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
