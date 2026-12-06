import { authClient, errorMessage } from "../auth-client.ts";
import { busy, showError } from "../ui.ts";

/** Consent page for a connecting app: Allow or Deny, then on to the app. */
export function connectPage(): void {
  const form = document.querySelector<HTMLFormElement>("#consent");
  if (!form) return;
  const error = form.querySelector(".error");
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const accept = (event.submitter as HTMLButtonElement | null)?.value === "true";
    void busy(form, async () => {
      showError(error, null);
      // The client adds the signed request and follows the redirect back to the app.
      const message = errorMessage(await authClient.oauth2.consent({ accept }));
      if (message) showError(error, message);
    });
  });
}
