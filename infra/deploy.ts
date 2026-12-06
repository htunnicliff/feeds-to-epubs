import * as command from "@pulumi/command";
import * as pulumi from "@pulumi/pulumi";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { StackConfig } from "./config.ts";
import { APP_DIR, connection } from "./host.ts";
import type { AppImage } from "./image.ts";
import type { AppSecrets } from "./secrets.ts";

const APP_UID = 10001;
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/**
 * Deploy the stack to the Pi. Secrets go over SSH on stdin straight into
 * files with `install` (never local disk or argv). `docker compose up` runs
 * only when the image digest, compose file or a secret changes, and waits
 * for health; then the public URL is checked through the tunnel.
 */
export function deploy(args: {
  config: StackConfig;
  secrets: AppSecrets;
  tunnelToken: pulumi.Output<string>;
  image: AppImage;
  bootstrap: pulumi.Resource;
}) {
  const { config, secrets, tunnelToken, image, bootstrap } = args;
  const conn = connection(config);
  const after = { dependsOn: [bootstrap] };

  // One file per app secret, readable only by the app's uid.
  const writeSecret = (name: string, value: pulumi.Output<string>) =>
    new command.remote.Command(
      `secret-${name}`,
      {
        connection: conn,
        // sshd doesn't AcceptEnv PULUMI_COMMAND_*, so don't pass previous output (avoids a warning per command).
        addPreviousOutputInEnv: false,
        create: `sudo install -m 0400 -o ${APP_UID} -g ${APP_UID} /dev/stdin ${APP_DIR}/secrets/${name}`,
        stdin: value,
        logging: "stderr",
      },
      { ...after, additionalSecretOutputs: ["stdin"] },
    );
  const secretFiles = [
    writeSecret("better_auth_secret", secrets.betterAuthSecret),
    writeSecret("plugin_master_key", secrets.pluginMasterKey),
  ];

  // The tunnel token goes in a root-only env file that compose reads for cloudflared.
  const tunnelEnv = new command.remote.Command(
    "cloudflared-env",
    {
      connection: conn,
      addPreviousOutputInEnv: false,
      create: `sudo install -m 0400 -o root -g root /dev/stdin ${APP_DIR}/cloudflared.env`,
      stdin: pulumi.interpolate`TUNNEL_TOKEN=${tunnelToken}\n`,
      logging: "stderr",
    },
    { ...after, additionalSecretOutputs: ["stdin"] },
  );

  // compose.yaml is copied over SFTP, then installed into place by the deploy step.
  const composePath = path.resolve(import.meta.dirname, "..", "compose.yaml");
  const composeHash = sha256(readFileSync(composePath, "utf8"));
  const composeCopy = new command.remote.CopyToRemote(
    "compose-file",
    {
      connection: conn,
      source: new pulumi.asset.FileAsset(composePath),
      remotePath: `${APP_DIR}/stage/compose.yaml`,
      triggers: [composeHash],
    },
    after,
  );

  const envFile = new command.remote.Command(
    "dotenv",
    {
      connection: conn,
      addPreviousOutputInEnv: false,
      create: `sudo install -m 0644 -o root -g root /dev/stdin ${APP_DIR}/.env`,
      stdin: pulumi.interpolate`IMAGE=${image.ref}\nPUBLIC_URL=https://${config.hostname}\n`,
      logging: "stderr",
    },
    after,
  );

  const login = new command.remote.Command(
    "ghcr-login",
    {
      connection: conn,
      addPreviousOutputInEnv: false,
      create: pulumi.interpolate`sudo docker login ghcr.io --username ${config.ghcr.username} --password-stdin`,
      stdin: config.ghcr.pullToken,
      logging: "stderr",
    },
    { ...after, additionalSecretOutputs: ["stdin"] },
  );

  // Fingerprint of the secrets (hashed, and still marked secret) so a rotated secret redeploys.
  const secretsFingerprint = pulumi.secret(
    pulumi
      .all([secrets.betterAuthSecret, secrets.pluginMasterKey, tunnelToken])
      .apply((values) => sha256(values.join("\n"))),
  );

  const up = new command.remote.Command(
    "compose-up",
    {
      connection: conn,
      addPreviousOutputInEnv: false,
      create: [
        `cd ${APP_DIR}`,
        "sudo install -m 0644 -o root -g root stage/compose.yaml compose.yaml",
        "sudo docker compose pull --quiet",
        // --wait fails (and so fails `pulumi up`) if a container doesn't become healthy.
        "sudo docker compose up --detach --wait --wait-timeout 180 --remove-orphans",
        "sudo docker image prune --force --filter until=168h >/dev/null",
      ].join(" && "),
      triggers: [image.digest, composeHash, secretsFingerprint],
      logging: "stdoutAndStderr",
    },
    { dependsOn: [...secretFiles, tunnelEnv, composeCopy, envFile, login] },
  );

  // End to end: the public hostname answers through the tunnel.
  const health = new command.local.Command(
    "public-healthcheck",
    {
      create: `curl --fail --silent --show-error --retry 12 --retry-delay 5 --retry-all-errors --max-time 10 https://${config.hostname}/healthz`,
      triggers: [up.id, image.digest],
      logging: "stdoutAndStderr",
    },
    { dependsOn: [up] },
  );

  return { health: health.stdout };
}
