import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "vite-plus/test";
import { loadConfig as load, readSecret } from "../src/config.ts";

const SECRET = {
  BETTER_AUTH_SECRET: "x".repeat(40),
  PLUGIN_MASTER_KEY: "ab".repeat(32),
  SECRETS_DIR: "/nonexistent",
};
const loadConfig = (env: NodeJS.ProcessEnv) => load({ ...SECRET, ...env });

describe("config", () => {
  test("defaults", () => {
    const c = loadConfig({});
    expect(c.publicUrl.origin).toBe("http://localhost:3000");
    expect(c.port).toBe(3000);
    expect(c.dataDir).toBe("/data");
  });

  test("requires a long enough BETTER_AUTH_SECRET", () => {
    expect(() => load({ SECRETS_DIR: "/nonexistent" })).toThrow(/BETTER_AUTH_SECRET/);
    expect(() => load({ ...SECRET, BETTER_AUTH_SECRET: "short" })).toThrow(/BETTER_AUTH_SECRET/);
  });

  test("requires https for non-local hosts", () => {
    expect(() => loadConfig({ PUBLIC_URL: "http://feeds.example.com" })).toThrow(/https/);
    expect(loadConfig({ PUBLIC_URL: "https://feeds.example.com/path" }).publicUrl.toString()).toBe(
      "https://feeds.example.com/",
    );
  });

  test("reads secrets from NAME_FILE, then the secrets dir, then env", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "sec-"));
    writeFileSync(path.join(dir, "file"), "from-file\n");
    writeFileSync(path.join(dir, "my_secret"), "from-dir");
    expect(readSecret("MY_SECRET", { MY_SECRET_FILE: path.join(dir, "file") })).toBe("from-file");
    expect(readSecret("MY_SECRET", { SECRETS_DIR: dir })).toBe("from-dir");
    expect(readSecret("MY_SECRET", { SECRETS_DIR: "/nonexistent", MY_SECRET: "from-env" })).toBe(
      "from-env",
    );
  });
});

describe("plugin master key", () => {
  test("is required", () => {
    expect(() => load({ ...SECRET, PLUGIN_MASTER_KEY: undefined })).toThrow(/PLUGIN_MASTER_KEY/);
  });

  test("reads a keyring: current first, then previous keys", () => {
    const b64 = Buffer.alloc(32, 7).toString("base64");
    const config = load({ ...SECRET, PLUGIN_MASTER_KEY: `${"cd".repeat(32)}\n${b64}\n` });
    expect(config.pluginKeys.map((k) => k[0])).toEqual([0xcd, 7]);
    expect(() => load({ ...SECRET, PLUGIN_MASTER_KEY: "abcd" })).toThrow(/32-byte/);
  });
});
