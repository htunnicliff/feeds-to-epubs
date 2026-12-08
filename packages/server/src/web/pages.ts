import { findLiveInvite } from "../auth/invites.ts";
import { redirect, text } from "../http/body.ts";
import type { Router } from "../http/router.ts";
import { type RateLimitRule, tooManyRequests } from "../http/security.ts";
import { currentSession, type PagesDeps } from "./context.ts";
import { registerAdminPages } from "./admin.ts";
import { connectedApps, connectedAppsSection, registerConnectPages } from "./connect.ts";
import { registerDownloads } from "./downloads.ts";
import { registerNextPages } from "./next.ts";
import { formatTime, registerRunPages, runLine } from "./runs.ts";
import { describeTrigger, formatLocal, registerEditionPages } from "./editions.ts";
import { registerSourcePages } from "./sources.ts";
import { html } from "./html.ts";
import { formatDate, type PageUser, renderPage } from "./layout.ts";

interface PasskeyRow {
  id: string;
  name: string | null;
  deviceType: string;
  backedUp: number;
  createdAt: string | number | null;
}

interface SessionRow {
  id: string;
  userAgent: string | null;
  ipAddress: string | null;
  createdAt: string | number;
  updatedAt: string | number;
}

export const INVITE_PAGE_LIMIT: RateLimitRule = { max: 30, windowMs: 10 * 60_000 };

/** Only same-site relative paths are allowed as post-sign-in targets. */
export function safeNext(value: string | null): string {
  if (!value || !value.startsWith("/") || value.startsWith("//") || value.includes("\\"))
    return "/";
  return value;
}

/** A short, human description of a user agent string. */
export function describeAgent(ua: string | null): string {
  if (!ua) return "Unknown device";
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /Firefox\//.test(ua)
      ? "Firefox"
      : /Chrome\//.test(ua)
        ? "Chrome"
        : /Safari\//.test(ua)
          ? "Safari"
          : "Browser";
  const os = /iPhone|iPad/.test(ua)
    ? "iOS"
    : /Android/.test(ua)
      ? "Android"
      : /Mac OS X/.test(ua)
        ? "macOS"
        : /Windows/.test(ua)
          ? "Windows"
          : /Linux/.test(ua)
            ? "Linux"
            : "";
  return os ? `${browser} on ${os}` : browser;
}

export function registerPages(router: Router, deps: PagesDeps): void {
  const { db, auth, assets } = deps;
  registerAdminPages(router, deps);
  registerSourcePages(router, deps);
  registerEditionPages(router, deps);
  registerDownloads(router, deps);
  registerNextPages(router, deps);
  registerRunPages(router, deps);
  registerConnectPages(router, deps);

  router.get(
    "/assets/:name",
    async ({ params }) => (await assets.serve(params.name)) ?? text("Not found", 404),
  );

  router.get("/", async ({ req }) => {
    const session = await currentSession(auth, req);
    if (!session) return redirect("/sign-in");
    const user: PageUser = session.user;
    const editions = deps.repo.listEditions(user.id);
    const sources = deps.repo.listSources(user.id);
    const failing = sources.filter((s) => s.enabled && s.lastError);
    return renderPage(assets, {
      title: "Home",
      page: "home",
      user,
      body: html`<h1>Hello, ${user.name}</h1>
        ${
          failing.length === 0
            ? null
            : html`<section class="panel attention" aria-label="Sources with problems">
                <h2>
                  ${failing.length === 1 ? "A source needs attention" : "Sources need attention"}
                </h2>
                <ul class="items">
                  ${failing.map(
                    (s) =>
                      html`<li>
                        <a href="/sources/${s.id}"><strong>${s.name}</strong></a>
                        <p class="error">${s.lastError}</p>
                        ${s.lastPolledAt ? html`<p class="muted">Last tried ${formatTime(s.lastPolledAt)}</p>` : null}
                      </li>`,
                  )}
                </ul>
              </section>`
        }
        ${
          editions.length === 0
            ? html`<p>
                To get started, <a href="/sources">add a source</a> for your newsletters, then
                <a href="/editions">create an edition</a> to collect them into an EPUB.
              </p>`
            : html`<h2>Your editions</h2>
                <ul class="items">
                  ${editions.map((e) => {
                    const tz =
                      e.trigger.schedule.kind === "none" ? null : e.trigger.schedule.timeZone;
                    const when = (ms: number) => (tz ? formatLocal(ms, tz) : formatTime(ms));
                    const waiting = deps.repo.systemCountUnsent(e.id);
                    return html`<li>
                      <a href="/editions/${e.id}"><strong>${e.name}</strong></a>
                      ${e.enabled ? null : html` <span class="badge">paused</span>`}
                      <p class="muted">${describeTrigger(e)}</p>
                      <p>${runLine(e.id, deps.repo.listRuns(user.id, e.id, 1)[0], when)}</p>
                      <p class="muted">
                        ${waiting === 0 ? "No new items waiting" : `${waiting} new item${waiting === 1 ? "" : "s"} waiting`}
                      </p>
                    </li>`;
                  })}
                </ul>`
        }
        ${
          sources.length === 0 || editions.length === 0
            ? null
            : html`<p class="muted">
                ${sources.length} source${sources.length === 1 ? "" : "s"} ·
                <a href="/sources">manage sources</a>
              </p>`
        }`,
    });
  });

  router.get("/sign-in", async ({ req, url }) => {
    const next = safeNext(url.searchParams.get("next"));
    if (await currentSession(auth, req)) return redirect(next);
    return renderPage(assets, {
      title: "Sign in",
      page: "sign-in",
      body: html`<section class="narrow">
        <h1>Sign in</h1>
        ${
          url.searchParams.has("sig") && url.searchParams.has("client_id")
            ? html`<p>
                <strong>An app wants to connect to your account.</strong> Sign in first; you'll be
                asked to approve it next.
              </p>`
            : null
        }
        <p>Use the passkey you created for this site, on this device or on your phone.</p>
        <form id="sign-in" data-next="${next}">
          <label for="username">Email</label>
          <input
            id="username"
            name="username"
            type="text"
            autocomplete="username webauthn"
            autocapitalize="none"
            spellcheck="false"
            placeholder="Optional"
          />
          <button type="submit">Sign in with a passkey</button>
          <p class="error" role="alert" hidden></p>
        </form>
        <p class="muted">No account yet? Ask an admin for an invite link.</p>
      </section>`,
    });
  });

  router.get("/invite/:token", async ({ req, params, info }) => {
    // The page reveals whether a token is live, so limit guessing per client.
    const wait = deps.limiter.hit(`invite-page:${info.ip}`, INVITE_PAGE_LIMIT);
    if (wait) return tooManyRequests(wait);
    const invite = findLiveInvite(db, params.token);
    if (!invite) {
      return renderPage(assets, {
        title: "Invite not valid",
        page: "invite-invalid",
        status: 410,
        body: html`<section class="narrow">
          <h1>This invite can't be used</h1>
          <p>
            It may have expired, been used already, or been revoked. Ask an admin for a new one.
          </p>
        </section>`,
      });
    }
    const session = await currentSession(auth, req);
    if (invite.purpose === "recover") {
      const owner = db.prepare(`SELECT email FROM "user" WHERE id = ?`).get(invite.userId) as
        | { email: string }
        | undefined;
      return renderPage(assets, {
        title: "Add a passkey",
        page: "invite",
        user: session?.user,
        body: html`<section class="narrow">
          <h1>Add a new passkey</h1>
          <p>
            This link adds a passkey to <strong>${owner?.email ?? "your account"}</strong>. Your
            existing passkeys keep working.
          </p>
          <form id="invite" data-token="${params.token}" data-purpose="recover">
            <button type="submit">Create passkey</button>
            <p class="error" role="alert" hidden></p>
          </form>
        </section>`,
      });
    }
    if (session) {
      return renderPage(assets, {
        title: "You're invited",
        page: "invite-signed-in",
        user: session.user,
        body: html`<section class="narrow">
          <h1>You're already signed in</h1>
          <p>
            You're signed in as <strong>${session.user.email}</strong>. To create a new account with
            this invite, sign out first and open the link again.
          </p>
          <p><button type="button" data-action="sign-out">Sign out</button></p>
        </section>`,
      });
    }
    return renderPage(assets, {
      title: "You're invited",
      page: "invite",
      body: html`<section class="narrow">
        <h1>You're invited</h1>
        <p>
          Create an account with a passkey. There's no password: your device unlocks it with Face
          ID, a fingerprint or your screen lock.
        </p>
        <form id="invite" data-token="${params.token}" data-purpose="signup">
          <label for="name">Name</label>
          <input id="name" name="name" type="text" autocomplete="name" required maxlength="100" />
          <label for="email">Email</label>
          ${
            invite.email
              ? html`<input
                  id="email"
                  name="email"
                  type="email"
                  value="${invite.email}"
                  readonly
                />`
              : html`<input
                  id="email"
                  name="email"
                  type="email"
                  autocomplete="email"
                  autocapitalize="none"
                  required
                  maxlength="254"
                />`
          }
          <button type="submit">Create account</button>
          <p class="error" role="alert" hidden></p>
        </form>
      </section>`,
    });
  });

  router.get("/account", async ({ req }) => {
    const session = await currentSession(auth, req);
    if (!session) return redirect("/sign-in?next=%2Faccount");
    const { user } = session;
    const passkeys = db
      .prepare(
        "SELECT id, name, deviceType, backedUp, createdAt FROM passkey WHERE userId = ? ORDER BY createdAt",
      )
      .all(user.id) as unknown as PasskeyRow[];
    const sessions = db
      .prepare(
        `SELECT id, userAgent, ipAddress, createdAt, updatedAt FROM "session"
         WHERE userId = ? AND expiresAt > ? ORDER BY updatedAt DESC`,
      )
      .all(user.id, new Date().toISOString()) as unknown as SessionRow[];
    const onlyOne = passkeys.length <= 1;
    return renderPage(assets, {
      title: "Account",
      page: "account",
      user,
      body: html`<h1>Account</h1>
        <section>
          <dl class="profile">
            <dt>Name</dt>
            <dd>${user.name}</dd>
            <dt>Email</dt>
            <dd>${user.email}</dd>
            ${
              user.role === "admin"
                ? html`<dt>Role</dt>
                    <dd>Admin</dd>`
                : null
            }
          </dl>
        </section>

        <section>
          <h2>Passkeys</h2>
          <ul class="items" id="passkeys">
            ${passkeys.map(
              (p) =>
                html`<li>
                  <form class="rename-passkey" data-id="${p.id}">
                    <label class="visually-hidden" for="pk-${p.id}">Passkey name</label>
                    <input
                      id="pk-${p.id}"
                      name="name"
                      type="text"
                      value="${p.name ?? ""}"
                      placeholder="Unnamed passkey"
                      maxlength="100"
                      required
                    />
                    <button type="submit" class="secondary">Rename</button>
                    <button
                      type="button"
                      class="danger"
                      data-action="delete-passkey"
                      data-id="${p.id}"
                      ${onlyOne ? html`disabled title="You need at least one passkey"` : null}
                    >
                      Delete
                    </button>
                  </form>
                  <p class="muted">
                    Added
                    ${formatDate(p.createdAt)}${p.backedUp ? " · synced" : ""}${p.deviceType === "singleDevice" ? " · this device only" : ""}
                  </p>
                </li>`,
            )}
          </ul>
          <form id="add-passkey" class="inline">
            <label class="visually-hidden" for="new-passkey-name">New passkey name</label>
            <input
              id="new-passkey-name"
              name="name"
              type="text"
              placeholder="Name, e.g. Work laptop"
              maxlength="100"
            />
            <button type="submit">Add a passkey</button>
          </form>
          <p class="error" role="alert" id="passkey-error" hidden></p>
        </section>

        <section>
          <h2>Sessions</h2>
          <ul class="items">
            ${sessions.map(
              (s) =>
                html`<li>
                  <strong>${describeAgent(s.userAgent)}</strong
                  >${s.id === session.session.id ? html` <span class="badge">This device</span>` : null}
                  <p class="muted">
                    Signed in ${formatDate(s.createdAt)} · last active
                    ${formatDate(s.updatedAt)}${s.ipAddress ? ` · ${s.ipAddress}` : ""}
                  </p>
                </li>`,
            )}
          </ul>
          <button
            type="button"
            class="secondary"
            data-action="revoke-other-sessions"
            ${sessions.length <= 1 ? html`disabled` : null}
          >
            Sign out other sessions
          </button>
          <p class="error" role="alert" id="session-error" hidden></p>
        </section>

        ${connectedAppsSection(connectedApps(db, user.id), deps.publicUrl)}`,
    });
  });
}
