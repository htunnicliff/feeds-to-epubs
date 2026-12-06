import { schemaFields } from "../web/forms.ts";
import { downloadDelivery } from "./delivery/download.ts";
import { kindleJmap } from "./delivery/kindle-jmap.ts";
import { instagramSource } from "./sources/instagram/instagram.ts";
import { jmapMailbox } from "./sources/jmap-mailbox.ts";
import { einkTransform } from "./transforms/eink.ts";
import { imagesTransform } from "./transforms/images.ts";
import { readabilityTransform } from "./transforms/readability.ts";
import type { AnyPlugin, DeliveryPlugin, SourcePlugin, TransformPlugin } from "./types.ts";

/**
 * Every plugin the app can run. Explicit and typed: there are no runtime
 * installs. To add a plugin, write one file under sources/, transforms/ or
 * delivery/, add one line here, and add a contract test (see docs/plugins.md).
 */
export const plugins: readonly AnyPlugin[] = [
  jmapMailbox,
  instagramSource,
  // Before images, so the full article's pictures are embedded too.
  readabilityTransform,
  imagesTransform,
  // After images, so downloaded pictures are converted too.
  einkTransform,
  downloadDelivery,
  kindleJmap,
];

export interface Registry {
  all: readonly AnyPlugin[];
  source(id: string): SourcePlugin | undefined;
  transform(id: string): TransformPlugin | undefined;
  delivery(id: string): DeliveryPlugin | undefined;
  sources(): SourcePlugin[];
  transforms(): TransformPlugin[];
  deliveries(): DeliveryPlugin[];
}

const ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const HOST = /^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** Validate ids, versions and host allowlists. Throws on the first problem. */
export function validatePlugins(list: readonly AnyPlugin[]): void {
  const seen = new Set<string>();
  for (const p of list) {
    if (!ID.test(p.id)) throw new Error(`Plugin id "${p.id}" must be lowercase kebab-case`);
    if (seen.has(p.id)) throw new Error(`Duplicate plugin id "${p.id}"`);
    seen.add(p.id);
    if (!Number.isInteger(p.version) || p.version < 1)
      throw new Error(`Plugin "${p.id}" version must be a positive integer`);
    if (!p.name.trim()) throw new Error(`Plugin "${p.id}" needs a name`);
    for (const h of p.hosts)
      if (!HOST.test(h)) throw new Error(`Plugin "${p.id}" has an invalid host "${h}"`);
    const required = { source: "pull", transform: "apply", delivery: "send" } as const;
    const method = required[p.kind];
    if (typeof (p as unknown as Record<string, unknown>)[method] !== "function")
      throw new Error(`Plugin "${p.id}" (${p.kind}) must implement ${method}()`);
    if (p.kind !== "transform") {
      if (typeof p.config?.safeParse !== "function")
        throw new Error(`Plugin "${p.id}" needs a zod config schema`);
      try {
        schemaFields(p.config);
      } catch (error) {
        throw new Error(
          `Plugin "${p.id}" config can't be shown as a form: ${(error as Error).message}`,
          { cause: error },
        );
      }
    }
  }
}

/** Validate the list and index it by kind. Called once at boot. */
export function createRegistry(list: readonly AnyPlugin[] = plugins): Registry {
  validatePlugins(list);
  const sources = list.filter((p): p is SourcePlugin => p.kind === "source");
  const transforms = list.filter((p): p is TransformPlugin => p.kind === "transform");
  const deliveries = list.filter((p): p is DeliveryPlugin => p.kind === "delivery");
  return {
    all: list,
    source: (id) => sources.find((p) => p.id === id),
    transform: (id) => transforms.find((p) => p.id === id),
    delivery: (id) => deliveries.find((p) => p.id === id),
    sources: () => [...sources],
    transforms: () => [...transforms],
    deliveries: () => [...deliveries],
  };
}
