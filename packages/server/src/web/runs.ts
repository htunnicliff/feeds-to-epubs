import type { Run } from "../core/repo.ts";
import { redirect, text } from "../http/body.ts";
import type { Router } from "../http/router.ts";
import { type PagesDeps, requireSession } from "./context.ts";
import { downloadHref, formatSize } from "./downloads.ts";
import { runFiles } from "../core/files.ts";
import { html, type SafeHtml } from "./html.ts";
import { renderPage } from "./layout.ts";

const STATUS_CLASS: Record<Run["status"], string> = {
  running: "status-live",
  success: "status-live",
  skipped: "",
  failed: "status-revoked",
};

export function statusBadge(run: Run): SafeHtml {
  return html`<span class="badge ${STATUS_CLASS[run.status]}">${run.status}</span>`;
}

/** `2026-12-05 08:00 UTC`, stable for tests and readable on a phone. */
export function formatTime(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

function duration(run: Run): string {
  if (!run.finishedAt) return "";
  const s = Math.max(0, Math.round((run.finishedAt - run.startedAt) / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

/**
 * One line about a run: its status badge, what it delivered and when, linked
 * to the run's log. `when` formats the time (UTC by default).
 */
export function runLine(
  editionId: string,
  run: Run | undefined,
  when: (ms: number) => string = formatTime,
): SafeHtml {
  if (!run) return html`<span class="muted">Never built</span>`;
  const what =
    run.status === "success"
      ? `${run.itemCount} item${run.itemCount === 1 ? "" : "s"}`
      : run.status === "skipped"
        ? "nothing new"
        : run.status === "failed"
          ? (run.error ?? "failed")
          : "building now";
  return html`${statusBadge(run)}
    <a href="/editions/${editionId}/runs/${run.id}">${when(run.startedAt)}</a>
    <span class="muted">· ${what}</span>`;
}

/** "Build now" form for an edition page. */
export function buildNowForm(editionId: string, running: boolean): SafeHtml {
  return html`<form method="post" action="/editions/${editionId}/build" class="build-now">
    <button type="submit" ${running ? html`disabled` : null}>
      ${running ? "Building…" : "Build now"}
    </button>
    <a href="/editions/${editionId}/runs">History</a>
  </form>`;
}

export function registerRunPages(router: Router, deps: PagesDeps): void {
  const { auth, assets, repo, pipeline, dataDir } = deps;

  router.post("/editions/:id/build", async ({ req, url, params }) => {
    const session = await requireSession(auth, req, url);
    if (session instanceof Response) return session;
    const edition = repo.getEdition(session.user.id, params.id);
    if (!edition) return text("Not found", 404);
    const run = pipeline.startInBackground(edition, "manual");
    if (!run) {
      // Already running: show the run in progress.
      const current = repo.listRuns(session.user.id, edition.id, 1)[0];
      return redirect(
        current ? `/editions/${edition.id}/runs/${current.id}` : `/editions/${edition.id}/runs`,
      );
    }
    return redirect(`/editions/${edition.id}/runs/${run.id}`);
  });

  router.get("/editions/:id/runs", async ({ req, url, params }) => {
    const session = await requireSession(auth, req, url);
    if (session instanceof Response) return session;
    const edition = repo.getEdition(session.user.id, params.id);
    if (!edition) return text("Not found", 404);
    const runs = repo.listRuns(session.user.id, edition.id);
    const running = runs.some((r) => r.status === "running");
    return renderPage(assets, {
      title: `${edition.name}: history`,
      page: "runs",
      user: session.user,
      refreshSeconds: running ? 5 : undefined,
      body: html`<p><a href="/editions/${edition.id}">← ${edition.name}</a></p>
        <h1>History</h1>
        ${buildNowForm(edition.id, running)}
        ${
          runs.length === 0
            ? html`<p>No runs yet.</p>`
            : html`<ul class="items">
                ${runs.map(
                  (r) =>
                    html`<li>
                      <a href="/editions/${edition.id}/runs/${r.id}">${formatTime(r.startedAt)}</a>
                      ${statusBadge(r)}
                      <p class="muted">
                        ${r.trigger} · ${r.itemCount}
                        item${r.itemCount === 1 ? "" : "s"}${
                          r.finishedAt ? ` · ${duration(r)}` : ""
                        }${r.error ? html` · ${r.error}` : null}
                      </p>
                    </li>`,
                )}
              </ul>`
        }`,
    });
  });

  router.get("/editions/:id/runs/:runId", async ({ req, url, params }) => {
    const session = await requireSession(auth, req, url);
    if (session instanceof Response) return session;
    const run = repo.getRun(session.user.id, params.runId);
    const edition = repo.getEdition(session.user.id, params.id);
    if (!run || !edition || run.editionId !== edition.id) return text("Not found", 404);
    const files = await runFiles(dataDir, run.epubPath);
    return renderPage(assets, {
      title: `${edition.name}: run`,
      page: "run",
      user: session.user,
      refreshSeconds: run.status === "running" ? 3 : undefined,
      body: html`<p><a href="/editions/${edition.id}/runs">← History</a></p>
        <h1>${edition.name} ${statusBadge(run)}</h1>
        <dl class="profile">
          <dt>Started</dt>
          <dd>${formatTime(run.startedAt)} (${run.trigger})</dd>
          <dt>Items</dt>
          <dd>${run.itemCount}</dd>
          ${
            run.finishedAt
              ? html`<dt>Took</dt>
                  <dd>${duration(run)}</dd>`
              : null
          }
          ${
            run.error
              ? html`<dt>Error</dt>
                  <dd class="error">${run.error}</dd>`
              : null
          }
        </dl>
        ${
          files.length
            ? html`<h2>Downloads</h2>
                <ul class="items">
                  ${files.map(
                    (f) =>
                      html`<li>
                        <a href="${downloadHref(edition.id, run.id, f.name)}" download>${f.name}</a>
                        <span class="muted">${formatSize(f.size)}</span>
                      </li>`,
                  )}
                </ul>`
            : null
        }
        <h2>Log</h2>
        <pre class="log">${run.log || "(empty)"}</pre>`,
    });
  });
}
