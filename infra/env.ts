/**
 * What the Pulumi program reads from the environment rather than stack config
 * (#49). Kept free of Pulumi imports so scripts and tests can use it.
 */

/** Environment variables the program reads, and what each one is. */
export const ENV = {
  CLOUDFLARE_API_TOKEN: "Cloudflare API token (Tunnel, DNS and WAF edit)",
  CLOUDFLARE_ACCOUNT_ID: "Cloudflare account id",
  CLOUDFLARE_ZONE_ID: "Cloudflare zone id of the app's hostname",
  PI_HOST: "the Pi's address (Tailscale name or IP)",
  PI_SSH_KEY: "private SSH key for the Pi user",
  GHCR_PULL_TOKEN: "GHCR token with read:packages (stored on the Pi)",
  GHCR_PUSH_TOKEN: "GHCR token with write:packages (pushes the image)",
} as const;
export type EnvName = keyof typeof ENV;

/**
 * Stack config keys that used to hold these values. If one is still set, a
 * stale value could be mistaken for the real one, so the program refuses to
 * run until it's removed. Keys without a namespace belong to the project.
 */
export const RETIRED_KEYS: Record<string, EnvName> = {
  "cloudflare:apiToken": "CLOUDFLARE_API_TOKEN",
  accountId: "CLOUDFLARE_ACCOUNT_ID",
  zoneId: "CLOUDFLARE_ZONE_ID",
  "pi.host": "PI_HOST",
  "pi.sshKey": "PI_SSH_KEY",
  "ghcr.pullToken": "GHCR_PULL_TOKEN",
  "ghcr.pushToken": "GHCR_PUSH_TOKEN",
};

/**
 * Problems with a committed stack file's text: encrypted secrets or any
 * retired key. Returns one message per problem.
 */
export function stackFileProblems(text: string, project = "feeds-to-epubs"): string[] {
  const problems: string[] = [];
  if (/^\s+secure:/m.test(text)) problems.push("holds an encrypted (secure:) value");
  for (const [key, env] of Object.entries(RETIRED_KEYS)) {
    const full = key.includes(":") ? key : `${project}:${key}`;
    const re = new RegExp(`^\\s*${full.replaceAll(".", "\\.")}\\s*:`, "m");
    if (re.test(text)) problems.push(`sets ${full} (use the ${env} environment variable)`);
  }
  return problems;
}
