import { type Invite, listInvites } from "../auth/invites.ts";
import { redirect, text } from "../http/body.ts";
import type { Router } from "../http/router.ts";
import { html } from "./html.ts";
import { formatDate, renderPage } from "./layout.ts";
import { currentSession, type PagesDeps } from "./context.ts";

interface AdminUserRow {
  id: string;
  name: string;
  email: string;
  role: string | null;
  banned: number | null;
  createdAt: string;
  lastSignInAt: string | null;
}

export function inviteStatus(invite: Invite, now = Date.now()): string {
  if (invite.revokedAt) return "revoked";
  if (invite.usedAt) return "used";
  if (invite.expiresAt <= now) return "expired";
  return "live";
}

/** The admin page. Every admin action is also checked by its API endpoint. */
export function registerAdminPages(router: Router, deps: PagesDeps): void {
  const { db, auth, assets } = deps;

  router.get("/admin", async ({ req }) => {
    const session = await currentSession(auth, req);
    if (!session) return redirect("/sign-in?next=%2Fadmin");
    // Non-admins get the same answer as for a page that doesn't exist.
    if (session.user.role !== "admin") return text("Not found", 404);

    const users = db
      .prepare(
        `SELECT id, name, email, role, banned, createdAt, lastSignInAt FROM "user" ORDER BY createdAt`,
      )
      .all() as unknown as AdminUserRow[];
    const emailById = new Map(users.map((u) => [u.id, u.email]));
    const invites = listInvites(db);
    const now = Date.now();

    return renderPage(assets, {
      title: "Admin",
      page: "admin",
      user: session.user,
      body: html`<h1>Admin</h1>
        <section>
          <h2>New invite</h2>
          <form id="create-invite">
            <fieldset class="choice">
              <legend>Invite to</legend>
              <label
                ><input type="radio" name="purpose" value="signup" checked /> Create an
                account</label
              >
              <label
                ><input type="radio" name="purpose" value="recover" /> Add a passkey to an existing
                account</label
              >
            </fieldset>
            <div data-when="signup">
              <label for="invite-email">Email (optional, fixes the account's email)</label>
              <input
                id="invite-email"
                name="email"
                type="email"
                autocapitalize="none"
                maxlength="254"
              />
              <label class="check"
                ><input type="checkbox" name="admin" /> Make this user an admin</label
              >
            </div>
            <div data-when="recover" hidden>
              <label for="invite-user">User</label>
              <select id="invite-user" name="userId">
                ${users.map((u) => html`<option value="${u.id}">${u.name} (${u.email})</option>`)}
              </select>
            </div>
            <button type="submit">Create invite</button>
            <p class="error" role="alert" hidden></p>
          </form>
          <div id="invite-result" class="result" hidden>
            <p>
              Send this link to the person. It works once, expires in 48 hours, and won't be shown
              again.
            </p>
            <div class="copy">
              <label class="visually-hidden" for="invite-url">Invite link</label>
              <input id="invite-url" type="text" readonly />
              <button type="button" class="secondary" data-action="copy">Copy</button>
            </div>
          </div>
        </section>

        <section>
          <h2>Invites</h2>
          ${
            invites.length === 0
              ? html`<p class="muted">No invites yet.</p>`
              : html`<ul class="items">
                  ${invites.map((i) => {
                    const status = inviteStatus(i, now);
                    const target =
                      i.purpose === "recover"
                        ? `Recovery for ${emailById.get(i.userId ?? "") ?? "a deleted user"}`
                        : `${i.role === "admin" ? "Admin signup" : "Signup"}${i.email ? ` for ${i.email}` : ""}`;
                    return html`<li class="row">
                      <div>
                        <strong>${target}</strong>
                        <span class="badge status-${status}">${status}</span>
                        <p class="muted">
                          Created
                          ${formatDate(i.createdAt)}${status === "live" ? ` · expires ${formatDate(i.expiresAt)}` : ""}${i.usedBy ? ` · used by ${emailById.get(i.usedBy) ?? "a deleted user"}` : ""}
                        </p>
                      </div>
                      ${
                        status === "live"
                          ? html`<button
                              type="button"
                              class="danger"
                              data-action="revoke-invite"
                              data-id="${i.id}"
                            >
                              Revoke
                            </button>`
                          : null
                      }
                    </li>`;
                  })}
                </ul>`
          }
          <p class="error" role="alert" id="invites-error" hidden></p>
        </section>

        <section>
          <h2>Users</h2>
          <ul class="items">
            ${users.map((u) => {
              const self = u.id === session.user.id;
              return html`<li class="row">
                <div>
                  <strong>${u.name}</strong
                  >${u.role === "admin" ? html` <span class="badge">admin</span>` : null}${u.banned ? html` <span class="badge status-revoked">banned</span>` : null}${self ? html` <span class="badge">you</span>` : null}
                  <p class="muted">
                    ${u.email} · joined ${formatDate(u.createdAt)} · last sign-in
                    ${formatDate(u.lastSignInAt) || "never"}
                  </p>
                </div>
                <div class="actions">
                  <button
                    type="button"
                    class="secondary"
                    data-action="revoke-user-sessions"
                    data-id="${u.id}"
                    ${self ? html`disabled title="Use your account page"` : null}
                  >
                    Sign out
                  </button>
                  ${
                    u.banned
                      ? html`<button
                          type="button"
                          class="secondary"
                          data-action="unban-user"
                          data-id="${u.id}"
                        >
                          Unban
                        </button>`
                      : html`<button
                          type="button"
                          class="danger"
                          data-action="ban-user"
                          data-id="${u.id}"
                          ${self ? html`disabled title="You can't ban yourself"` : null}
                        >
                          Ban
                        </button>`
                  }
                </div>
              </li>`;
            })}
          </ul>
          <p class="error" role="alert" id="users-error" hidden></p>
        </section>`,
    });
  });
}
