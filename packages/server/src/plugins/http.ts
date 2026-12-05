import http from "node:http";
import https from "node:https";
import type { LookupFunction } from "node:net";
import zlib from "node:zlib";
import type { HttpRequestOptions, HttpResponse, PluginHttp } from "./types.ts";
import {
  HostNotAllowedError,
  isHostAllowed,
  normalizeHostname,
  type Resolver,
  resolvePublic,
  systemResolver,
} from "./netguard.ts";

export const DEFAULT_TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
export const MAX_REDIRECTS = 5;
const USER_AGENT = "feeds-to-epubs/1.0 (+self-hosted)";

export class ResponseTooLargeError extends Error {
  override name = "ResponseTooLargeError";
}

export class UnexpectedContentTypeError extends Error {
  override name = "UnexpectedContentTypeError";
}

export class TooManyRedirectsError extends Error {
  override name = "TooManyRedirectsError";
}

const CREDENTIAL_HEADERS = new Set(["authorization", "cookie", "proxy-authorization"]);

function withoutCredentials(headers: Record<string, string> | undefined) {
  if (!headers) return headers;
  return Object.fromEntries(
    Object.entries(headers).filter(([k]) => !CREDENTIAL_HEADERS.has(k.toLowerCase())),
  );
}

export interface GuardedHttpOptions {
  /** Hostnames this plugin may contact. */
  hosts: readonly string[];
  signal?: AbortSignal;
  resolver?: Resolver;
  /**
   * Test hook: decides whether a resolved address may be used. Defaults to
   * the public-address check in `resolvePublic`.
   */
  resolveAddresses?: (hostname: string) => Promise<{ address: string; family: 4 | 6 }[]>;
  /** Extra TLS/agent options (tests pass a private CA). */
  agentOptions?: https.AgentOptions;
}

interface RawResponse {
  status: number;
  headers: Headers;
  body: Buffer;
}

function headersFrom(raw: http.IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) for (const item of v) headers.append(k, item);
    else headers.set(k, v);
  }
  return headers;
}

function decoderFor(
  encoding: string | undefined,
): zlib.Gunzip | zlib.Inflate | zlib.BrotliDecompress | null {
  switch ((encoding ?? "").trim().toLowerCase()) {
    case "gzip":
    case "x-gzip":
      return zlib.createGunzip();
    case "deflate":
      return zlib.createInflate();
    case "br":
      return zlib.createBrotliDecompress();
    default:
      return null;
  }
}

function requestOnce(
  url: URL,
  opts: HttpRequestOptions,
  lookup: LookupFunction,
  signal: AbortSignal,
  maxBytes: number,
  agentOptions?: https.AgentOptions,
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const mod = url.protocol === "https:" ? https : http;
    const req = mod.request(
      url,
      {
        method: opts.method ?? "GET",
        headers: {
          "user-agent": USER_AGENT,
          "accept-encoding": "gzip, deflate, br",
          ...opts.headers,
        },
        lookup,
        signal,
        // A fresh agent per request so a pooled socket to another IP is never reused.
        agent: false,
        ...agentOptions,
      },
      (res) => {
        const decoder = decoderFor(res.headers["content-encoding"]);
        const stream = decoder ? res.pipe(decoder) : res;
        const chunks: Buffer[] = [];
        let total = 0;
        stream.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > maxBytes) {
            req.destroy(new ResponseTooLargeError(`Response larger than ${maxBytes} bytes`));
            stream.destroy();
            reject(new ResponseTooLargeError(`Response larger than ${maxBytes} bytes`));
            return;
          }
          chunks.push(chunk);
        });
        stream.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: headersFrom(res.headers),
            body: Buffer.concat(chunks),
          }),
        );
        stream.on("error", reject);
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

/**
 * Build a plugin's `ctx.http`: resolves DNS itself, refuses non-public
 * addresses, connects only to the address it validated (so DNS rebinding
 * can't swap it), enforces the host allowlist on every redirect, and caps
 * time and size.
 */
export function createGuardedHttp(options: GuardedHttpOptions): PluginHttp {
  const resolver = options.resolver ?? systemResolver;
  const resolveAddresses =
    options.resolveAddresses ?? ((host: string) => resolvePublic(host, resolver));

  return {
    async fetch(input, opts = {}) {
      const timeout = AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
      const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
      let url = new URL(input);
      let method = opts.method ?? "GET";
      let body = opts.body;
      let headers = opts.headers;

      for (let hop = 0; ; hop++) {
        signal.throwIfAborted();
        if (url.protocol !== "https:" && url.protocol !== "http:")
          throw new HostNotAllowedError(`Unsupported protocol ${url.protocol}`);
        if (url.username || url.password)
          throw new HostNotAllowedError("URLs with credentials are not allowed");
        if (!isHostAllowed(url.hostname, options.hosts))
          throw new HostNotAllowedError(`Host not on allowlist: ${url.hostname}`);

        // Resolve and validate once, then pin the connection to those addresses.
        const addresses = await resolveAddresses(normalizeHostname(url.hostname));
        const lookup: LookupFunction = (_hostname, lookupOpts, callback) => {
          const cb = callback;
          if ((lookupOpts as { all?: boolean }).all) cb(null, addresses);
          else cb(null, addresses[0].address, addresses[0].family);
        };

        const raw = await requestOnce(
          url,
          { ...opts, method, body, headers },
          lookup,
          signal,
          maxBytes,
          options.agentOptions,
        );
        if (raw.status >= 300 && raw.status < 400 && raw.headers.has("location")) {
          if (hop >= MAX_REDIRECTS)
            throw new TooManyRedirectsError(`Too many redirects (max ${MAX_REDIRECTS})`);
          const next = new URL(raw.headers.get("location")!, url);
          // Never forward credentials to another origin.
          if (next.origin !== url.origin) headers = withoutCredentials(headers);
          url = next;
          if (
            raw.status === 303 ||
            ((raw.status === 301 || raw.status === 302) && method === "POST")
          ) {
            method = "GET";
            body = undefined;
          }
          continue;
        }

        const contentType = raw.headers.get("content-type") ?? "";
        if (
          opts.accept &&
          !opts.accept.some((prefix) => contentType.toLowerCase().startsWith(prefix))
        ) {
          throw new UnexpectedContentTypeError(
            `Unexpected content type "${contentType}" from ${url.origin}`,
          );
        }
        const bytes = new Uint8Array(raw.body);
        const finalUrl = url.toString();
        return {
          status: raw.status,
          url: finalUrl,
          headers: raw.headers,
          contentType,
          bytes,
          text: () => new TextDecoder().decode(bytes),
          json: () => JSON.parse(new TextDecoder().decode(bytes)) as unknown,
        } satisfies HttpResponse;
      }
    },
  };
}
