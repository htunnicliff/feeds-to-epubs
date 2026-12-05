import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import { normalizeKey, resolveConfig } from "../config.ts";
import { stackFileProblems } from "../env.ts";

const KEY = "-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----";

const env = {
  CLOUDFLARE_API_TOKEN: "cf-token",
  CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789ABCDEF",
  CLOUDFLARE_ZONE_ID: "fedcba9876543210fedcba9876543210",
  PI_HOST: "pi.tail1234.ts.net",
  PI_SSH_KEY: KEY,
  GHCR_PULL_TOKEN: "pull",
  GHCR_PUSH_TOKEN: "push",
};

const config = {
  "feeds-to-epubs:hostname": "Feeds.Example.com",
  "feeds-to-epubs:pi.user": "admin",
  "feeds-to-epubs:pi.lanCidr": "100.64.0.0/10",
  "feeds-to-epubs:pi.dedicated": "false",
  "feeds-to-epubs:ghcr.repo": "ghcr.io/Owner/feeds-to-epubs",
};

const resolve = (
  over: { config?: Record<string, string>; env?: Record<string, string | undefined> } = {},
) =>
  resolveConfig({
    project: "feeds-to-epubs",
    config: { ...config, ...over.config },
    env: { ...env, ...over.env },
  });

describe("resolveConfig", () => {
  it("combines stack settings with credentials from the environment", () => {
    expect(resolve()).toEqual({
      cloudflare: {
        apiToken: "cf-token",
        accountId: "0123456789abcdef0123456789abcdef",
        zoneId: "fedcba9876543210fedcba9876543210",
      },
      hostname: "feeds.example.com",
      pluginKeyGeneration: 1,
      pi: {
        host: "pi.tail1234.ts.net",
        user: "admin",
        sshKey: `${KEY}\n`,
        port: 22,
        lanCidr: "100.64.0.0/10",
        dedicated: false,
      },
      ghcr: {
        repo: "ghcr.io/owner/feeds-to-epubs",
        username: "owner",
        pullToken: "pull",
        pushToken: "push",
      },
    });
  });

  it("names every missing variable and points to op run", () => {
    expect(() => resolve({ env: { PI_HOST: undefined, GHCR_PUSH_TOKEN: "  " } })).toThrow(
      /Missing environment variables: PI_HOST \(.*\); GHCR_PUSH_TOKEN \(.*\)\. Run Pulumi through 1Password: `vp run deploy`/,
    );
  });

  it("refuses to run while a retired key is still in stack config", () => {
    for (const key of [
      "cloudflare:apiToken",
      "feeds-to-epubs:accountId",
      "feeds-to-epubs:zoneId",
      "feeds-to-epubs:pi.host",
      "feeds-to-epubs:pi.sshKey",
      "feeds-to-epubs:ghcr.pullToken",
      "feeds-to-epubs:ghcr.pushToken",
    ]) {
      expect(() => resolve({ config: { [key]: "stale" } })).toThrow(
        new RegExp(
          `still sets ${key.replace("feeds-to-epubs:", "").replaceAll(".", "\\.")}\\b.*pulumi config rm`,
        ),
      );
    }
  });

  it("validates identifiers and settings", () => {
    expect(() => resolve({ env: { CLOUDFLARE_ZONE_ID: "example.com" } })).toThrow(
      /CLOUDFLARE_ZONE_ID="example.com" is invalid: 32 hex/,
    );
    expect(() => resolve({ env: { PI_HOST: "pi; rm -rf /" } })).toThrow(/PI_HOST=.* is invalid/);
    expect(() => resolve({ config: { "feeds-to-epubs:hostname": "" } })).toThrow(
      /Missing stack config "hostname"/,
    );
    expect(() => resolve({ config: { "feeds-to-epubs:pi.dedicated": "yes" } })).toThrow(
      /pi\.dedicated=yes must be true or false/,
    );
    expect(() => resolve({ config: { "feeds-to-epubs:pluginKeyGeneration": "0" } })).toThrow(
      /pluginKeyGeneration=0 must be an integer of at least 1/,
    );
    expect(resolve({ env: { PI_HOST: "100.101.102.103" } }).pi.host).toBe("100.101.102.103");
  });
});

describe("normalizeKey", () => {
  it("restores escaped newlines and the final newline", () => {
    expect(normalizeKey(KEY.replaceAll("\n", String.raw`\n`))).toBe(`${KEY}\n`);
    expect(normalizeKey(`${KEY}\n\n`)).toBe(`${KEY}\n`);
  });
});

describe("committed stack files", () => {
  it("prod holds no secrets or private identifiers", () => {
    const text = readFileSync(new URL("../Pulumi.prod.yaml", import.meta.url), "utf8");
    expect(stackFileProblems(text)).toEqual([]);
  });

  it("flags secure values and retired keys", () => {
    const text = [
      "config:",
      "  cloudflare:apiToken:",
      "    secure: v1:abc",
      "  feeds-to-epubs:zoneId: 0123",
      "  feeds-to-epubs:pi.host: 10.0.0.2",
      "  feeds-to-epubs:pi.hostname: fine",
    ].join("\n");
    expect(stackFileProblems(text)).toEqual([
      "holds an encrypted (secure:) value",
      "sets cloudflare:apiToken (use the CLOUDFLARE_API_TOKEN environment variable)",
      "sets feeds-to-epubs:zoneId (use the CLOUDFLARE_ZONE_ID environment variable)",
      "sets feeds-to-epubs:pi.host (use the PI_HOST environment variable)",
    ]);
  });
});
