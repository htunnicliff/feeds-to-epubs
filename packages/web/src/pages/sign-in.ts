import { authClient, errorMessage } from "../auth-client.ts";
import { busy, NO_PASSKEYS, showError, supportsPasskeys } from "../ui.ts";

export function signInPage(): void {
  const form = document.querySelector<HTMLFormElement>("#sign-in");
  if (!form) return;
  const error = form.querySelector(".error");
  const next = form.dataset.next ?? "/";
  // While an app is connecting, Better Auth answers sign-in with the next
  // step (the consent page) and the auth client navigates there itself.
  const connecting = new URLSearchParams(window.location.search).has("sig");
  const done = () => {
    if (!connecting) window.location.assign(next);
  };

  if (!supportsPasskeys()) {
    showError(error, NO_PASSKEYS);
    return;
  }

  // Conditional mediation: offer saved passkeys in the username field's autofill.
  void (async () => {
    if (!(await PublicKeyCredential.isConditionalMediationAvailable?.())) return;
    const result = await authClient.signIn.passkey({ autoFill: true });
    if (!result.error) done();
  })();

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void busy(form, async () => {
      showError(error, null);
      const result = await authClient.signIn.passkey();
      const message = errorMessage(result);
      if (message) showError(error, message);
      else done();
    });
  });
}
