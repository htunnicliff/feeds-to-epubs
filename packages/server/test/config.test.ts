import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "vite-plus/test";
import { loadConfig, readSecret } from "../src/config.ts";

describe("config", () => {
  test("defaults", () => {
    const c = loadConfig({});
    expect(c.publicUrl.origin).toBe("http://localhost:3000");
    expect(c.port).toBe(3000);
    expect(c.dataDir).toBe("/data");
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
