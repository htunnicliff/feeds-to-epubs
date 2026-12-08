// Browser client for the server-rendered pages. Each page picks its module
// from <body data-page>. No inline scripts: the CSP is `script-src 'self'`.
import "@fontsource-variable/geist";
import "@fontsource-variable/geist-mono";
import "./style.css";
import { authClient } from "./auth-client.ts";
import { accountPage } from "./pages/account.ts";
import { adminPage } from "./pages/admin.ts";
import { connectPage } from "./pages/connect.ts";
import { editionPage } from "./pages/edition.ts";
import { invitePage } from "./pages/invite.ts";
import { signInPage } from "./pages/sign-in.ts";

const pages: Record<string, () => void> = {
  "sign-in": signInPage,
  invite: invitePage,
  account: accountPage,
  admin: adminPage,
  edition: editionPage,
  connect: connectPage,
};

function start(): void {
  document.documentElement.dataset.js = "1";
  for (const button of document.querySelectorAll<HTMLButtonElement>("[data-action=sign-out]")) {
    button.addEventListener("click", () => {
      button.disabled = true;
      void authClient.signOut().finally(() => window.location.assign("/sign-in"));
    });
  }
  // Forms that need a confirmation before they submit.
  for (const form of document.querySelectorAll<HTMLFormElement>("form[data-confirm]")) {
    form.addEventListener("submit", (event) => {
      if (!window.confirm(form.dataset.confirm ?? "Are you sure?")) event.preventDefault();
    });
  }
  pages[document.body.dataset.page ?? ""]?.();
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
else start();
