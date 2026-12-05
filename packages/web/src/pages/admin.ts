import { busy, formText, postAuth, showError } from "../ui.ts";

const reload = () => window.location.reload();

export function adminPage(): void {
  setUpCreateInvite();

  const actions: Record<string, { path: string; confirm?: string; errorEl: string }> = {
    "revoke-invite": {
      path: "/invite/revoke",
      confirm: "Revoke this invite? The link will stop working.",
      errorEl: "#invites-error",
    },
    "ban-user": {
      path: "/admin/ban-user",
      confirm: "Ban this user? They will be signed out and can't sign in until unbanned.",
      errorEl: "#users-error",
    },
    "unban-user": { path: "/admin/unban-user", errorEl: "#users-error" },
    "revoke-user-sessions": {
      path: "/admin/revoke-user-sessions",
      confirm: "Sign this user out on every device?",
      errorEl: "#users-error",
    },
  };

  for (const [action, spec] of Object.entries(actions)) {
    for (const button of document.querySelectorAll<HTMLButtonElement>(`[data-action=${action}]`)) {
      button.addEventListener("click", () => {
        if (spec.confirm && !window.confirm(spec.confirm)) return;
        const id = button.dataset.id ?? "";
        const body = action === "revoke-invite" ? { id } : { userId: id };
        void busy(button, async () => {
          const errorEl = document.querySelector(spec.errorEl);
          showError(errorEl, null);
          const { error } = await postAuth(spec.path, body);
          if (error) showError(errorEl, error);
          else reload();
        });
      });
    }
  }
}

function setUpCreateInvite(): void {
  const form = document.querySelector<HTMLFormElement>("#create-invite");
  const result = document.querySelector<HTMLElement>("#invite-result");
  const urlInput = document.querySelector<HTMLInputElement>("#invite-url");
  if (!form || !result || !urlInput) return;
  const error = form.querySelector(".error");

  const sync = () => {
    const purpose = formText(form, "purpose");
    for (const el of form.querySelectorAll<HTMLElement>("[data-when]"))
      el.hidden = el.dataset.when !== purpose;
  };
  form.addEventListener("change", sync);
  sync();

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!form.reportValidity()) return;
    const purpose = formText(form, "purpose");
    const email = formText(form, "email");
    const admin = new FormData(form).has("admin");
    const body =
      purpose === "recover"
        ? { purpose, userId: formText(form, "userId") }
        : { purpose, role: admin ? "admin" : "user", ...(email ? { email } : {}) };
    void busy(form, async () => {
      showError(error, null);
      const { error: message, data } = await postAuth("/invite/create", body);
      if (
        message ||
        !data ||
        typeof data !== "object" ||
        !("url" in data) ||
        typeof data.url !== "string"
      ) {
        showError(error, message);
        return;
      }
      urlInput.value = data.url;
      result.hidden = false;
      urlInput.select();
      form.reset();
      sync();
    });
  });

  const copy = result.querySelector<HTMLButtonElement>("[data-action=copy]");
  copy?.addEventListener("click", () => {
    void (async () => {
      try {
        await navigator.clipboard.writeText(urlInput.value);
        copy.textContent = "Copied";
      } catch {
        urlInput.select();
        copy.textContent = "Press Ctrl+C or ⌘C";
      }
    })();
  });
}
