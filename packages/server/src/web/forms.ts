import * as z from "zod";
import { escapeHtml, html, raw, type SafeHtml } from "./html.ts";

/**
 * Plugin config forms, generated from the plugin's zod schema through
 * `z.toJSONSchema`. Supported fields: string (incl. email/url formats),
 * number, integer, boolean, enum and arrays of strings. The same zod schema
 * validates the submission on the server.
 */
export type FieldKind = "string" | "number" | "integer" | "boolean" | "enum" | "string-array";

export interface Field {
  name: string;
  kind: FieldKind;
  label: string;
  description?: string;
  required: boolean;
  default?: unknown;
  options?: string[];
  format?: "email" | "uri";
  min?: number;
  max?: number;
  maxLength?: number;
}

interface JsonSchemaProp {
  type?: string;
  format?: string;
  title?: string;
  description?: string;
  default?: unknown;
  enum?: unknown[];
  items?: { type?: string };
  minimum?: number;
  maximum?: number;
  maxLength?: number;
}

/** Words kept in capitals when a field name becomes a label. */
const ACRONYMS = new Set(["api", "url", "id", "jmap", "imap", "smtp", "rss", "html", "epub", "ip"]);

/** `sessionUrl` → "Session URL", `apiToken` → "API token", `max_per_pull` → "Max per pull". */
export function humanize(name: string): string {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => (ACRONYMS.has(w) ? w.toUpperCase() : w));
  const label = words.join(" ");
  return label.charAt(0).toUpperCase() + label.slice(1);
}

/** Describe a plugin config schema as form fields. Throws on unsupported shapes. */
export function schemaFields(schema: z.ZodType): Field[] {
  const json = z.toJSONSchema(schema, { io: "input", unrepresentable: "throw" }) as {
    type?: string;
    properties?: Record<string, JsonSchemaProp>;
    required?: string[];
  };
  if (json.type !== "object") throw new Error("Plugin config must be a z.object()");
  const required = new Set(json.required ?? []);
  return Object.entries(json.properties ?? {}).map(([name, p]) => {
    const base = {
      name,
      label: p.title ?? humanize(name),
      description: p.description,
      required: required.has(name),
      default: p.default,
    };
    if (p.enum && p.enum.every((v) => typeof v === "string"))
      return { ...base, kind: "enum" as const, options: p.enum };
    switch (p.type) {
      case "string":
        return {
          ...base,
          kind: "string" as const,
          format: p.format === "email" || p.format === "uri" ? p.format : undefined,
          maxLength: p.maxLength,
        };
      case "number":
      case "integer":
        return { ...base, kind: p.type, min: p.minimum, max: p.maximum };
      case "boolean":
        return { ...base, kind: "boolean" as const };
      case "array":
        if (p.items?.type === "string") return { ...base, kind: "string-array" as const };
        break;
      default:
        break;
    }
    throw new Error(`Config field "${name}" has a type the form generator doesn't support`);
  });
}

/** Turn submitted form values into input for the zod schema. */
export function readFields(
  fields: Field[],
  form: URLSearchParams,
  prefix = "cfg.",
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    const key = prefix + f.name;
    if (f.kind === "boolean") {
      out[f.name] = form.has(key);
      continue;
    }
    const value = (form.get(key) ?? "").trim();
    if (f.kind === "string-array") {
      out[f.name] = value
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      continue;
    }
    if (value === "") continue; // let zod apply the default or report "required"
    out[f.name] = f.kind === "number" || f.kind === "integer" ? Number(value) : value;
  }
  return out;
}

/** Field errors from a zod error, keyed by top-level field name ("" for the form). */
export function fieldErrors(error: z.ZodError): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const issue of error.issues) {
    const key = String(issue.path[0] ?? "");
    errors[key] ??= issue.message;
  }
  return errors;
}

function inputFor(f: Field, id: string, name: string, value: unknown): SafeHtml {
  const str =
    typeof value === "string" || typeof value === "number" || typeof value === "boolean"
      ? String(value)
      : "";
  switch (f.kind) {
    case "boolean":
      return html`<label class="check"
        ><input
          id="${id}"
          name="${name}"
          type="checkbox"
          ${value === true ? html`checked` : null}
        />
        ${f.label}</label
      >`;
    case "enum":
      return html`<select id="${id}" name="${name}" ${f.required ? html`required` : null}>
        ${f.required ? null : html`<option value="">—</option>`}
        ${(f.options ?? []).map(
          (o) => html`<option value="${o}" ${o === str ? html`selected` : null}>${o}</option>`,
        )}
      </select>`;
    case "string-array": {
      // Built as a string: a formatter must never add whitespace inside a textarea.
      const lines = Array.isArray(value)
        ? value.filter((v) => typeof v === "string").join("\n")
        : "";
      return raw(
        `<textarea id="${escapeHtml(id)}" name="${escapeHtml(name)}" rows="3">${escapeHtml(lines)}</textarea>`,
      );
    }
    case "number":
    case "integer":
      return html`<input
        id="${id}"
        name="${name}"
        type="number"
        inputmode="${f.kind === "integer" ? "numeric" : "decimal"}"
        step="${f.kind === "integer" ? "1" : "any"}"
        ${f.min === undefined ? null : html`min="${f.min}"`}
        ${f.max === undefined ? null : html`max="${f.max}"`}
        value="${str}"
        ${f.required ? html`required` : null}
      />`;
    default:
      return html`<input
        id="${id}"
        name="${name}"
        type="${f.format === "email" ? "email" : f.format === "uri" ? "url" : "text"}"
        value="${str}"
        ${f.maxLength === undefined ? null : html`maxlength="${f.maxLength}"`}
        ${f.required ? html`required` : null}
      />`;
  }
}

/** Render generated fields. `values` are current values (or the schema defaults). */
export function renderFields(
  fields: Field[],
  values: Record<string, unknown>,
  errors: Record<string, string> = {},
  prefix = "cfg.",
): SafeHtml {
  return html`${fields.map((f) => {
    const id = `${prefix}${f.name}`.replace(/\W/g, "-");
    const value = f.name in values ? values[f.name] : f.default;
    const error = errors[f.name];
    return html`<div class="field">
      ${f.kind === "boolean" ? null : html`<label for="${id}">${f.label}${f.required ? null : html` <span class="muted">(optional)</span>`}</label>`}
      ${inputFor(f, id, prefix + f.name, value)}
      ${f.kind === "string-array" ? html`<p class="hint">One per line.</p>` : null}
      ${f.description ? html`<p class="hint">${f.description}</p>` : null}
      ${error ? html`<p class="error">${error}</p>` : null}
    </div>`;
  })}`;
}

/**
 * Write-only secret inputs. A stored secret shows as "saved" and is never
 * sent back; leaving the field empty keeps it.
 */
export function renderSecrets(
  names: readonly string[],
  saved: ReadonlySet<string>,
  errors: Record<string, string> = {},
): SafeHtml {
  return html`${names.map((name) => {
    const id = `secret-${name}`.replace(/\W/g, "-");
    const isSaved = saved.has(name);
    return html`<div class="field">
      <label for="${id}"
        >${humanize(name)} ${isSaved ? html`<span class="badge">saved</span>` : null}</label
      >
      <input
        id="${id}"
        name="secret.${name}"
        type="password"
        autocomplete="off"
        spellcheck="false"
        placeholder="${isSaved ? "Leave empty to keep the saved value" : ""}"
      />
      ${
        isSaved
          ? html`<label class="check"
              ><input type="checkbox" name="clear-secret.${name}" /> Remove the saved value</label
            >`
          : null
      }
      ${errors[`secret.${name}`] ? html`<p class="error">${errors[`secret.${name}`]}</p>` : null}
    </div>`;
  })}`;
}

/** Secret changes from a form: values to set, and names to clear. */
export function readSecrets(names: readonly string[], form: URLSearchParams) {
  const set: Record<string, string> = {};
  const clear: string[] = [];
  for (const name of names) {
    const value = form.get(`secret.${name}`) ?? "";
    if (value !== "") set[name] = value;
    else if (form.has(`clear-secret.${name}`)) clear.push(name);
  }
  return { set, clear };
}
