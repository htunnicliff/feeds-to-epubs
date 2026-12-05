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
