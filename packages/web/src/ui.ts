/** Small DOM helpers shared by the page modules. */

export function showError(el: Element | null, message: string | null): void {
  if (!(el instanceof HTMLElement)) return;
  el.textContent = message ?? "";
  el.hidden = !message;
}

/** Disable a form's controls while `task` runs. */
export async function busy<T>(form: HTMLFormElement | HTMLButtonElement, task: () => Promise<T>) {
  const controls =
    form instanceof HTMLFormElement
      ? [...form.querySelectorAll<HTMLButtonElement | HTMLInputElement>("button, input")]
      : [form];
  const was = controls.map((c) => c.disabled);
  controls.forEach((c) => (c.disabled = true));
  form.setAttribute("aria-busy", "true");
  try {
    return await task();
  } finally {
    controls.forEach((c, i) => (c.disabled = was[i]));
    form.removeAttribute("aria-busy");
  }
}

export function supportsPasskeys(): boolean {
  return typeof window.PublicKeyCredential === "function";
}

export const NO_PASSKEYS =
  "This browser doesn't support passkeys. Try an up-to-date Safari, Chrome, Edge or Firefox.";

/** A form field's trimmed text value ("" when missing or a file). */
export function formText(form: HTMLFormElement, name: string): string {
  const value = new FormData(form).get(name);
  return typeof value === "string" ? value.trim() : "";
}

/**
 * POST JSON to a Better Auth endpoint under /api/auth. Returns an error
 * message, or null on success, plus the parsed body.
 */
export async function postAuth(
  path: string,
  body: unknown,
): Promise<{ error: string | null; data: unknown }> {
  try {
    const res = await fetch(`/api/auth${path}`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const data: unknown = await res.json().catch(() => null);
    if (res.ok) return { error: null, data };
    const message =
      data && typeof data === "object" && "message" in data && typeof data.message === "string"
        ? data.message
        : `Request failed (${res.status})`;
    return { error: message, data: null };
  } catch {
    return { error: "Couldn't reach the server. Check your connection and try again.", data: null };
  }
}
