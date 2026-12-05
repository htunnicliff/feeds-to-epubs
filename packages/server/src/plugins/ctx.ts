import type { Db } from "../db/db.ts";
import type { Logger } from "../log.ts";
import { createGuardedHttp } from "./http.ts";
import type { Resolver } from "./netguard.ts";
import { kvScope, type SecretStore, scopedKv } from "./secrets.ts";
import type { AnyPlugin, Ctx, EditionFiles, Item } from "./types.ts";

export interface CtxDeps {
  db: Db;
  secrets: SecretStore;
  log: Logger;
  resolver?: Resolver;
}

export interface CtxScope {
  plugin: AnyPlugin;
  ownerId: string;
  /** Source instance id or edition id: scopes kv and secrets. */
  instanceId: string;
  signal: AbortSignal;
  extraHosts?: readonly string[];
  files?: EditionFiles;
}

/** Hosts a transform with `hostsFromItem` may reach for this item. */
export function itemHosts(item: Item): string[] {
  const hosts = new Set<string>();
  for (const ref of [item.url, ...item.assets.map((a) => a.ref)]) {
    if (!ref) continue;
    try {
      const u = new URL(ref);
      if (u.protocol === "http:" || u.protocol === "https:") hosts.add(u.hostname.toLowerCase());
    } catch {
      // not a URL
    }
  }
  // Image hosts referenced from the HTML are allowed too.
  for (const m of item.html.matchAll(/<img[^>]+src\s*=\s*["']?(https?:\/\/[^"'\s>/]+)/gi)) {
    try {
      hosts.add(new URL(m[1]).hostname.toLowerCase());
    } catch {
      // ignore
    }
  }
  return [...hosts];
}

/** Build the only capabilities a plugin gets. */
export function createCtx(deps: CtxDeps, scope: CtxScope): Ctx {
  const log = deps.log.child({ plugin: scope.plugin.id, instance: scope.instanceId });
  return {
    http: createGuardedHttp({
      hosts: [...scope.plugin.hosts, ...(scope.extraHosts ?? [])],
      signal: scope.signal,
      resolver: deps.resolver,
    }),
    secrets: deps.secrets.scoped(scope.ownerId, scope.instanceId),
    kv: scopedKv(deps.db, kvScope(scope.plugin.id, scope.instanceId)),
    log,
    signal: scope.signal,
    files: scope.files,
  };
}
