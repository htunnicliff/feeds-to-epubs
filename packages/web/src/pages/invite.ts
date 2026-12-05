import { authClient, errorMessage } from "../auth-client.ts";
import { busy, formText, NO_PASSKEYS, showError, supportsPasskeys } from "../ui.ts";

export function invitePage(): void {
  const form = document.querySelector<HTMLFormElement>("#invite");
  if (!form) return;
  const error = form.querySelector(".error");
  if (!supportsPasskeys()) {
    showError(error, NO_PASSKEYS);
    return;
  }
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!form.reportValidity()) return;
    const context =
      form.dataset.purpose === "signup"
        ? {
            token: form.dataset.token,
            name: formText(form, "name"),
            email: formText(form, "email"),
          }
        : { token: form.dataset.token };
    void busy(form, async () => {
      showError(error, null);
      const result = await authClient.passkey.addPasskey({
        context: JSON.stringify(context),
        createSession: true,
      });
      const message = errorMessage(result);
      if (message) showError(error, message);
      else window.location.assign("/");
    });
  });
}
