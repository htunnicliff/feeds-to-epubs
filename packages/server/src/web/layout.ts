import { html as htmlResponse } from "../http/body.ts";
import { DEV_CSP } from "../http/security.ts";
import type { WebAssets } from "./assets.ts";
import { html, type SafeHtml } from "./html.ts";

export const APP_NAME = "Feeds to EPUBs";

export interface PageUser {
  id: string;
  name: string;
  email: string;
  role?: string | null;
}

export interface PageOptions {
  title: string;
  /** Selects the client-side module: `<body data-page="...">`. */
  page: string;
  body: SafeHtml;
  user?: PageUser | null;
  status?: number;
  /** Reload the page every N seconds (for a run in progress). */
  refreshSeconds?: number;
}

export function renderPage(assets: WebAssets, opts: PageOptions): Response {
  const doc = html`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="robots" content="noindex, nofollow" />
        <meta name="color-scheme" content="light dark" />
        ${opts.refreshSeconds ? html`<meta http-equiv="refresh" content="${opts.refreshSeconds}" />` : null}
        <title>${opts.title} · ${APP_NAME}</title>
        <link rel="icon" href="data:," />
        ${assets.styles.map((href) => html`<link rel="stylesheet" href="${href}" />`)}
        ${assets.scripts.map((src) => html`<script type="module" src="${src}"></script>`)}
      </head>
      <body data-page="${opts.page}">
        <div class="frame">
          <header class="site">
            <a class="brand" href="/"><span class="mark" aria-hidden="true"></span>${APP_NAME}</a>
            ${
              opts.user
                ? html`<nav>
                    <a href="/editions">Editions</a>
                    <a href="/sources">Sources</a>
                    ${opts.user.role === "admin" ? html`<a href="/admin">Admin</a>` : null}
                    <a href="/account">Account</a>
                    <button type="button" class="link" data-action="sign-out">Sign out</button>
                  </nav>`
                : null
            }
          </header>
          <main>${opts.body}</main>
          <noscript
            ><p class="notice">
              Passkeys need JavaScript. Please enable it for this site.
            </p></noscript
          >
          <footer class="site" aria-hidden="true"></footer>
        </div>
      </body>
    </html> `;
  const headers: Record<string, string> = {};
  if (assets.dev) headers["content-security-policy"] = DEV_CSP;
  return htmlResponse(doc.value, { status: opts.status ?? 200, headers });
}

/** `YYYY-MM-DD` for an ISO string or epoch ms; "" for missing or invalid values. */
export function formatDate(value: string | number | null | undefined): string {
  if (value === null || value === undefined || value === "") return "";
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? "" : d.toISOString().slice(0, 10);
}
