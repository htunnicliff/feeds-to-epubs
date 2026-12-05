import * as z from "zod";
import { defineDelivery, defineSource, defineTransform } from "../../src/plugins/types.ts";

/** Fake plugins for exercising the host: forms, pages and the pipeline. */
export const fakeFeed = defineSource({
  id: "fake-feed",
  version: 1,
  name: "Fake feed",
  description: "Test source",
  hosts: ["feed.example.com"],
  config: z.object({
    url: z.url().describe("Feed URL"),
    maxItems: z.number().int().min(1).max(50).default(10),
    includeImages: z.boolean().default(true),
    mode: z.enum(["full", "summary"]).default("full"),
    tags: z.array(z.string()).default([]),
    label: z.string().max(20).optional(),
  }),
  secrets: ["apiToken"],
  async pull() {
    return { items: [] };
  },
});

export const fakeTransform = defineTransform({
  id: "fake-upper",
  version: 1,
  name: "Upper-case titles",
  hosts: [],
  async apply(_ctx, item) {
    return { ...item, title: item.title.toUpperCase() };
  },
});

export const fakeDelivery = defineDelivery({
  id: "fake-delivery",
  version: 1,
  name: "Fake delivery",
  hosts: [],
  config: z.object({ to: z.email().describe("Send to") }),
  secrets: ["password"],
  async send() {},
});

export const fakePlugins = [fakeFeed, fakeTransform, fakeDelivery];
