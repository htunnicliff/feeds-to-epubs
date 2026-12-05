import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import {
  createGuardedHttp,
  ResponseTooLargeError,
  TooManyRedirectsError,
  UnexpectedContentTypeError,
} from "../src/plugins/http.ts";
import {
  assertUrlAllowed,
  BlockedAddressError,
  embeddedIPv4,
  HostNotAllowedError,
  isHostAllowed,
  isPublicAddress,
  type Resolver,
  resolvePublic,
} from "../src/plugins/netguard.ts";

const loopbackResolver: Resolver = async () => [{ address: "127.0.0.1", family: 4 }];
const mixedResolver: Resolver = async () => [
  { address: "93.184.216.34", family: 4 },
  { address: "10.0.0.5", family: 4 },
];
const splitResolver: Resolver = async (h) => [
  { address: h === "inside.example.com" ? "192.168.1.10" : "93.184.216.34", family: 4 },
];

describe("isPublicAddress", () => {
  test.each([
    "0.0.0.0",
    "10.1.2.3",
    "100.64.0.1",
    "100.127.255.255",
    "127.0.0.1",
    "127.255.255.254",
    "169.254.169.254",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.1",
    "224.0.0.1",
    "255.255.255.255",
    "::",
    "::1",
    "fc00::1",
    "fd12:3456::1",
    "fe80::1",
    "fe80::1%eth0",
    "ff02::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:10.0.0.1",
    "::ffff:a9fe:a9fe",
    "64:ff9b::7f00:1",
    "2002:7f00:1::",
    "2002:c0a8:101::1",
    "::127.0.0.1",
    "not-an-ip",
    "",
  ])("refuses %s", (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });

  test.each([
    "1.1.1.1",
    "8.8.8.8",
    "100.63.255.255",
    "172.32.0.1",
    "2606:4700::1111",
    "::ffff:8.8.8.8",
  ])("allows %s", (address) => {
    expect(isPublicAddress(address)).toBe(true);
  });

  test("embeddedIPv4 extracts mapped, NAT64 and 6to4 forms", () => {
    expect(embeddedIPv4("::ffff:192.168.0.1")).toBe("192.168.0.1");
    expect(embeddedIPv4("64:ff9b::a00:1")).toBe("10.0.0.1");
    expect(embeddedIPv4("2002:a00:1::")).toBe("10.0.0.1");
    expect(embeddedIPv4("2606:4700::1111")).toBeNull();
  });
});

describe("IP literals in URLs", () => {
  // The WHATWG URL parser normalizes these to dotted quads, which we then check.
  test.each([
    "http://2130706433/",
    "http://0x7f000001/",
    "http://0177.0.0.1/",
    "http://0x7f.0.0.1/",
    "http://127.1/",
    "http://017700000001/",
    "http://[::ffff:127.0.0.1]/",
    "http://[0:0:0:0:0:ffff:7f00:1]/",
    "http://[::1]/",
    "http://localhost./",
  ])("%s is refused", async (url) => {
    await expect(resolvePublic(new URL(url).hostname, loopbackResolver)).rejects.toThrow(
      BlockedAddressError,
    );
  });

  test("a name resolving to any private address is refused", async () => {
    await expect(resolvePublic("mixed.example", mixedResolver)).rejects.toThrow(
      BlockedAddressError,
    );
  });
});

describe("host allowlist", () => {
  test("exact names and subdomain wildcards", () => {
    const list = ["example.com", "*.cdn.example.net"];
    expect(isHostAllowed("example.com", list)).toBe(true);
    expect(isHostAllowed("EXAMPLE.com.", list)).toBe(true);
    expect(isHostAllowed("sub.example.com", list)).toBe(false);
    expect(isHostAllowed("img.cdn.example.net", list)).toBe(true);
    expect(isHostAllowed("cdn.example.net", list)).toBe(false);
    expect(isHostAllowed("evilcdn.example.net", list)).toBe(false);
    expect(isHostAllowed("example.com.evil.org", list)).toBe(false);
  });

  test("assertUrlAllowed: https only, no credentials, allowlisted, public", async () => {
    const list = ["example.com", "*.example.com"];
    await expect(
      assertUrlAllowed("https://example.com/x", list, splitResolver),
    ).resolves.toBeUndefined();
    await expect(assertUrlAllowed("http://example.com/x", list, splitResolver)).rejects.toThrow(
      HostNotAllowedError,
    );
    await expect(assertUrlAllowed("https://u:p@example.com/", list, splitResolver)).rejects.toThrow(
      HostNotAllowedError,
    );
    await expect(assertUrlAllowed("https://other.org/", list, splitResolver)).rejects.toThrow(
      HostNotAllowedError,
    );
    await expect(
      assertUrlAllowed("https://inside.example.com/", list, splitResolver),
    ).rejects.toThrow(BlockedAddressError);
  });
});

describe("guarded fetch", () => {
  const seen: { host?: string; authorization?: string; url?: string }[] = [];
  let port = 0;
  const routes: Record<string, (req: IncomingMessage, res: ServerResponse) => void> = {
    "/ok": (_req, res) => res.writeHead(200, { "content-type": "text/html" }).end("<p>hi</p>"),
    "/json": (_req, res) =>
      res.writeHead(200, { "content-type": "application/json" }).end('{"a":1}'),
    "/big": (_req, res) =>
      res.writeHead(200, { "content-type": "text/plain" }).end("x".repeat(5000)),
    "/bomb": (_req, res) =>
      res
        .writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip" })
        .end(gzipSync(Buffer.alloc(1_000_000))),
    "/gzip": (_req, res) =>
      res
        .writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip" })
        .end(gzipSync("compressed")),
    "/slow": (_req, res) => {
      setTimeout(() => res.writeHead(200).end("late"), 2000).unref();
    },
    "/to-private": (_req, res) =>
      res.writeHead(302, { location: `http://private.example:${port}/ok` }).end(),
    "/to-other": (_req, res) =>
      res.writeHead(302, { location: `http://other.example:${port}/ok` }).end(),
    "/to-literal": (_req, res) =>
      res.writeHead(302, { location: `http://127.0.0.1:${port}/ok` }).end(),
    "/to-allowed": (_req, res) =>
      res.writeHead(302, { location: `http://second.example:${port}/ok` }).end(),
    "/loop": (_req, res) => res.writeHead(302, { location: "/loop" }).end(),
    "/to-file": (_req, res) => res.writeHead(302, { location: "file:///etc/passwd" }).end(),
  };
  const server = createServer((req, res) => {
    seen.push({ host: req.headers.host, authorization: req.headers.authorization, url: req.url });
    (routes[req.url ?? ""] ?? ((_q, r: ServerResponse) => r.writeHead(404).end()))(req, res);
  });
  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  /**
   * Test DNS: "*.example" names are served by the local server. The test
   * server is on loopback, so the "public" names bypass the address check
   * through the resolveAddresses hook; everything else uses the real check.
   */
  let resolverCalls = 0;
  const testResolver: Resolver = async (host) => {
    resolverCalls++;
    if (host === "private.example") return [{ address: "10.0.0.7", family: 4 }];
    return [{ address: "127.0.0.1", family: 4 }];
  };
  const http = (hosts: string[], signal?: AbortSignal) =>
    createGuardedHttp({
      hosts,
      signal,
      resolveAddresses: async (host) => {
        const addrs = await testResolver(host);
        // Only the loopback test server is exempt from the public check.
        if (addrs.every((a) => a.address === "127.0.0.1") && host.endsWith(".example"))
          return addrs;
        return resolvePublic(host, testResolver);
      },
    });
  const url = (host: string, path: string) => `http://${host}:${port}${path}`;

  test("fetches through the pinned address, never system DNS", async () => {
    resolverCalls = 0;
    // "first.example" doesn't exist in real DNS: success proves the pinned lookup.
    const res = await http(["first.example"]).fetch(url("first.example", "/ok"));
    expect(res.status).toBe(200);
    expect(res.text()).toBe("<p>hi</p>");
    expect(res.url).toBe(url("first.example", "/ok"));
    expect(resolverCalls).toBe(1);
  });

  test("refuses hosts off the allowlist before any network access", async () => {
    resolverCalls = 0;
    await expect(http(["first.example"]).fetch(url("other.example", "/ok"))).rejects.toThrow(
      HostNotAllowedError,
    );
    expect(resolverCalls).toBe(0);
  });

  test("refuses non-http protocols and credentials in URLs", async () => {
    const h = http(["first.example"]);
    await expect(h.fetch("file:///etc/passwd")).rejects.toThrow(HostNotAllowedError);
    await expect(h.fetch(`http://u:p@first.example:${port}/ok`)).rejects.toThrow(
      HostNotAllowedError,
    );
  });

  test("re-validates redirects: private address, other host, IP literal, non-http", async () => {
    const h = http(["first.example", "private.example"]);
    await expect(h.fetch(url("first.example", "/to-private"))).rejects.toThrow(BlockedAddressError);
    await expect(h.fetch(url("first.example", "/to-other"))).rejects.toThrow(HostNotAllowedError);
    await expect(h.fetch(url("first.example", "/to-literal"))).rejects.toThrow(HostNotAllowedError);
    await expect(h.fetch(url("first.example", "/to-file"))).rejects.toThrow(HostNotAllowedError);
  });

  test("follows allowed redirects and drops credentials across origins", async () => {
    seen.length = 0;
    const res = await http(["first.example", "second.example"]).fetch(
      url("first.example", "/to-allowed"),
      {
        headers: { authorization: "Bearer secret" },
      },
    );
    expect(res.status).toBe(200);
    expect(res.url).toBe(url("second.example", "/ok"));
    expect(seen).toEqual([
      { host: `first.example:${port}`, authorization: "Bearer secret", url: "/to-allowed" },
      { host: `second.example:${port}`, authorization: undefined, url: "/ok" },
    ]);
  });

  test("stops after 5 redirects", async () => {
    await expect(http(["first.example"]).fetch(url("first.example", "/loop"))).rejects.toThrow(
      TooManyRedirectsError,
    );
  });

  test("caps response size, after decompression too", async () => {
    const h = http(["first.example"]);
    await expect(h.fetch(url("first.example", "/big"), { maxBytes: 1000 })).rejects.toThrow(
      ResponseTooLargeError,
    );
    await expect(h.fetch(url("first.example", "/bomb"), { maxBytes: 100_000 })).rejects.toThrow(
      ResponseTooLargeError,
    );
    expect((await h.fetch(url("first.example", "/gzip"))).text()).toBe("compressed");
  });

  test("checks the content type", async () => {
    const h = http(["first.example"]);
    await expect(
      h.fetch(url("first.example", "/ok"), { accept: ["application/json"] }),
    ).rejects.toThrow(UnexpectedContentTypeError);
    expect(
      (await h.fetch(url("first.example", "/json"), { accept: ["application/json"] })).json(),
    ).toEqual({
      a: 1,
    });
  });

  test("times out, and honors the plugin's abort signal", async () => {
    await expect(
      http(["first.example"]).fetch(url("first.example", "/slow"), { timeoutMs: 100 }),
    ).rejects.toThrow();
    const controller = new AbortController();
    const pending = http(["first.example"], controller.signal).fetch(url("first.example", "/slow"));
    setTimeout(() => controller.abort(), 50);
    await expect(pending).rejects.toThrow();
    const aborted = AbortSignal.abort();
    await expect(
      http(["first.example"], aborted).fetch(url("first.example", "/ok")),
    ).rejects.toThrow();
  });
});
