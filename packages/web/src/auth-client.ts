import { passkeyClient } from "@better-auth/passkey/client";
import { createAuthClient } from "better-auth/client";

export const authClient = createAuthClient({
  baseURL: window.location.origin,
  basePath: "/api/auth",
  plugins: [passkeyClient()],
});

export type AuthResult = { error: { message?: string; code?: string } | null };

/** Turn a Better Auth result into a message for the user, or null on success. */
export function errorMessage(result: AuthResult): string | null {
  if (!result.error) return null;
  const { code, message } = result.error;
  if (code === "ERROR_CEREMONY_ABORTED" || code === "AUTH_CANCELLED")
    return "The passkey prompt was closed. Try again when you're ready.";
  if (code === "ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED")
    return "This device already has a passkey for this account.";
  return message || "Something went wrong. Please try again.";
}
