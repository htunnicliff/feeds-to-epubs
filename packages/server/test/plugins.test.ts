import * as z from "zod";
import { describe, expect, test } from "vite-plus/test";
import { createRegistry, plugins, validatePlugins } from "../src/plugins/registry.ts";
import {
  type AnyPlugin,
  defineDelivery,
  defineSource,
  defineTransform,
  PermanentError,
  RetryableError,
} from "../src/plugins/types.ts";

const source = defineSource({
  id: "example-feed",
  version: 1,
  name: "Example feed",
  hosts: ["example.com", "*.cdn.example.com"],
  config: z.object({ url: z.url() }),
  async pull(_ctx, cfg) {
    return { items: [{ id: cfg.url, title: "t", publishedAt: 0, html: "<p>x</p>", assets: [] }] };
  },
});
const transform = defineTransform({
  id: "upper",
  version: 1,
  name: "Upper",
  hosts: [],
  async apply(_ctx, item) {
    return { ...item, title: item.title.toUpperCase() };
  },
});
const delivery = defineDelivery({
  id: "null-delivery",
  version: 2,
  name: "Null",
  hosts: [],
  config: z.object({}),
  async send() {},
});

describe("plugin registry", () => {
  test("indexes plugins by kind and id", () => {
    const registry = createRegistry([source, transform, delivery]);
    expect(registry.source("example-feed")).toBe(source);
    expect(registry.source("upper")).toBeUndefined();
    expect(registry.transform("upper")).toBe(transform);
    expect(registry.delivery("null-delivery")).toBe(delivery);
    expect(registry.sources()).toEqual([source]);
    expect(registry.transforms()).toEqual([transform]);
    expect(registry.deliveries()).toEqual([delivery]);
  });

  test("the built-in list is valid", () => {
    expect(() => validatePlugins(plugins)).not.toThrow();
  });

  test.each<[string, AnyPlugin[], RegExp]>([
    ["bad id", [{ ...source, id: "Example_Feed" }], /kebab-case/],
    ["duplicate id", [source, { ...transform, id: "example-feed" }], /Duplicate/],
    ["zero version", [{ ...source, version: 0 }], /positive integer/],
    ["fractional version", [{ ...source, version: 1.5 }], /positive integer/],
    ["empty name", [{ ...source, name: " " }], /needs a name/],
    ["host with scheme", [{ ...source, hosts: ["https://example.com"] }], /invalid host/],
    ["host with path", [{ ...source, hosts: ["example.com/x"] }], /invalid host/],
    ["bare wildcard", [{ ...source, hosts: ["*"] }], /invalid host/],
    ["IP host", [{ ...source, hosts: ["10.0.0.1"] }], /invalid host/],
    [
      "missing pull",
      [{ ...source, pull: undefined } as unknown as AnyPlugin],
      /must implement pull/,
    ],
    ["missing config", [{ ...delivery, config: undefined } as unknown as AnyPlugin], /zod config/],
  ])("rejects %s", (_name, list, message) => {
    expect(() => createRegistry(list)).toThrow(message);
  });

  test("error classes are distinguishable", () => {
    expect(new PermanentError("x").name).toBe("PermanentError");
    expect(new RetryableError("x")).toBeInstanceOf(Error);
  });
});
