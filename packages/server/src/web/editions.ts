import * as z from "zod";
import { removeEditionFiles } from "../core/files.ts";
import { nextLinkUrl, signNextLink } from "../core/nextlink.ts";
import type { Edition } from "../core/repo.ts";
import { wallClock } from "../core/schedule.ts";
import { Trigger } from "../core/trigger.ts";
import { readParams, redirect, text } from "../http/body.ts";
import type { Router } from "../http/router.ts";
import { clearKv, kvScope } from "../plugins/secrets.ts";
import type { DeliveryPlugin } from "../plugins/types.ts";
import { type PagesDeps, requireSession, type Session } from "./context.ts";
import {
  fieldErrors,
  readFields,
  readSecrets,
  renderFields,
  renderSecrets,
  schemaFields,
} from "./forms.ts";
import { downloadsSection } from "./downloads.ts";
import { buildNowForm, formatTime, runLine } from "./runs.ts";
import { html, type SafeHtml } from "./html.ts";
import { renderPage } from "./layout.ts";
import { SECRET_MAX } from "./sources.ts";

const EditionMeta = z.object({
  name: z.string().trim().min(1, "Give the edition a name").max(100),
  enabled: z.boolean(),
});

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const TIME_ZONES = Intl.supportedValuesOf("timeZone");

interface EditionInput {
  name: string;
  enabled: boolean;
  sourceIds: string[];
  transforms: string[];
  schedule: { kind: string; time?: string; weekday?: number; timeZone?: string };
  threshold: string;
  nextLink: boolean;
  config: Record<string, unknown>;
}

interface FormState {
  input: EditionInput;
  errors: Record<string, string>;
}

function readInput(
  form: URLSearchParams,
  configFields: ReturnType<typeof schemaFields>,
): EditionInput {
  return {
    name: form.get("name") ?? "",
    enabled: form.has("enabled"),
    sourceIds: form.getAll("source"),
    transforms: form.getAll("transform"),
    schedule: {
      kind: form.get("schedule.kind") ?? "none",
      time: form.get("schedule.time") ?? "",
      weekday: Number(form.get("schedule.weekday") ?? "1"),
      timeZone: form.get("schedule.timeZone") ?? "UTC",
    },
    threshold: (form.get("threshold") ?? "").trim(),
    nextLink: form.has("nextLink"),
    config: readFields(configFields, form),
  };
}

export function parseEditionForm(
  plugin: DeliveryPlugin,
  transformIds: ReadonlySet<string>,
  form: URLSearchParams,
) {
  const input = readInput(form, schemaFields(plugin.config));
  const { kind, time, weekday, timeZone } = input.schedule;
  const schedule =
    kind === "daily"
      ? { kind, time, timeZone }
      : kind === "weekly"
        ? { kind, time, weekday, timeZone }
        : { kind: "none" };
  const meta = EditionMeta.safeParse(input);
  const trigger = Trigger.safeParse({
    schedule,
    threshold: input.threshold === "" ? null : Number(input.threshold),
    nextLink: input.nextLink,
  });
  const config = plugin.config.safeParse(input.config);
  const secrets = readSecrets(plugin.secrets ?? [], form);
  const errors: Record<string, string> = {
    ...(meta.success
      ? {}
      : Object.fromEntries(
          Object.entries(fieldErrors(meta.error)).map(([k, v]) => [`meta.${k}`, v]),
        )),
    ...(config.success ? {} : fieldErrors(config.error)),
  };
  if (!trigger.success) {
    for (const issue of trigger.error.issues) {
      const key =
        issue.path[0] === "threshold"
          ? "trigger.threshold"
          : `trigger.${String(issue.path.at(-1) ?? "schedule")}`;
      errors[key] ??= issue.message;
    }
  }
  const unknownTransform = input.transforms.find((t) => !transformIds.has(t));
  if (unknownTransform) errors["meta.transforms"] = `Unknown transform "${unknownTransform}"`;
  for (const [name, value] of Object.entries(secrets.set))
    if (value.length > SECRET_MAX) errors[`secret.${name}`] = `At most ${SECRET_MAX} characters`;
  if (meta.success && trigger.success && config.success && Object.keys(errors).length === 0)
    return {
      ok: true as const,
      meta: meta.data,
      trigger: trigger.data,
      config: config.data,
      sourceIds: input.sourceIds,
      transforms: [...new Set(input.transforms)],
      secrets,
    };
  return { ok: false as const, state: { input, errors } satisfies FormState };
}

export function registerEditionPages(router: Router, deps: PagesDeps): void {
  const { auth, assets, registry, repo, secrets, db, dataDir } = deps;
  const transformIds = () => new Set(registry.transforms().map((t) => t.id));

  function editionForm(
    session: Session,
    plugin: DeliveryPlugin,
    opts: {
      action: string;
      edition?: Edition;
      state?: FormState;
      status?: number;
      /** Shown below the form, above the danger zone. */
      extra?: SafeHtml | null;
      /** Shown above the form: the edition's status and actions. */
      summary?: SafeHtml | null;
    },
  ): Response {
    const { edition, state } = opts;
    const owner = session.user.id;
    const schedule = edition?.trigger.schedule;
    const input: EditionInput = state?.input ?? {
      name: edition?.name ?? "",
      enabled: edition?.enabled ?? true,
      sourceIds: edition ? repo.editionSourceIds(owner, edition.id) : [],
      // New editions embed images unless the user unticks it.
      transforms: edition?.transforms ?? (registry.transform("images") ? ["images"] : []),
      schedule: {
        kind: schedule?.kind ?? "none",
        time: schedule && schedule.kind !== "none" ? schedule.time : "06:00",
        weekday: schedule?.kind === "weekly" ? schedule.weekday : 1,
        timeZone: schedule && schedule.kind !== "none" ? schedule.timeZone : "UTC",
      },
      threshold: edition?.trigger.threshold == null ? "" : String(edition.trigger.threshold),
      nextLink: edition?.trigger.nextLink ?? false,
      config: (edition?.deliveryConfig ?? {}) as Record<string, unknown>,
    };
    const errors = state?.errors ?? {};
    const err = (key: string) => (errors[key] ? html`<p class="error">${errors[key]}</p>` : null);
    const sources = repo.listSources(owner);
    const transforms = registry.transforms();
    const saved = new Set(edition ? secrets.names(owner, edition.id) : []);
    return renderPage(assets, {
      title: edition ? edition.name : "New edition",
      page: "edition",
      user: session.user,
      status: opts.status,
      body: html`<p><a href="/editions">← Editions</a></p>
        <h1>${edition ? edition.name : "New edition"}</h1>
        ${opts.summary ?? null}
        ${Object.keys(errors).length ? html`<p class="error" role="alert">Please fix the highlighted fields.</p>` : null}
        ${opts.summary ? html`<h2>Settings</h2>` : null}
        <form method="post" action="${opts.action}" class="stack">
          <div class="field">
            <label for="name">Name</label>
            <input
              id="name"
              name="name"
              type="text"
              required
              maxlength="100"
              value="${input.name}"
              placeholder="Morning reading"
            />
            ${err("meta.name")}
          </div>

          <fieldset>
            <legend>Sources</legend>
            ${
              sources.length === 0
                ? html`<p class="hint">
                    You have no sources yet. <a href="/sources">Add one</a>, then pick it here.
                  </p>`
                : sources.map(
                    (s) =>
                      html`<label class="check"
                        ><input
                          type="checkbox"
                          name="source"
                          value="${s.id}"
                          ${input.sourceIds.includes(s.id) ? html`checked` : null}
                        />
                        ${s.name}</label
                      >`,
                  )
            }
          </fieldset>

          ${
            transforms.length
              ? html`<fieldset>
                  <legend>Transforms</legend>
                  ${transforms.map(
                    (t) =>
                      html`<label class="check"
                        ><input
                          type="checkbox"
                          name="transform"
                          value="${t.id}"
                          ${input.transforms.includes(t.id) ? html`checked` : null}
                        />
                        <span
                          >${t.name}${t.description ? html` <span class="muted">· ${t.description}</span>` : null}</span
                        ></label
                      >`,
                  )}
                  ${err("meta.transforms")}
                </fieldset>`
              : null
          }

          <fieldset>
            <legend>When to build</legend>
            <div class="field">
              <label for="schedule-kind">Schedule</label>
              <select id="schedule-kind" name="schedule.kind">
                ${[
                  ["none", "Only when I ask, or by item count"],
                  ["daily", "Every day"],
                  ["weekly", "Every week"],
                ].map(
                  ([v, label]) =>
                    html`<option value="${v}" ${input.schedule.kind === v ? html`selected` : null}>
                      ${label}
                    </option>`,
                )}
              </select>
            </div>
            <div class="field" data-schedule="daily weekly">
              <label for="schedule-time">At</label>
              <input
                id="schedule-time"
                name="schedule.time"
                type="time"
                value="${input.schedule.time ?? ""}"
              />
              ${err("trigger.time")}
            </div>
            <div class="field" data-schedule="weekly">
              <label for="schedule-weekday">On</label>
              <select id="schedule-weekday" name="schedule.weekday">
                ${WEEKDAYS.map((d, i) => html`<option value="${i}" ${input.schedule.weekday === i ? html`selected` : null}>${d}</option>`)}
              </select>
            </div>
            <div class="field" data-schedule="daily weekly">
              <label for="schedule-tz">Time zone</label>
              <select id="schedule-tz" name="schedule.timeZone">
                ${TIME_ZONES.map((tz) => html`<option ${input.schedule.timeZone === tz ? html`selected` : null}>${tz}</option>`)}
              </select>
              ${err("trigger.timeZone")}
            </div>
            <div class="field">
              <label for="threshold"
                >Also build when this many new items are waiting
                <span class="muted">(optional)</span></label
              >
              <input
                id="threshold"
                name="threshold"
                type="number"
                inputmode="numeric"
                min="1"
                max="1000"
                step="1"
                value="${input.threshold}"
              />
              ${err("trigger.threshold")}
            </div>
            <label class="check"
              ><input type="checkbox" name="nextLink" ${input.nextLink ? html`checked` : null} />
              <span
                >End each book with a link that sends the next edition
                <span class="muted"
                  >· open it in the Kindle's browser when you're done, so editions arrive only as
                  fast as you read them</span
                ></span
              ></label
            >
          </fieldset>

          <fieldset>
            <legend>Delivery: ${plugin.name}</legend>
            ${plugin.description ? html`<p class="hint">${plugin.description}</p>` : null}
            ${renderFields(schemaFields(plugin.config), input.config, errors)}
            ${renderSecrets(plugin.secrets ?? [], saved, errors)}
          </fieldset>

          <label class="check"
            ><input type="checkbox" name="enabled" ${input.enabled ? html`checked` : null} />
            Enabled</label
          >
          <button type="submit">${edition ? "Save" : "Create edition"}</button>
        </form>
        ${opts.extra ?? null}
        ${
          edition
            ? html`<form
                method="post"
                action="/editions/${edition.id}/delete"
                class="danger-zone"
                data-confirm="Delete this edition and its history?"
              >
                <button type="submit" class="danger">Delete edition</button>
              </form>`
            : null
        }`,
    });
  }

  /** Last run, next build and waiting items, with Build now: the edition page's header. */
  function editionStatus(edition: Edition): SafeHtml {
    const lastRun = repo.listRuns(edition.ownerId, edition.id, 1)[0];
    const waiting = repo.systemCountUnsent(edition.id);
    const tz = edition.trigger.schedule.kind === "none" ? null : edition.trigger.schedule.timeZone;
    const when = (ms: number) => (tz ? formatLocal(ms, tz) : formatTime(ms));
    return html`<section class="panel" aria-label="Status">
      <dl class="facts">
        <dt>Last build</dt>
        <dd>${runLine(edition.id, lastRun, when)}</dd>
        <dt>Builds</dt>
        <dd>
          ${edition.enabled ? describeTrigger(edition) : html`<span class="badge">paused</span>`}
        </dd>
        <dt>Waiting</dt>
        <dd>
          ${waiting === 0 ? "No new items" : `${waiting} new item${waiting === 1 ? "" : "s"}`}
          ${edition.linkWantedAt === null ? null : html`<p class="muted">The next-edition link was opened: the next book is sent as soon as something new arrives.</p>`}
        </dd>
      </dl>
      ${buildNowForm(edition.id, lastRun?.status === "running")} ${nextLinkPanel(edition)}
    </section>`;
  }

  /** The edition's next-edition link, with a button to replace it. Empty when the edition has none. */
  function nextLinkPanel(edition: Edition): SafeHtml | null {
    if (!edition.trigger.nextLink) return null;
    const url = nextLinkUrl(
      deps.publicUrl,
      signNextLink(deps.linkSecret, edition.id, edition.linkEpoch),
    );
    return html`<details>
      <summary>Next-edition link</summary>
      <p class="hint">
        Every book ends with this link; opening it sends the next edition. Anyone who has it can
        send this edition to its delivery target, so treat it like a password.
      </p>
      <p><code>${url}</code></p>
      <form
        method="post"
        action="/editions/${edition.id}/link/rotate"
        data-confirm="Books already sent will no longer have a working link. Replace it?"
      >
        <button type="submit" class="secondary">Replace link</button>
      </form>
    </details>`;
  }

  function save(
    session: Session,
    editionId: string,
    parsed: Extract<ReturnType<typeof parseEditionForm>, { ok: true }>,
  ) {
    const owner = session.user.id;
    repo.setEditionSources(owner, editionId, parsed.sourceIds);
    for (const [name, value] of Object.entries(parsed.secrets.set))
      secrets.set(owner, editionId, name, value);
    for (const name of parsed.secrets.clear) secrets.delete(owner, editionId, name);
  }

  router.get("/editions", async ({ req, url }) => {
    const session = await requireSession(auth, req, url);
    if (session instanceof Response) return session;
    const list = repo.listEditions(session.user.id);
    const deliveries = registry.deliveries();
    return renderPage(assets, {
      title: "Editions",
      page: "editions",
      user: session.user,
      body: html`<h1>Editions</h1>
        <p class="muted">
          An edition gathers items from your sources into an EPUB and delivers it.
        </p>
        ${
          list.length === 0
            ? html`<p>No editions yet.</p>`
            : html`<ul class="items">
                ${list.map(
                  (e) =>
                    html`<li class="row">
                      <div>
                        <a href="/editions/${e.id}"><strong>${e.name}</strong></a>
                        ${e.enabled ? null : html` <span class="badge">paused</span>`}
                        <p class="muted">
                          ${describeTrigger(e)} ·
                          ${registry.delivery(e.deliveryPluginId)?.name ?? e.deliveryPluginId}
                        </p>
                      </div>
                    </li>`,
                )}
              </ul>`
        }
        <h2>New edition</h2>
        ${
          deliveries.length === 0
            ? html`<p class="muted">No delivery plugins are installed.</p>`
            : html`<ul class="items">
                ${deliveries.map(
                  (p) =>
                    html`<li class="row">
                      <div>
                        <strong>${p.name}</strong
                        >${p.description ? html`<p class="muted">${p.description}</p>` : null}
                      </div>
                      <a class="button secondary" href="/editions/new?delivery=${p.id}">Create</a>
                    </li>`,
                )}
              </ul>`
        }`,
    });
  });

  router.get("/editions/new", async ({ req, url }) => {
    const session = await requireSession(auth, req, url);
    if (session instanceof Response) return session;
    const plugin = registry.delivery(url.searchParams.get("delivery") ?? "");
    if (!plugin) return text("Not found", 404);
    return editionForm(session, plugin, { action: `/editions?delivery=${plugin.id}` });
  });

  router.post("/editions", async ({ req, url }) => {
    const session = await requireSession(auth, req, url);
    if (session instanceof Response) return session;
    const plugin = registry.delivery(url.searchParams.get("delivery") ?? "");
    if (!plugin) return text("Not found", 404);
    const parsed = parseEditionForm(plugin, transformIds(), await readParams(req));
    if (!parsed.ok)
      return editionForm(session, plugin, {
        action: `/editions?delivery=${plugin.id}`,
        state: parsed.state,
        status: 400,
      });
    const edition = repo.createEdition(session.user.id, {
      ...parsed.meta,
      trigger: parsed.trigger,
      transforms: parsed.transforms,
      deliveryPluginId: plugin.id,
      deliveryConfig: parsed.config,
    });
    save(session, edition.id, parsed);
    return redirect(`/editions/${edition.id}`);
  });

  router.get("/editions/:id", async ({ req, url, params }) => {
    const session = await requireSession(auth, req, url);
    if (session instanceof Response) return session;
    const edition = repo.getEdition(session.user.id, params.id);
    if (!edition) return text("Not found", 404);
    const plugin = registry.delivery(edition.deliveryPluginId);
    if (!plugin)
      return text(`The plugin "${edition.deliveryPluginId}" is no longer installed`, 410);
    return editionForm(session, plugin, {
      action: `/editions/${edition.id}`,
      edition,
      summary: html`${editionStatus(edition)}
      ${await downloadsSection(deps, session.user.id, edition.id)}`,
    });
  });

  router.post("/editions/:id", async ({ req, url, params }) => {
    const session = await requireSession(auth, req, url);
    if (session instanceof Response) return session;
    const edition = repo.getEdition(session.user.id, params.id);
    const plugin = edition && registry.delivery(edition.deliveryPluginId);
    if (!edition || !plugin) return text("Not found", 404);
    const parsed = parseEditionForm(plugin, transformIds(), await readParams(req));
    if (!parsed.ok)
      return editionForm(session, plugin, {
        action: `/editions/${edition.id}`,
        edition,
        state: parsed.state,
        status: 400,
      });
    repo.updateEdition(session.user.id, edition.id, {
      ...parsed.meta,
      trigger: parsed.trigger,
      transforms: parsed.transforms,
      deliveryConfig: parsed.config,
    });
    save(session, edition.id, parsed);
    return redirect(`/editions/${edition.id}`);
  });

  router.post("/editions/:id/link/rotate", async ({ req, url, params }) => {
    const session = await requireSession(auth, req, url);
    if (session instanceof Response) return session;
    if (!repo.rotateLink(session.user.id, params.id)) return text("Not found", 404);
    return redirect(`/editions/${params.id}`);
  });

  router.post("/editions/:id/delete", async ({ req, url, params }) => {
    const session = await requireSession(auth, req, url);
    if (session instanceof Response) return session;
    const edition = repo.getEdition(session.user.id, params.id);
    if (!edition || !repo.deleteEdition(session.user.id, edition.id)) return text("Not found", 404);
    secrets.delete(session.user.id, edition.id);
    clearKv(db, kvScope(edition.deliveryPluginId, edition.id));
    await removeEditionFiles(dataDir, session.user.id, edition.id);
    return redirect("/editions");
  });
}

export function describeTrigger(e: Edition): string {
  const s = e.trigger.schedule;
  const parts: string[] = [];
  if (s.kind === "daily") parts.push(`daily at ${s.time} (${s.timeZone})`);
  if (s.kind === "weekly") parts.push(`${WEEKDAYS[s.weekday]}s at ${s.time} (${s.timeZone})`);
  if (e.trigger.threshold) parts.push(`at ${e.trigger.threshold} new items`);
  if (e.trigger.nextLink) parts.push("when the link at the end of a book is opened");
  const when = parts.length ? parts.join(" or ") : "manual";
  return e.enabled && e.nextRunAt !== null && s.kind !== "none"
    ? `${when} · next ${formatLocal(e.nextRunAt, s.timeZone)}`
    : when;
}

const pad2 = (n: number) => String(n).padStart(2, "0");

/** `Sat 6 Dec, 06:00` in the schedule's own time zone. */
export function formatLocal(ms: number, timeZone: string): string {
  const w = wallClock(ms, timeZone);
  const month = new Date(Date.UTC(w.year, w.month - 1, 1)).toLocaleString("en-US", {
    month: "short",
    timeZone: "UTC",
  });
  return `${WEEKDAYS[w.weekday]?.slice(0, 3)} ${w.day} ${month}, ${pad2(w.hour)}:${pad2(w.minute)}`;
}
