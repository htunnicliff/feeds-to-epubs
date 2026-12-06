import type { WatchState, WatchStatus } from "../core/watchers.ts";
import * as z from "zod";
import type { SourceInstance } from "../core/repo.ts";
import { readParams, redirect, text } from "../http/body.ts";
import type { Router } from "../http/router.ts";
import { clearKv, kvScope } from "../plugins/secrets.ts";
import type { SourcePlugin } from "../plugins/types.ts";
import { type PagesDeps, requireSession, type Session } from "./context.ts";
import {
  fieldErrors,
  readFields,
  readSecrets,
  renderFields,
  renderSecrets,
  schemaFields,
} from "./forms.ts";
import { html, type SafeHtml } from "./html.ts";
import { formatDate, renderPage } from "./layout.ts";

export const SECRET_MAX = 4096;

const SourceMeta = z.object({
  name: z.string().trim().min(1, "Give the source a name").max(100),
  enabled: z.boolean(),
  pollIntervalMinutes: z
    .number()
    .int()
    .min(5, "At least 5 minutes")
    .max(1440, "At most 1440 minutes (a day)"),
});
type SourceMeta = z.infer<typeof SourceMeta>;

interface FormState {
  meta: Partial<SourceMeta>;
  config: Record<string, unknown>;
  errors: Record<string, string>;
}

function readMeta(form: URLSearchParams) {
  return {
    name: form.get("name") ?? "",
    enabled: form.has("enabled"),
    pollIntervalMinutes: Number(form.get("pollIntervalMinutes") || "60"),
  };
}

/** Validate a submitted source form against its plugin's schema. */
export function parseSourceForm(plugin: SourcePlugin, form: URLSearchParams) {
  const metaInput = readMeta(form);
  const configInput = readFields(schemaFields(plugin.config), form);
  const meta = SourceMeta.safeParse(metaInput);
  const config = plugin.config.safeParse(configInput);
  const secrets = readSecrets(plugin.secrets ?? [], form);
  const errors: Record<string, string> = {
    ...(meta.success
      ? {}
      : Object.fromEntries(
          Object.entries(fieldErrors(meta.error)).map(([k, v]) => [`meta.${k}`, v]),
        )),
    ...(config.success ? {} : fieldErrors(config.error)),
  };
  for (const [name, value] of Object.entries(secrets.set))
    if (value.length > SECRET_MAX) errors[`secret.${name}`] = `At most ${SECRET_MAX} characters`;
  if (meta.success && config.success && Object.keys(errors).length === 0)
    return { ok: true as const, meta: meta.data, config: config.data, secrets };
  return {
    ok: false as const,
    state: { meta: metaInput, config: configInput, errors } satisfies FormState,
  };
}

export function registerSourcePages(router: Router, deps: PagesDeps): void {
  const { auth, assets, registry, repo, secrets, db, watchers } = deps;

  function sourceForm(
    session: Session,
    plugin: SourcePlugin,
    opts: { action: string; source?: SourceInstance; state?: FormState; status?: number },
  ): Response {
    const { source, state } = opts;
    const meta = state?.meta ?? {
      name: source?.name ?? plugin.name,
      enabled: source?.enabled ?? true,
      pollIntervalMinutes: source?.pollIntervalMinutes ?? 60,
    };
    const config = state?.config ?? ((source?.config ?? {}) as Record<string, unknown>);
    const errors = state?.errors ?? {};
    const saved = new Set(source ? secrets.names(session.user.id, source.id) : []);
    return renderPage(assets, {
      title: source ? source.name : `New ${plugin.name} source`,
      page: "source",
      user: session.user,
      status: opts.status,
      body: html`<p><a href="/sources">← Sources</a></p>
        <h1>${source ? source.name : `New source: ${plugin.name}`}</h1>
        ${plugin.description ? html`<p class="muted">${plugin.description}</p>` : null}
        ${source?.lastError ? html`<p class="error">Last poll failed: ${source.lastError}</p>` : null}
        ${source ? watchLine(watchers.status(source.id)) : null}
        ${Object.keys(errors).length ? html`<p class="error" role="alert">Please fix the highlighted fields.</p>` : null}
        <form method="post" action="${opts.action}" class="stack">
          <div class="field">
            <label for="name">Name</label>
            <input
              id="name"
              name="name"
              type="text"
              required
              maxlength="100"
              value="${meta.name ?? ""}"
            />
            ${errors["meta.name"] ? html`<p class="error">${errors["meta.name"]}</p>` : null}
          </div>
          ${renderFields(schemaFields(plugin.config), config, errors)}
          ${
            (plugin.secrets ?? []).length
              ? html`<fieldset>
                  <legend>Secrets</legend>
                  <p class="hint">Stored encrypted. They're never shown again after you save.</p>
                  ${renderSecrets(plugin.secrets ?? [], saved, errors)}
                </fieldset>`
              : null
          }
          <div class="field">
            <label for="pollIntervalMinutes">Check for new items every (minutes)</label>
            <input
              id="pollIntervalMinutes"
              name="pollIntervalMinutes"
              type="number"
              inputmode="numeric"
              min="5"
              max="1440"
              step="1"
              value="${meta.pollIntervalMinutes ?? 60}"
            />
            ${errors["meta.pollIntervalMinutes"] ? html`<p class="error">${errors["meta.pollIntervalMinutes"]}</p>` : null}
          </div>
          <label class="check"
            ><input
              type="checkbox"
              name="enabled"
              ${meta.enabled === false ? null : html`checked`}
            />
            Enabled</label
          >
          <button type="submit">${source ? "Save" : "Add source"}</button>
        </form>
        ${
          source
            ? html`<form
                method="post"
                action="/sources/${source.id}/delete"
                class="danger-zone"
                data-confirm="Delete this source? Its stored items go too."
              >
                <button type="submit" class="danger">Delete source</button>
              </form>`
            : null
        }`,
    });
  }

  function saveSecrets(
    ownerId: string,
    instanceId: string,
    changes: ReturnType<typeof readSecrets>,
  ) {
    for (const [name, value] of Object.entries(changes.set))
      secrets.set(ownerId, instanceId, name, value);
    for (const name of changes.clear) secrets.delete(ownerId, instanceId, name);
  }

  router.get("/sources", async ({ req, url }) => {
    const session = await requireSession(auth, req, url);
    if (session instanceof Response) return session;
    const list = repo.listSources(session.user.id);
    const plugins = registry.sources();
    return renderPage(assets, {
      title: "Sources",
      page: "sources",
      user: session.user,
      body: html`<h1>Sources</h1>
        <p class="muted">Where your editions get their items.</p>
        ${
          list.length === 0
            ? html`<p>No sources yet.</p>`
            : html`<ul class="items">
                ${list.map(
                  (s) =>
                    html`<li class="row">
                      <div>
                        <a href="/sources/${s.id}"><strong>${s.name}</strong></a>
                        ${s.enabled ? null : html` <span class="badge">paused</span>`}
                        ${s.lastError ? html` <span class="badge status-revoked">error</span>` : null}
                        ${watchers.status(s.id)?.state === "live" ? html` <span class="badge status-live">live</span>` : null}
                        <p class="muted">
                          ${registry.source(s.pluginId)?.name ?? s.pluginId}${s.lastPolledAt ? ` · checked ${formatDate(s.lastPolledAt)}` : ""}
                        </p>
                      </div>
                    </li>`,
                )}
              </ul>`
        }
        <h2>Add a source</h2>
        ${
          plugins.length === 0
            ? html`<p class="muted">No source plugins are installed.</p>`
            : html`<ul class="items">
                ${plugins.map(
                  (p) =>
                    html`<li class="row">
                      <div>
                        <strong>${p.name}</strong
                        >${p.description ? html`<p class="muted">${p.description}</p>` : null}
                      </div>
                      <a class="button secondary" href="/sources/new?plugin=${p.id}">Add</a>
                    </li>`,
                )}
              </ul>`
        }`,
    });
  });

  router.get("/sources/new", async ({ req, url }) => {
    const session = await requireSession(auth, req, url);
    if (session instanceof Response) return session;
    const plugin = registry.source(url.searchParams.get("plugin") ?? "");
    if (!plugin) return text("Not found", 404);
    return sourceForm(session, plugin, { action: `/sources?plugin=${plugin.id}` });
  });

  router.post("/sources", async ({ req, url }) => {
    const session = await requireSession(auth, req, url);
    if (session instanceof Response) return session;
    const plugin = registry.source(url.searchParams.get("plugin") ?? "");
    if (!plugin) return text("Not found", 404);
    const parsed = parseSourceForm(plugin, await readParams(req));
    if (!parsed.ok)
      return sourceForm(session, plugin, {
        action: `/sources?plugin=${plugin.id}`,
        state: parsed.state,
        status: 400,
      });
    const source = repo.createSource(session.user.id, {
      pluginId: plugin.id,
      pluginVersion: plugin.version,
      ...parsed.meta,
      config: parsed.config,
    });
    saveSecrets(session.user.id, source.id, parsed.secrets);
    return redirect(`/sources/${source.id}`);
  });

  router.get("/sources/:id", async ({ req, url, params }) => {
    const session = await requireSession(auth, req, url);
    if (session instanceof Response) return session;
    const source = repo.getSource(session.user.id, params.id);
    const plugin = source && registry.source(source.pluginId);
    if (!source) return text("Not found", 404);
    if (!plugin) return text(`The plugin "${source.pluginId}" is no longer installed`, 410);
    return sourceForm(session, plugin, { action: `/sources/${source.id}`, source });
  });

  router.post("/sources/:id", async ({ req, url, params }) => {
    const session = await requireSession(auth, req, url);
    if (session instanceof Response) return session;
    const source = repo.getSource(session.user.id, params.id);
    const plugin = source && registry.source(source.pluginId);
    if (!source || !plugin) return text("Not found", 404);
    const parsed = parseSourceForm(plugin, await readParams(req));
    if (!parsed.ok)
      return sourceForm(session, plugin, {
        action: `/sources/${source.id}`,
        source,
        state: parsed.state,
        status: 400,
      });
    repo.updateSource(session.user.id, source.id, { ...parsed.meta, config: parsed.config });
    saveSecrets(session.user.id, source.id, parsed.secrets);
    return redirect(`/sources/${source.id}`);
  });

  router.post("/sources/:id/delete", async ({ req, url, params }) => {
    const session = await requireSession(auth, req, url);
    if (session instanceof Response) return session;
    const source = repo.getSource(session.user.id, params.id);
    if (!source || !repo.deleteSource(session.user.id, source.id)) return text("Not found", 404);
    secrets.delete(session.user.id, source.id);
    clearKv(db, kvScope(source.pluginId, source.id));
    return redirect("/sources");
  });
}

const WATCH_TEXT: Record<WatchState, string> = {
  connecting: "Live updates: connecting…",
  live: "Live updates: on. New items arrive as soon as the service sends them.",
  reconnecting: "Live updates: reconnecting",
  retrying: "Live updates: couldn't connect; retrying",
};

/** The push channel's state, for sources whose plugin has one (#42). */
function watchLine(status: WatchStatus | undefined): SafeHtml | null {
  if (!status) return null;
  const cls = status.state === "live" || status.state === "connecting" ? "muted" : "error";
  return html`<p class="${cls}">
    ${WATCH_TEXT[status.state]}${status.error ? html` (${status.error})` : null}
  </p>`;
}
