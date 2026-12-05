import { authClient, errorMessage } from "../auth-client.ts";
import { busy, formText, showError } from "../ui.ts";

const reload = () => window.location.reload();

export function accountPage(): void {
  const passkeyError = document.querySelector("#passkey-error");
  const sessionError = document.querySelector("#session-error");

  const add = document.querySelector<HTMLFormElement>("#add-passkey");
  add?.addEventListener("submit", (event) => {
    event.preventDefault();
    const name = formText(add, "name");
    void busy(add, async () => {
      showError(passkeyError, null);
      const result = await authClient.passkey.addPasskey(name ? { name } : {});
      const message = errorMessage(result);
      if (message) showError(passkeyError, message);
      else reload();
    });
  });

  for (const form of document.querySelectorAll<HTMLFormElement>("form.rename-passkey")) {
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const id = form.dataset.id ?? "";
      const name = formText(form, "name");
      void busy(form, async () => {
        showError(passkeyError, null);
        const message = errorMessage(await authClient.passkey.updatePasskey({ id, name }));
        if (message) showError(passkeyError, message);
        else reload();
      });
    });
  }

  for (const button of document.querySelectorAll<HTMLButtonElement>(
    "[data-action=delete-passkey]",
  )) {
    button.addEventListener("click", () => {
      if (!window.confirm("Delete this passkey? It will stop working for this account.")) return;
      void busy(button, async () => {
        showError(passkeyError, null);
        const id = button.dataset.id ?? "";
        const message = errorMessage(await authClient.passkey.deletePasskey({ id }));
        if (message) showError(passkeyError, message);
        else reload();
      });
    });
  }

  const revoke = document.querySelector<HTMLButtonElement>("[data-action=revoke-other-sessions]");
  revoke?.addEventListener("click", () => {
    void busy(revoke, async () => {
      showError(sessionError, null);
      const message = errorMessage(await authClient.revokeOtherSessions());
      if (message) showError(sessionError, message);
      else reload();
    });
  });
}
