/** Request body helpers with size limits, plus response helpers. */

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function readText(req: Request, limit = 1024 * 1024): Promise<string> {
  const length = Number(req.headers.get("content-length") ?? "0");
  if (length > limit) throw new HttpError(413, "Request body too large");
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      throw new HttpError(413, "Request body too large");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function readJson(req: Request, limit?: number): Promise<unknown> {
  const type = req.headers.get("content-type") ?? "";
  if (!type.startsWith("application/json")) throw new HttpError(415, "Expected application/json");
  const raw = await readText(req, limit);
  try {
    return JSON.parse(raw);
  } catch {
    throw new HttpError(400, "Invalid JSON");
  }
}

/** Parse an `application/x-www-form-urlencoded` body. Repeated keys become arrays. */
export async function readForm(
  req: Request,
  limit?: number,
): Promise<Record<string, string | string[]>> {
  const type = req.headers.get("content-type") ?? "";
  if (!type.startsWith("application/x-www-form-urlencoded"))
    throw new HttpError(415, "Expected a form submission");
  const params = new URLSearchParams(await readText(req, limit));
  const out: Record<string, string | string[]> = {};
  for (const [key, value] of params) {
    const existing = out[key];
    if (existing === undefined) out[key] = value;
    else if (Array.isArray(existing)) existing.push(value);
    else out[key] = [existing, value];
  }
  return out;
}

export function formString(
  form: Record<string, string | string[]>,
  key: string,
): string | undefined {
  const value = form[key];
  return Array.isArray(value) ? value[0] : value;
}

export function json(data: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  headers.set("content-type", "application/json; charset=utf-8");
  headers.set("cache-control", "no-store");
  return new Response(JSON.stringify(data), { ...init, headers });
}

export function html(body: string, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  headers.set("content-type", "text/html; charset=utf-8");
  if (!headers.has("cache-control")) headers.set("cache-control", "no-store");
  return new Response(body, { ...init, headers });
}

export function text(body: string, status = 200): Response {
  return new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8" } });
}

/** 303 See Other, so a POST is followed by a GET. */
export function redirect(location: string, status = 303): Response {
  return new Response(null, { status, headers: { location } });
}

/** Read a urlencoded form as URLSearchParams (keeps repeated keys and order). */
export async function readParams(req: Request, limit?: number): Promise<URLSearchParams> {
  const type = req.headers.get("content-type") ?? "";
  if (!type.startsWith("application/x-www-form-urlencoded"))
    throw new HttpError(415, "Expected a form submission");
  return new URLSearchParams(await readText(req, limit));
}
