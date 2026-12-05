import * as pulumi from "@pulumi/pulumi";

/** Typed stack configuration. Set values with `pulumi config set [--secret]`. */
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
    /** write:packages token used to push from this machine */
    pushToken: pulumi.Output<string>;
  };
}

const HOSTNAME = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const CIDR = /^\d{1,3}(?:\.\d{1,3}){3}\/\d{1,2}$/;

function check(name: string, value: string, re: RegExp, hint: string): string {
  if (!re.test(value)) throw new Error(`Config ${name}="${value}" is invalid: ${hint}`);
  return value;
}

export function loadConfig(): StackConfig {
  const cf = new pulumi.Config("cloudflare");
  const app = new pulumi.Config();
  const repo = app.require("ghcr.repo");
  return {
    cloudflare: {
      apiToken: cf.requireSecret("apiToken"),
      accountId: check(
        "accountId",
        app.require("accountId"),
        /^[0-9a-f]{32}$/,
        "32 hex characters",
      ),
      zoneId: check("zoneId", app.require("zoneId"), /^[0-9a-f]{32}$/, "32 hex characters"),
    },
    pluginKeyGeneration: (() => {
      const gen = app.getNumber("pluginKeyGeneration") ?? 1;
      if (!Number.isInteger(gen) || gen < 1)
        throw new Error(`Config pluginKeyGeneration=${gen} must be a positive integer`);
      return gen;
    })(),
    hostname: check(
      "hostname",
      app.require("hostname").toLowerCase(),
      HOSTNAME,
      "a DNS name like feeds.example.com",
    ),
    pi: {
      host: app.require("pi.host"),
      user: app.get("pi.user") ?? "pi",
      sshKey: app.requireSecret("pi.sshKey"),
      port: app.getNumber("pi.port") ?? 22,
      lanCidr: check(
        "pi.lanCidr",
        app.get("pi.lanCidr") ?? "192.168.0.0/16",
        CIDR,
        "an IPv4 CIDR like 192.168.1.0/24",
      ),
      dedicated: app.getBoolean("pi.dedicated") ?? true,
    },
    ghcr: {
      repo: check(
        "ghcr.repo",
        repo.toLowerCase(),
        /^ghcr\.io\/[a-z0-9-]+\/[a-z0-9._-]+$/,
        "ghcr.io/<owner>/<name>",
      ),
      username: app.get("ghcr.username") ?? repo.split("/")[1],
      pullToken: app.requireSecret("ghcr.pullToken"),
      pushToken: app.requireSecret("ghcr.pushToken"),
    },
  };
}
