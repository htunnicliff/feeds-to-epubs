import { readFile } from "node:fs/promises";
import path from "node:path";
import { resolveStored, runFiles, safeFilename } from "../core/files.ts";
import { text } from "../http/body.ts";
import type { Router } from "../http/router.ts";
import { type PagesDeps, requireSession } from "./context.ts";
import { html, type SafeHtml } from "./html.ts";
import { formatDate } from "./layout.ts";

export function downloadHref(editionId: string, runId: string, name: string): string {
  return `/editions/${encodeURIComponent(editionId)}/runs/${encodeURIComponent(runId)}/files/${encodeURIComponent(name)}`;
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** The edition page's list of stored EPUBs, newest first. Owner-scoped. */
export async function downloadsSection(
  deps: Pick<PagesDeps, "repo" | "dataDir">,
  ownerId: string,
  editionId: string,
): Promise<SafeHtml | null> {
  const runs = deps.repo.listRuns(ownerId, editionId).filter((r) => r.epubPath);
  const rows: SafeHtml[] = [];
  for (const run of runs) {
    for (const f of await runFiles(deps.dataDir, run.epubPath)) {
      rows.push(
        html`<li>
          <a href="${downloadHref(editionId, run.id, f.name)}" download>${f.name}</a>
          <span class="muted">${formatDate(run.startedAt)} · ${formatSize(f.size)}</span>
        </li>`,
      );
    }
  }
  if (rows.length === 0) return null;
  return html`<section class="downloads">
    <h2>Downloads</h2>
    <ul class="items">
      ${rows}
    </ul>
  </section>`;
}

export function registerDownloads(router: Router, deps: PagesDeps): void {
  const { auth, repo, dataDir } = deps;

  router.get("/editions/:id/runs/:runId/files/:name", async ({ req, url, params }) => {
    const session = await requireSession(auth, req, url);
    if (session instanceof Response) return session;
    const run = repo.getRun(session.user.id, params.runId);
    const name = params.name;
    if (!run || run.editionId !== params.id || !run.epubPath || safeFilename(name) !== name)
      return text("Not found", 404);
    let bytes: Uint8Array;
    try {
      bytes = await readFile(path.join(resolveStored(dataDir, run.epubPath), name));
    } catch {
      return text("Not found", 404);
    }
    return new Response(bytes, {
      headers: {
        "content-type": "application/epub+zip",
        "content-disposition": `attachment; filename="${name}"`,
        "content-length": String(bytes.byteLength),
        "cache-control": "private, no-store",
      },
    });
  });
}
