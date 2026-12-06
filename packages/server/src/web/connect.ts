import type { Db } from "../db/db.ts";
import { readParams, redirect, text } from "../http/body.ts";
import type { Router } from "../http/router.ts";
import { requireSession, type PagesDeps } from "./context.ts";
import { html, type SafeHtml } from "./html.ts";
import { formatDate, renderPage } from "./layout.ts";

interface ConnectedApp {
  clientId: string;
  name: string | null;
  uri: string | null;
  scopes: string;
  createdAt: string | number;
}

const SCOPE_TEXT: Record<string, string> = {
  openid: "Know which account you signed in with",
  profile: "See your name",
  offline_access: "Stay connected until you disconnect it",
};

/** Apps (e.g. Claude) the user has approved, newest first. */
export function connectedApps(db: Db, userId: string): ConnectedApp[] {
  return db
    .prepare(
      `SELECT c.clientId, k.name, k.uri, c.scopes, c.createdAt
       FROM oauthConsent c JOIN oauthClient k ON k.clientId = c.clientId
       WHERE c.userId = ? ORDER BY c.createdAt DESC`,
    )
    .all(userId) as unknown as ConnectedApp[];
}

/** Whether the user still allows this client (checked on every MCP request). */
export function hasConsent(db: Db, userId: string, clientId: string): boolean {
  return (
    db
      .prepare("SELECT 1 FROM oauthConsent WHERE userId = ? AND clientId = ? LIMIT 1")
      .get(userId, clientId) !== undefined
  );
}

/** Forget the approval and its refresh tokens. Access tokens stop working at once (hasConsent). */
export function disconnectApp(db: Db, userId: string, clientId: string): boolean {
  db.prepare("DELETE FROM oauthRefreshToken WHERE userId = ? AND clientId = ?").run(
    userId,
    clientId,
  );
  db.prepare("DELETE FROM oauthAccessToken WHERE userId = ? AND clientId = ?").run(
    userId,
    clientId,
  );
  return (
    (db.prepare("DELETE FROM oauthConsent WHERE userId = ? AND clientId = ?").run(userId, clientId)
      .changes as number) > 0
  );
}

function appLabel(app: { name: string | null; uri: string | null; clientId: string }): string {
  return app.name?.trim() || (app.uri ? new URL(app.uri).hostname : "An unnamed app");
}

export function connectedAppsSection(apps: ConnectedApp[], publicUrl: URL): SafeHtml {
  return html`<section>
    <h2>Connected apps</h2>
    ${
      apps.length === 0
        ? html`<p class="muted">
            None. To use this site from Claude, add
            <code>${new URL("/mcp", publicUrl).href}</code> as a custom connector in Claude's
            settings.
          </p>`
        : html`<ul class="items">
            ${apps.map(
              (a) =>
                html`<li>
                  <strong>${appLabel(a)}</strong>
                  <p class="muted">Connected ${formatDate(a.createdAt)}</p>
                  <form
                    class="inline"
                    method="post"
                    action="/account/apps/disconnect"
                    data-confirm="Disconnect ${appLabel(a)}? It will need your approval again."
                  >
                    <input type="hidden" name="client_id" value="${a.clientId}" />
                    <button type="submit" class="secondary">Disconnect</button>
                  </form>
                </li>`,
            )}
          </ul>`
    }
  </section>`;
}

export function registerConnectPages(router: Router, deps: PagesDeps): void {
  const { auth, assets, db } = deps;

  // Consent page for OAuth clients (the Claude connector). Better Auth sends
  // the browser here with a signed copy of the authorization request; the
  // page script posts the answer to /api/auth/oauth2/consent.
  router.get("/connect", async ({ req, url }) => {
    const session = await requireSession(auth, req, url);
    if (session instanceof Response) return session;
    const clientId = url.searchParams.get("client_id");
    if (!clientId || !url.searchParams.get("sig")) return text("Not found", 404);
    const client = (await auth.api
      .getOAuthClientPublic({ query: { client_id: clientId }, headers: req.headers })
      .catch(() => null)) as { client_name?: string; client_uri?: string } | null;
    if (!client) return text("Unknown app", 404);
    const name = appLabel({
      name: client.client_name ?? null,
      uri: client.client_uri ?? null,
      clientId,
    });
    const scopes = (url.searchParams.get("scope") ?? "").split(" ").filter(Boolean);
    return renderPage(assets, {
      title: `Connect ${name}`,
      page: "connect",
      user: session.user,
      body: html`<section class="narrow">
        <h1>Connect ${name}?</h1>
        <p>
          ${name} wants to use your account, ${session.user.email}. It will be able to list your
          editions and their runs, and build and send an edition (to your Kindle, for example).
        </p>
        <ul>
          ${scopes.map((s) => (SCOPE_TEXT[s] ? html`<li>${SCOPE_TEXT[s]}</li>` : null))}
        </ul>
        ${client.client_uri ? html`<p class="muted">From ${new URL(client.client_uri).hostname}</p>` : null}
        <p class="muted">You can disconnect it at any time from your account page.</p>
        <form id="consent">
          <button type="submit" name="accept" value="true">Allow</button>
          <button type="submit" name="accept" value="false" class="secondary">Deny</button>
          <p class="error" role="alert" hidden></p>
        </form>
      </section>`,
    });
  });

  router.post("/account/apps/disconnect", async ({ req, url }) => {
    const session = await requireSession(auth, req, url);
    if (session instanceof Response) return session;
    const clientId = (await readParams(req)).get("client_id") ?? "";
    if (!disconnectApp(db, session.user.id, clientId)) return text("Not found", 404);
    return redirect("/account");
  });
}
