import { verifyNextLink } from "../core/nextlink.ts";
import { LINK_TRIGGER } from "../core/pipeline.ts";
import type { Router } from "../http/router.ts";
import { type RateLimitRule, tooManyRequests } from "../http/security.ts";
import type { PagesDeps } from "./context.ts";
import { html, type SafeHtml } from "./html.ts";
import { renderPage } from "./layout.ts";

/** Opening links is cheap to do by accident (a stuck tap, a reload), so allow a few. */
export const NEXT_LINK_LIMIT: RateLimitRule = { max: 30, windowMs: 10 * 60_000 };

/**
 * The next-edition link: `GET /next/:token`. It has no session (it's opened
 * in the Kindle's own browser), so the token is the credential. Opening it
 * starts the edition's next build and sends the book; the build skips by
 * itself when there's nothing new, and then waits (see Pipeline.execute).
 * The token is signed, not stored (core/nextlink.ts). Everything it can do
 * is something the owner already allowed: send their own edition to their
 * own delivery target.
 */
export function registerNextPages(router: Router, deps: PagesDeps): void {
  const { assets, repo, pipeline, limiter, linkSecret } = deps;

  function message(status: number, title: string, body: SafeHtml): Response {
    const res = renderPage(assets, {
      title,
      page: "next",
      status,
      body: html`<h1>${title}</h1>
        ${body}`,
    });
    res.headers.set("cache-control", "no-store");
    return res;
  }

  router.get("/next/:token", ({ req, params, info }) => {
    // Link checkers and prefetchers send HEAD: answer without doing anything.
    if (req.method === "HEAD") return new Response(null, { status: 200 });
    const wait = limiter.hit(`next-link:${info.ip}`, NEXT_LINK_LIMIT);
    if (wait) return tooManyRequests(wait);
    const signed = verifyNextLink(linkSecret, params.token);
    const edition = signed && repo.systemGetEdition(signed.editionId);
    // A replaced link keeps a valid signature but an old epoch.
    if (!edition || edition.linkEpoch !== signed.epoch)
      return message(
        404,
        "Link not valid",
        html`<p>
          This link has expired or was replaced. Open the newest book on your Kindle, or ask for one
          from the web app.
        </p>`,
      );
    if (!edition.enabled)
      return message(
        409,
        "Edition paused",
        html`<p>“${edition.name}” is paused, so nothing was sent. Resume it in the web app.</p>`,
      );
    if (!pipeline.startInBackground(edition, LINK_TRIGGER))
      return message(
        200,
        "Already on its way",
        html`<p>“${edition.name}” is being built right now. It will arrive shortly.</p>`,
      );
    return message(
      200,
      "Next edition requested",
      html`<p>
        Building the next “${edition.name}”. It should reach your Kindle in a few minutes. If
        nothing new has arrived yet, it will be sent as soon as something does.
      </p>`,
    );
  });
}
