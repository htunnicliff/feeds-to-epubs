/** Default security headers, origin checks and an in-memory rate limiter. */

export const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "form-action 'self'",
  "base-uri 'none'",
  "object-src 'none'",
  "frame-ancestors 'none'",
].join("; ");

/**
 * CSP for pages served through `vp dev`: Vite injects imported CSS as
 * <style> elements and connects a websocket for HMR. Never used in production.
 */
export const DEV_CSP = CSP.replace("style-src 'self'", "style-src 'self' 'unsafe-inline'");

export function applySecurityHeaders(headers: Headers, secure: boolean): void {
  if (!headers.has("content-security-policy")) headers.set("content-security-policy", CSP);
  headers.set("x-content-type-options", "nosniff");
  // same-origin rather than no-referrer: with no-referrer, browsers send
  // `Origin: null` on form posts, which the origin check would refuse.
  headers.set("referrer-policy", "same-origin");
  headers.set("x-frame-options", "DENY");
  headers.set("cross-origin-opener-policy", "same-origin");
  headers.set("cross-origin-resource-policy", "same-origin");
  headers.set("permissions-policy", "camera=(), microphone=(), geolocation=(), payment=()");
  if (secure) headers.set("strict-transport-security", "max-age=63072000; includeSubDomains");
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * True when a state-changing request comes from our own origin. Requires a
 * matching `Origin` header (all current browsers send it on POST); falls
 * back to `Sec-Fetch-Site: same-origin`.
 */
export function isSameOrigin(req: Request, origin: string): boolean {
  if (SAFE_METHODS.has(req.method)) return true;
  const reqOrigin = req.headers.get("origin");
  if (reqOrigin && reqOrigin !== "null") return reqOrigin === origin;
  // No usable Origin (absent, or "null" from a privacy setting): trust the
  // browser's own Sec-Fetch-Site, which pages can't forge.
  return req.headers.get("sec-fetch-site") === "same-origin";
}

export interface RateLimitRule {
  /** Requests allowed per window. */
  max: number;
  windowMs: number;
}

/** Fixed-window limiter keyed by an arbitrary string (usually `rule:ip`). */
export class RateLimiter {
  #buckets = new Map<string, { count: number; resetAt: number }>();
  #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  /** Returns 0 when allowed, else seconds until the window resets. */
  hit(key: string, rule: RateLimitRule): number {
    const t = this.#now();
    let bucket = this.#buckets.get(key);
    if (!bucket || bucket.resetAt <= t) {
      bucket = { count: 0, resetAt: t + rule.windowMs };
      this.#buckets.set(key, bucket);
    }
    bucket.count++;
    if (this.#buckets.size > 10_000) this.#sweep(t);
    return bucket.count > rule.max ? Math.ceil((bucket.resetAt - t) / 1000) : 0;
  }

  #sweep(t: number): void {
    for (const [key, bucket] of this.#buckets) if (bucket.resetAt <= t) this.#buckets.delete(key);
  }
}

export function tooManyRequests(retryAfter: number): Response {
  return new Response("Too many requests", {
    status: 429,
    headers: { "retry-after": String(retryAfter), "content-type": "text/plain; charset=utf-8" },
  });
}
