// Pulumi program for feeds-to-epubs. Never shipped in the image.
import { createTunnel } from "./cloudflare.ts";
import { loadConfig } from "./config.ts";
import { createSecrets } from "./secrets.ts";

const config = loadConfig();
const secrets = createSecrets();
const tunnel = createTunnel(config, secrets.tunnelSecret);

export const url = `https://${config.hostname}`;
export const tunnelId = tunnel.tunnelId;
// Secret output: `pulumi stack output tunnelToken --show-secrets` if ever needed.
export const tunnelToken = tunnel.token;
