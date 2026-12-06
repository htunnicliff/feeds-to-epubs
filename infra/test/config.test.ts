import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import { normalizeKey, resolveConfig } from "../config.ts";
import { ENV, stackFileProblems } from "../env.ts";

const KEY = "-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----";

const env = {
  CLOUDFLARE_API_TOKEN: "cf-token",
  CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789ABCDEF",
  CLOUDFLARE_ZONE_ID: "fedcba9876543210fedcba9876543210",
  APP_HOSTNAME: "Feeds.Example.com",
  PI_HOST: "pi.tail1234.ts.net",
  PI_USER: "admin",
  PI_SSH_KEY: KEY,
  PI_LAN_CIDR: "100.64.0.0/10",
  PI_DEDICATED: "false",
  GHCR_REPO: "ghcr.io/Owner/feeds-to-epubs",
  GHCR_PULL_TOKEN: "pull",
  GHCR_PUSH_TOKEN: "push",
};

const resolve = (
  over: { config?: Record<string, string>; env?: Record<string, string | undefined> } = {},
) =>
  resolveConfig({
    project: "feeds-to-epubs",
    config: { "cloudflare:accountId": "harmless provider default", ...over.config },
    env: { ...env, ...over.env },
  });

describe("resolveConfig", () => {
  it("reads every setting from the environment", () => {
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

  it("takes the optional settings when given", () => {
    const c = resolve({
      env: {
        PI_PORT: "2222",
        GHCR_USERNAME: "bot",
        PLUGIN_KEY_GENERATION: "3",
        PI_DEDICATED: "TRUE",
      },
    });
    expect(c.pi).toMatchObject({ port: 2222, dedicated: true });
    expect(c.ghcr.username).toBe("bot");
    expect(c.pluginKeyGeneration).toBe(3);
  });

  it("names every missing variable and points to op run", () => {
    expect(() => resolve({ env: { PI_HOST: undefined, GHCR_PUSH_TOKEN: "  " } })).toThrow(
      /Missing environment variables: PI_HOST \(.*\); GHCR_PUSH_TOKEN \(.*\)\. Run Pulumi through 1Password: `vp run deploy`/,
    );
  });

  it("requires an explicit PI_DEDICATED, so a shared Pi is never locked down by default", () => {
    expect(() => resolve({ env: { PI_DEDICATED: undefined } })).toThrow(/PI_DEDICATED/);
    expect(() => resolve({ env: { PI_DEDICATED: "no" } })).toThrow(/PI_DEDICATED="no" is invalid/);
  });

  it("refuses to run while stack config still holds a setting", () => {
    for (const key of [
      "cloudflare:apiToken",
      "feeds-to-epubs:accountId",
      "feeds-to-epubs:hostname",
      "feeds-to-epubs:pi.dedicated",
      "feeds-to-epubs:pluginKeyGeneration",
    ]) {
      expect(() => resolve({ config: { [key]: "stale" } })).toThrow(
        new RegExp(`still sets ${key.replaceAll(".", "\\.")}\\..*pulumi config rm`),
      );
    }
  });

  it("validates identifiers and settings", () => {
    expect(() => resolve({ env: { CLOUDFLARE_ZONE_ID: "example.com" } })).toThrow(
      /CLOUDFLARE_ZONE_ID="example.com" is invalid: 32 hex/,
    );
    expect(() => resolve({ env: { PI_HOST: "pi; rm -rf /" } })).toThrow(/PI_HOST=.* is invalid/);
    expect(() => resolve({ env: { APP_HOSTNAME: "localhost" } })).toThrow(/APP_HOSTNAME/);
    expect(() => resolve({ env: { PI_USER: "admin; id" } })).toThrow(/PI_USER=.* is invalid/);
    expect(() => resolve({ env: { PI_LAN_CIDR: "everyone" } })).toThrow(/PI_LAN_CIDR/);
    expect(() => resolve({ env: { PI_PORT: "70000" } })).toThrow(/PI_PORT="70000" is invalid/);
    expect(() => resolve({ env: { PLUGIN_KEY_GENERATION: "0" } })).toThrow(
      /PLUGIN_KEY_GENERATION="0" is invalid/,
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
  it("prod holds no settings or secrets", () => {
    const text = readFileSync(new URL("../Pulumi.prod.yaml", import.meta.url), "utf8");
    expect(stackFileProblems(text)).toEqual([]);
  });

  it("flags secure values and any setting", () => {
    const text = [
      "encryptionsalt: v1:abc",
      "config:",
      "  cloudflare:apiToken:",
      "    secure: v1:abc",
      "  feeds-to-epubs:hostname: feeds.example.com",
      "  aws:region: harmless",
    ].join("\n");
    expect(stackFileProblems(text)).toEqual([
      "holds an encrypted (secure:) value",
      "sets cloudflare:apiToken (settings come from 1Password via environment variables)",
      "sets feeds-to-epubs:hostname (settings come from 1Password via environment variables)",
    ]);
  });
});

describe("1Password references", () => {
  const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
  const refs = (text: string, re: RegExp) =>
    Object.fromEntries([...text.matchAll(re)].map((m) => [m[1], m[2]]));
  const local = refs(read("../op.env"), /^([A-Z_]+)="(op:\/\/[^"]+)"$/gm);
  const ci = refs(read("../../.github/workflows/ci.yml"), /^\s+([A-Z_]+): (op:\/\/\S.*)$/gm);
  const pulumiEnv = [
    "PULUMI_BACKEND_URL",
    "PULUMI_CONFIG_PASSPHRASE",
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
  ];

  it("op.env and the CI deploy job cover every required variable", () => {
    for (const name of [...Object.keys(ENV), ...pulumiEnv]) {
      expect(local[name], `op.env ${name}`).toBeDefined();
      expect(ci[name], `ci.yml ${name}`).toBeDefined();
    }
  });

  it("CI reads the same items as local deploys, apart from the SSH key", () => {
    for (const [name, ref] of Object.entries(local))
      if (name !== "PI_SSH_KEY") expect(ci[name], name).toBe(ref);
  });
});
