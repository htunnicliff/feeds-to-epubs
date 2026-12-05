import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { Logger } from "../log.ts";

/** The built web client: tags to put in every page, and a file server for /assets/*. */
export interface WebAssets {
  scripts: string[];
  styles: string[];
  /** True when pages load the client from the `vp dev` server. */
  dev: boolean;
  serve(name: string): Promise<Response | null>;
}

const ENTRY = "src/app.ts";
const TYPES: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
};

interface ManifestChunk {
  file: string;
  css?: string[];
  imports?: string[];
}

/**
 * Read `dist/.vite/manifest.json` from the web build. In dev, pages load
 * the Vite client and `/src/app.ts` from the `vp dev` server instead.
 */
export function loadAssets(webDir: string, opts: { dev?: boolean; log?: Logger } = {}): WebAssets {
  const assetsDir = path.join(webDir, "assets");
  const serve = async (name: string): Promise<Response | null> => {
    // Hashed names only: no paths, no dotfiles.
    if (!/^[\w-]+\.[\w.]+$/.test(name)) return null;
    const type = TYPES[path.extname(name)];
    if (!type) return null;
    try {
      const body = await readFile(path.join(assetsDir, name));
      return new Response(body, {
        headers: {
          "content-type": type,
          "cache-control": "public, max-age=31536000, immutable",
        },
      });
    } catch {
      return null;
    }
  };

  if (opts.dev) return { scripts: ["/@vite/client", `/${ENTRY}`], styles: [], dev: true, serve };

  let manifest: Record<string, ManifestChunk>;
  try {
    manifest = JSON.parse(readFileSync(path.join(webDir, ".vite/manifest.json"), "utf8")) as Record<
      string,
      ManifestChunk
    >;
  } catch {
    opts.log?.warn("web client build not found; pages will load without scripts", { webDir });
    return { scripts: [], styles: [], dev: false, serve };
  }
  const entry = manifest[ENTRY];
  if (!entry) throw new Error(`Web manifest has no entry for ${ENTRY}`);
  const styles = new Set<string>();
  const seen = new Set<string>();
  const collectCss = (key: string) => {
    if (seen.has(key)) return;
    seen.add(key);
    const chunk = manifest[key];
    chunk?.css?.forEach((c) => styles.add(`/${c}`));
    chunk?.imports?.forEach(collectCss);
  };
  collectCss(ENTRY);
  return { scripts: [`/${entry.file}`], styles: [...styles], dev: false, serve };
}

/** Fixed assets for tests. */
export function staticAssets(scripts: string[] = [], styles: string[] = []): WebAssets {
  return { scripts, styles, dev: false, serve: async () => null };
}
