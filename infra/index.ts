// Pulumi program for feeds-to-epubs. Never shipped in the image.
import { loadConfig } from "./config.ts";

const config = loadConfig();

export const hostname = config.hostname;
