import * as command from "@pulumi/command";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { StackConfig } from "./config.ts";

export const APP_DIR = "/opt/feeds-to-epubs";

export type Connection = command.types.input.remote.ConnectionArgs;

export function connection(config: StackConfig): Connection {
  return {
    host: config.pi.host,
    port: config.pi.port,
    user: config.pi.user,
    privateKey: config.pi.sshKey,
    dialErrorLimit: 5,
  };
}

/**
 * Bootstrap the Pi: Docker + compose, unattended upgrades, ufw, Docker log
 * rotation, app directories, key-only SSH. The script is idempotent and
 * re-runs only when it (or the LAN CIDR) changes. Pulumi doesn't detect
 * drift on the host: this is a create/update trigger, not config management.
 */
export function bootstrapHost(config: StackConfig): command.remote.Command {
  const script = readFileSync(path.join(import.meta.dirname, "scripts", "bootstrap.sh"), "utf8");
  const hash = createHash("sha256").update(script).digest("hex");
  const dedicated = config.pi.dedicated ? 1 : 0;
  const env = `LAN_CIDR='${config.pi.lanCidr}' APP_DIR='${APP_DIR}' DEDICATED=${dedicated}`;
  return new command.remote.Command("bootstrap", {
    connection: connection(config),
    // sshd doesn't AcceptEnv PULUMI_COMMAND_*, so don't pass previous output (avoids a warning).
    addPreviousOutputInEnv: false,
    create: `sudo ${env} bash -s`,
    stdin: script,
    triggers: [hash, config.pi.lanCidr, dedicated],
    logging: "stdoutAndStderr",
  });
}
