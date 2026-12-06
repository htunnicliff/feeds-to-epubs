import * as pulumi from "@pulumi/pulumi";
import { ENV, type EnvName, OPTIONAL_ENV, type OptionalEnvName, retiredKeys } from "./env.ts";

export { ENV, OPTIONAL_ENV };

/**
 * Typed deploy configuration. Every value comes from environment variables
 * (see env.ts and op.env), filled from 1Password, so no setting, secret or
 * not, is written to git or to stack config (#49).
 */
export interface StackConfig {
  cloudflare: {
    apiToken: pulumi.Output<string>;
    accountId: string;
    zoneId: string;
  };
  /** Public hostname, e.g. feeds.example.com */
  hostname: string;
  /** Bump by one to rotate PLUGIN_MASTER_KEY (see README). Default 1. */
  pluginKeyGeneration: number;
  pi: {
    host: string;
    user: string;
    sshKey: pulumi.Output<string>;
    port: number;
    /** CIDR allowed to SSH (ufw), e.g. 192.168.1.0/24 */
    lanCidr: string;
    /**
     * True (default) when the Pi runs only this app: bootstrap then manages
     * the firewall, Docker's daemon.json and key-only SSH. Set false on a Pi
     * that runs other services.
     */
    dedicated: boolean;
  };
  ghcr: {
    /** ghcr.io/<owner>/<name> */
    repo: string;
    /** Account that owns the pull/push tokens */
    username: string;
    /** read:packages token used on the Pi */
    pullToken: pulumi.Output<string>;
    /** write:packages token used to push from the deploying machine */
    pushToken: pulumi.Output<string>;
  };
}

const HOSTNAME = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const HOST = /^[a-zA-Z0-9](?:[a-zA-Z0-9.:-]*[a-zA-Z0-9])?$/;
const CIDR = /^\d{1,3}(?:\.\d{1,3}){3}\/\d{1,2}$/;
const HEX32 = /^[0-9a-f]{32}$/;

function check(name: string, value: string, re: RegExp, hint: string): string {
  if (!re.test(value)) throw new Error(`${name}="${value}" is invalid: ${hint}`);
  return value;
}

/** Same as StackConfig, with credentials as plain strings (before pulumi.secret). */
export type PlainConfig = Omit<StackConfig, "cloudflare" | "pi" | "ghcr"> & {
  cloudflare: Omit<StackConfig["cloudflare"], "apiToken"> & { apiToken: string };
  pi: Omit<StackConfig["pi"], "sshKey"> & { sshKey: string };
  ghcr: Omit<StackConfig["ghcr"], "pullToken" | "pushToken"> & {
    pullToken: string;
    pushToken: string;
  };
};

/**
 * Keys pasted through some UIs arrive with literal `\n`s, and 1Password
 * drops the final newline; OpenSSH-style parsers want real line breaks.
 */
export function normalizeKey(key: string): string {
  const k = key.includes("\n") ? key : key.replaceAll(String.raw`\n`, "\n");
  return `${k.trim()}\n`;
}

/**
 * Build the configuration from the environment, refusing any setting still
 * in stack config (`project:key` or a retired provider key). Pure, so it can
 * be tested without a Pulumi engine.
 */
export function resolveConfig(input: {
  project: string;
  config: Record<string, string>;
  env: Record<string, string | undefined>;
}): PlainConfig {
  const { project, env } = input;
  const stale = retiredKeys(Object.keys(input.config), project);
  if (stale.length > 0)
    throw new Error(
      `Stack config still sets ${stale.join(", ")}. Every setting now comes from 1Password ` +
        "through environment variables (see infra/op.env). Remove them with `pulumi config rm <key>`.",
    );

  const missing = (Object.keys(ENV) as EnvName[]).filter((n) => !env[n]?.trim());
  if (missing.length > 0)
    throw new Error(
      `Missing environment variable${missing.length === 1 ? "" : "s"}: ` +
        `${missing.map((n) => `${n} (${ENV[n]})`).join("; ")}. ` +
        "Run Pulumi through 1Password: `vp run deploy` or `op run --env-file=op.env -- pulumi …` in infra/.",
    );
  const required = (n: EnvName) => env[n]!.trim();
  const optional = (n: OptionalEnvName) => env[n]?.trim() || OPTIONAL_ENV[n];
  const integer = (n: OptionalEnvName, min: number, max = Number.MAX_SAFE_INTEGER): number => {
    const raw = optional(n);
    const v = Number(raw);
    if (!Number.isInteger(v) || v < min || v > max)
      throw new Error(`${n}="${raw}" is invalid: an integer from ${min} to ${max}`);
    return v;
  };
  const dedicated = required("PI_DEDICATED").toLowerCase();
  if (dedicated !== "true" && dedicated !== "false")
    throw new Error(`PI_DEDICATED="${dedicated}" is invalid: true or false`);

  const repo = check(
    "GHCR_REPO",
    required("GHCR_REPO").toLowerCase(),
    /^ghcr\.io\/[a-z0-9-]+\/[a-z0-9._-]+$/,
    "ghcr.io/<owner>/<name>",
  );
  return {
    cloudflare: {
      apiToken: required("CLOUDFLARE_API_TOKEN"),
      accountId: check(
        "CLOUDFLARE_ACCOUNT_ID",
        required("CLOUDFLARE_ACCOUNT_ID").toLowerCase(),
        HEX32,
        "32 hex characters",
      ),
      zoneId: check(
        "CLOUDFLARE_ZONE_ID",
        required("CLOUDFLARE_ZONE_ID").toLowerCase(),
        HEX32,
        "32 hex characters",
      ),
    },
    pluginKeyGeneration: integer("PLUGIN_KEY_GENERATION", 1),
    hostname: check(
      "APP_HOSTNAME",
      required("APP_HOSTNAME").toLowerCase(),
      HOSTNAME,
      "a DNS name like feeds.example.com",
    ),
    pi: {
      host: check("PI_HOST", required("PI_HOST"), HOST, "a host name or IP address"),
      user: check("PI_USER", required("PI_USER"), /^[a-z_][a-z0-9_-]*$/, "a Linux user name"),
      sshKey: normalizeKey(required("PI_SSH_KEY")),
      port: integer("PI_PORT", 1, 65_535),
      lanCidr: check(
        "PI_LAN_CIDR",
        required("PI_LAN_CIDR"),
        CIDR,
        "an IPv4 CIDR like 192.168.1.0/24",
      ),
      dedicated: dedicated === "true",
    },
    ghcr: {
      repo,
      username: optional("GHCR_USERNAME") || repo.split("/")[1],
      pullToken: required("GHCR_PULL_TOKEN"),
      pushToken: required("GHCR_PUSH_TOKEN"),
    },
  };
}

export function loadConfig(): StackConfig {
  const plain = resolveConfig({
    project: pulumi.getProject(),
    config: pulumi.runtime.allConfig(),
    env: process.env,
  });
  // Every credential is a secret Output from here on, so state and previews mask it.
  return {
    ...plain,
    cloudflare: { ...plain.cloudflare, apiToken: pulumi.secret(plain.cloudflare.apiToken) },
    pi: { ...plain.pi, sshKey: pulumi.secret(plain.pi.sshKey) },
    ghcr: {
      ...plain.ghcr,
      pullToken: pulumi.secret(plain.ghcr.pullToken),
      pushToken: pulumi.secret(plain.ghcr.pushToken),
    },
  };
}
