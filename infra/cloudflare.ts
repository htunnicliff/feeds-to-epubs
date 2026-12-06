import * as cloudflare from "@pulumi/cloudflare";
import * as pulumi from "@pulumi/pulumi";
import type { StackConfig } from "./config.ts";
import { rateLimitRule } from "./ratelimit.ts";

export interface Tunnel {
  provider: cloudflare.Provider;
  tunnelId: pulumi.Output<string>;
  /** Connector token for cloudflared. Secret; never exported in plaintext. */
  token: pulumi.Output<string>;
}

/**
 * A remotely managed tunnel (config lives in Cloudflare, not on the Pi), its
 * ingress rules, the proxied CNAME and a rate limit on the sign-in and invite
 * endpoints (#46). Cloudflare Access is not used (#3).
 */
export function createTunnel(config: StackConfig, tunnelSecret: pulumi.Output<string>): Tunnel {
  const provider = new cloudflare.Provider("cloudflare", { apiToken: config.cloudflare.apiToken });
  const opts = { provider };
  const accountId = config.cloudflare.accountId;

  const tunnel = new cloudflare.ZeroTrustTunnelCloudflared(
    "tunnel",
    {
      accountId,
      name: `feeds-to-epubs-${pulumi.getStack()}`,
      configSrc: "cloudflare",
      tunnelSecret,
    },
    { ...opts, additionalSecretOutputs: ["tunnelSecret"] },
  );

  new cloudflare.ZeroTrustTunnelCloudflaredConfig(
    "tunnel-config",
    {
      accountId,
      tunnelId: tunnel.id,
      config: {
        ingresses: [
          // `app` is the compose service name on the Pi's internal network.
          { hostname: config.hostname, service: "http://app:3000" },
          { service: "http_status:404" },
        ],
      },
    },
    opts,
  );

  new cloudflare.DnsRecord(
    "app-cname",
    {
      zoneId: config.cloudflare.zoneId,
      name: config.hostname,
      type: "CNAME",
      content: pulumi.interpolate`${tunnel.id}.cfargotunnel.com`,
      proxied: true,
      ttl: 1, // automatic (required for proxied records)
      comment: "feeds-to-epubs tunnel (managed by Pulumi)",
    },
    opts,
  );

  // The zone's entry point ruleset for rate limiting: a zone has only one per
  // phase, so this owns every rate limiting rule in the zone.
  new cloudflare.Ruleset(
    "rate-limit",
    {
      zoneId: config.cloudflare.zoneId,
      kind: "zone",
      phase: "http_ratelimit",
      name: "feeds-to-epubs rate limits",
      description: "Managed by Pulumi (infra/ratelimit.ts)",
      rules: [rateLimitRule],
    },
    opts,
  );

  const token = cloudflare.getZeroTrustTunnelCloudflaredTokenOutput(
    { accountId, tunnelId: tunnel.id },
    opts,
  ).token;
  return { provider, tunnelId: tunnel.id, token: pulumi.secret(token) };
}
