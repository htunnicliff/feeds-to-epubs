// Pulumi program for feeds-to-epubs. Never shipped in the image.
import { loadConfig } from "./config.ts";
import { createSecrets } from "./secrets.ts";

const config = loadConfig();
const secrets = createSecrets();

export const hostname = config.hostname;
// Names only; values stay secret.
export const appSecrets = Object.keys(secrets);
