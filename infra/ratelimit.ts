/**
 * Cloudflare rate limiting for the sign-in and invite endpoints (#46). Kept
 * free of Pulumi imports so tests can check it.
 *
 * Written to work on the Free plan: one rule, the path field only, `contains`
 * (Free rejects `starts_with`, `matches` and `http.host` in these rules),
 * counted per IP (`cf.colo.id` is mandatory), 10-second period and timeout.
 * The rule therefore covers these paths on every host in the zone.
 */
export const RATE_LIMITED_PATHS = ["/api/auth/", "/invite/"] as const;

export const rateLimitRule = {
  description: "feeds-to-epubs: sign-in and invite endpoints (managed by Pulumi)",
  expression: `(${RATE_LIMITED_PATHS.map((p) => `http.request.uri.path contains "${p}"`).join(" or ")})`,
  action: "block",
  enabled: true,
  ratelimit: {
    characteristics: ["ip.src", "cf.colo.id"],
    period: 10,
    // A passkey sign-in or invite takes about four requests, so 20 in ten
    // seconds leaves room for retries and a few people behind one address.
    requestsPerPeriod: 20,
    mitigationTimeout: 10,
  },
};
