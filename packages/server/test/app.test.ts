import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { createApp } from "../src/app.ts";
import { readForm, readJson, readText } from "../src/http/body.ts";
import { createNodeServer } from "../src/http/node-adapter.ts";
import { createLogger, silentLogger } from "../src/log.ts";
import { staticAssets } from "../src/web/assets.ts";
import { makeTestApp as makeApp, publicUrl, SECRET } from "./helpers.ts";

describe("health", () => {
  test("GET /healthz is 200 when the database answers", async () => {
    const { app } = await makeApp();
    const res = await app.fetch(new Request("https://feeds.example.com/healthz"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
  });

  test("GET /healthz is 503 when the database is closed", async () => {
    const { app, db } = await makeApp();
    db.close();
    const res = await app.fetch(new Request("https://feeds.example.com/healthz"));
    expect(res.status).toBe(503);
  });
});

describe("responses", () => {
  test("carry default security headers", async () => {
    const { app } = await makeApp();
    const res = await app.fetch(new Request("https://feeds.example.com/healthz"));
    expect(res.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("referrer-policy")).toBe("same-origin");
    expect(res.headers.get("strict-transport-security")).toMatch(/max-age=/);
  });

  test("404 and 405", async () => {
    const { app } = await makeApp();
    expect((await app.fetch(new Request("https://feeds.example.com/nope"))).status).toBe(404);
    const res = await app.fetch(
      new Request("https://feeds.example.com/healthz", { method: "POST" }),
    );
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("GET");
  });

  test("handler errors become 500 without leaking details", async () => {
    const lines: string[] = [];
    const { db, auth, registry, secrets, dataDir } = await makeApp();
    const app = createApp({
      registry,
      secrets,
      db,
      auth,
      log: createLogger({ write: (l) => lines.push(l) }),
      publicUrl,
      linkSecret: SECRET,
      assets: staticAssets(),
      dataDir,
    });
    app.router.get("/boom", () => {
      throw new Error("secret detail");
    });
    const res = await app.fetch(new Request("https://feeds.example.com/boom"));
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain("secret detail");
    expect(lines.some((l) => JSON.parse(l).msg === "request failed")).toBe(true);
  });
});

describe("body helpers", () => {
  test("readText enforces the limit", async () => {
    const req = new Request("https://x/", { method: "POST", body: "x".repeat(20) });
    await expect(readText(req, 10)).rejects.toMatchObject({ status: 413 });
  });

  test("readJson requires the JSON content type", async () => {
    await expect(
      readJson(new Request("https://x/", { method: "POST", body: "{}" })),
    ).rejects.toMatchObject({ status: 415 });
    const req = new Request("https://x/", {
      method: "POST",
      body: '{"a":1}',
      headers: { "content-type": "application/json" },
    });
    expect(await readJson(req)).toEqual({ a: 1 });
  });

  test("readForm collects repeated keys", async () => {
    const req = new Request("https://x/", {
      method: "POST",
      body: "a=1&b=2&b=3",
      headers: { "content-type": "application/x-www-form-urlencoded" },
    });
    expect(await readForm(req)).toEqual({ a: "1", b: ["2", "3"] });
  });
});

describe("node server", async () => {
  const { app } = await makeApp();
  app.router.post("/echo", async ({ req, info }) => new Response(`${info.ip}:${await req.text()}`));
  const server = createNodeServer({
    handler: app.fetch,
    publicUrl,
    trustCfConnectingIp: true,
    maxBodyBytes: 64,
    log: silentLogger,
  });
  let base = "";
  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  test("serves health over HTTP", async () => {
    const res = await fetch(`${base}/healthz`);
    expect(res.status).toBe(200);
  });

  test("uses CF-Connecting-IP when trusted", async () => {
    const res = await fetch(`${base}/echo`, {
      method: "POST",
      body: "hi",
      headers: { "cf-connecting-ip": "203.0.113.9", origin: publicUrl.origin },
    });
    expect(await res.text()).toBe("203.0.113.9:hi");
  });

  test("rejects bodies over the limit with 413", async () => {
    const res = await fetch(`${base}/echo`, { method: "POST", body: "x".repeat(100) });
    expect(res.status).toBe(413);
  });
});
