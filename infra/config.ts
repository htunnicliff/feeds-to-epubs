import * as pulumi from "@pulumi/pulumi";
import { ENV, type EnvName, RETIRED_KEYS } from "./env.ts";

export { ENV, RETIRED_KEYS };

/**
 * Typed stack configuration. Plain settings come from the committed
 * `Pulumi.prod.yaml`; credentials and the identifiers kept out of the
 * public repo come from environment variables (see ENV and op.env), never
 * from stack config, so nothing secret is ever written to git (#49).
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
 * Build the configuration from stack config (`project` keys without their
 * namespace, other namespaces as `ns:key`) and the environment. Pure, so it
 * can be tested without a Pulumi engine.
 */
export function resolveConfig(input: {
  project: string;
  config: Record<string, string>;
  env: Record<string, string | undefined>;
}): PlainConfig {
  const { project, env } = input;
  // Accept either `project:key` or `key` for the project's own keys.
  const config: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.config))
    config[k.startsWith(`${project}:`) ? k.slice(project.length + 1) : k] = v;

  const stale = Object.keys(RETIRED_KEYS).filter((k) => k in config);
  if (stale.length > 0)
    throw new Error(
      `Stack config still sets ${stale.join(", ")}. These now come from environment variables ` +
        `(${stale.map((k) => RETIRED_KEYS[k]).join(", ")}). Remove them with ` +
        `\`pulumi config rm <key>\` (namespace "${project}:" for the project's own keys).`,
    );

  const missing = (Object.keys(ENV) as EnvName[]).filter((n) => !env[n]?.trim());
  if (missing.length > 0)
    throw new Error(
      `Missing environment variable${missing.length === 1 ? "" : "s"}: ` +
        `${missing.map((n) => `${n} (${ENV[n]})`).join("; ")}. ` +
        "Run Pulumi through 1Password: `vp run deploy` or `op run --env-file=op.env -- pulumi …` in infra/.",
    );
  const fromEnv = (n: EnvName) => env[n]!.trim();

  const require = (key: string): string => {
    const v = config[key];
    if (v === undefined || v === "")
      throw new Error(`Missing stack config "${key}": pulumi config set ${key} <value>`);
    return v;
  };
  const integer = (key: string, fallback: number, min: number): number => {
    const raw = config[key];
    if (raw === undefined) return fallback;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min)
      throw new Error(`Config ${key}=${raw} must be an integer of at least ${min}`);
    return n;
  };
  const boolean = (key: string, fallback: boolean): boolean => {
    const raw = config[key];
    if (raw === undefined) return fallback;
    if (raw !== "true" && raw !== "false")
      throw new Error(`Config ${key}=${raw} must be true or false`);
    return raw === "true";
  };

  const repo = check(
    "Config ghcr.repo",
    require("ghcr.repo").toLowerCase(),
    /^ghcr\.io\/[a-z0-9-]+\/[a-z0-9._-]+$/,
    "ghcr.io/<owner>/<name>",
  );
  return {
    cloudflare: {
      apiToken: fromEnv("CLOUDFLARE_API_TOKEN"),
      accountId: check(
        "CLOUDFLARE_ACCOUNT_ID",
        fromEnv("CLOUDFLARE_ACCOUNT_ID").toLowerCase(),
        HEX32,
        "32 hex characters",
      ),
      zoneId: check(
        "CLOUDFLARE_ZONE_ID",
        fromEnv("CLOUDFLARE_ZONE_ID").toLowerCase(),
        HEX32,
        "32 hex characters",
      ),
    },
    pluginKeyGeneration: integer("pluginKeyGeneration", 1, 1),
    hostname: check(
      "Config hostname",
      require("hostname").toLowerCase(),
      HOSTNAME,
      "a DNS name like feeds.example.com",
    ),
    pi: {
      host: check("PI_HOST", fromEnv("PI_HOST"), HOST, "a host name or IP address"),
      user: config["pi.user"] ?? "pi",
      sshKey: normalizeKey(fromEnv("PI_SSH_KEY")),
      port: integer("pi.port", 22, 1),
      lanCidr: check(
        "Config pi.lanCidr",
        config["pi.lanCidr"] ?? "192.168.0.0/16",
        CIDR,
        "an IPv4 CIDR like 192.168.1.0/24",
      ),
      dedicated: boolean("pi.dedicated", true),
    },
    ghcr: {
      repo,
      username: config["ghcr.username"] ?? repo.split("/")[1],
      pullToken: fromEnv("GHCR_PULL_TOKEN"),
      pushToken: fromEnv("GHCR_PUSH_TOKEN"),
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
