import { describe, expect, it } from "vite-plus/test";
import { rateLimitRule } from "../ratelimit.ts";

describe("rate limit rule (#46)", () => {
  it("matches the sign-in API and invite pages with Free-plan syntax", () => {
    expect(rateLimitRule.expression).toBe(
      '(http.request.uri.path contains "/api/auth/" or http.request.uri.path contains "/invite/")',
    );
    expect(rateLimitRule.expression).not.toMatch(/starts_with|matches|http\.host/);
  });

  it("counts per IP over ten seconds and blocks for ten", () => {
    expect(rateLimitRule.action).toBe("block");
    expect(rateLimitRule.ratelimit).toMatchObject({
      characteristics: ["ip.src", "cf.colo.id"],
      period: 10,
      mitigationTimeout: 10,
    });
    // Leaves room for a normal passkey sign-in (about four requests) and retries.
    expect(rateLimitRule.ratelimit.requestsPerPeriod).toBeGreaterThanOrEqual(15);
  });
});
