import { describe, expect, test } from "vite-plus/test";
import { Router } from "../src/http/router.ts";

const ok = () => new Response("ok");
const first = () => new Response("1");

describe("Router", () => {
  test("matches static and parameter segments", () => {
    const r = new Router().get("/editions/:id/runs/:runId", ok).get("/healthz", ok);
    expect(r.match("GET", "/healthz")).toMatchObject({ params: {} });
    expect(r.match("GET", "/editions/abc/runs/r%201")).toMatchObject({
      params: { id: "abc", runId: "r 1" },
    });
    expect(r.match("GET", "/editions/abc")).toBeNull();
    expect(r.match("GET", "/editions//runs/x")).toBeNull();
  });

  test("reports allowed methods for a known path", () => {
    const r = new Router().get("/a", ok).post("/a", ok);
    expect(r.match("DELETE", "/a")).toEqual({ allowed: ["GET", "POST"] });
  });

  test("HEAD falls back to GET", () => {
    const r = new Router().get("/a", ok);
    expect(r.match("HEAD", "/a")).toHaveProperty("handler");
  });

  test("wildcard captures the rest of the path", () => {
    const r = new Router().get("/assets/*", ok);
    expect(r.match("GET", "/assets/app-1.js")).toMatchObject({ params: { "*": "app-1.js" } });
    expect(r.match("GET", "/assets/a/b")).toMatchObject({ params: { "*": "a/b" } });
  });

  test("first registered route wins", () => {
    const r = new Router().get("/x/new", first).get("/x/:id", ok);
    const m = r.match("GET", "/x/new");
    expect(m && "handler" in m && m.handler).toBe(first);
  });

  test("malformed percent-encoding does not match", () => {
    const r = new Router().get("/x/:id", ok);
    expect(r.match("GET", "/x/%E0%A4%A")).toBeNull();
  });
});
