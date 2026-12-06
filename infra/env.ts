/**
 * Every deploy setting comes from environment variables, filled from
 * 1Password by `op run` locally and by load-secrets-action in CI (#49). The
 * stack file keeps only the passphrase salt. Kept free of Pulumi imports so
 * scripts and tests can use it.
 */

/** Required variables, and what each one is. */
export const ENV = {
  CLOUDFLARE_API_TOKEN: "Cloudflare API token (Tunnel, DNS and WAF edit)",
  CLOUDFLARE_ACCOUNT_ID: "Cloudflare account id",
  CLOUDFLARE_ZONE_ID: "Cloudflare zone id of the app's hostname",
  APP_HOSTNAME: "public hostname of the app, e.g. feeds.example.com",
  PI_HOST: "the Pi's address (Tailscale name or IP)",
  PI_USER: "the user Pulumi logs in as on the Pi",
  PI_SSH_KEY: "private SSH key for PI_USER",
  PI_LAN_CIDR: "IPv4 CIDR allowed to SSH when the Pi is dedicated, e.g. 192.168.1.0/24",
  PI_DEDICATED:
    '"true" if the Pi runs only this app (bootstrap manages ufw, daemon.json and sshd), else "false"',
  GHCR_REPO: "image repository, ghcr.io/<owner>/<name>",
  GHCR_PULL_TOKEN: "GHCR token with read:packages (stored on the Pi)",
  GHCR_PUSH_TOKEN: "GHCR token with write:packages (pushes the image)",
} as const;
export type EnvName = keyof typeof ENV;

/** Optional variables, and their defaults. */
export const OPTIONAL_ENV = {
  PI_PORT: "22",
  /** Defaults to the owner in GHCR_REPO. */
  GHCR_USERNAME: "",
  /** Bump by one to rotate PLUGIN_MASTER_KEY (see README). */
  PLUGIN_KEY_GENERATION: "1",
} as const;
export type OptionalEnvName = keyof typeof OPTIONAL_ENV;

/** Stack config keys outside the project's namespace that used to hold settings. */
const RETIRED_FOREIGN_KEYS = ["cloudflare:apiToken"];

/**
 * Stack config keys that must not be set: everything in the project's own
 * namespace, plus the old provider token. A stale value could be mistaken
 * for the real one, so the program refuses to run until they're removed.
 */
export function retiredKeys(keys: string[], project: string): string[] {
  return keys.filter((k) => k.startsWith(`${project}:`) || RETIRED_FOREIGN_KEYS.includes(k));
}

/**
 * Problems with a committed stack file's text: encrypted secrets or any
 * setting. Returns one message per problem.
 */
export function stackFileProblems(text: string, project = "feeds-to-epubs"): string[] {
  const problems: string[] = [];
  if (/^\s+secure:/m.test(text)) problems.push("holds an encrypted (secure:) value");
  const keys = [...text.matchAll(/^\s+([\w.-]+:[\w.-]+)\s*:/gm)].map((m) => m[1]);
  for (const key of retiredKeys(keys, project))
    problems.push(`sets ${key} (settings come from 1Password via environment variables)`);
  return problems;
}
