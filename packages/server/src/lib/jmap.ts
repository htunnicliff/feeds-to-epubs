import {
  isCancellationError,
  isConfigurationError,
  isHttpError,
  isJmapError,
  isJsonMetaError,
  isMethodCallError,
  isNetworkError,
  JsonMetaClient,
} from "json-meta-client";
import {
  assertUrlAllowed,
  BlockedAddressError,
  HostNotAllowedError,
  type Resolver,
} from "../plugins/netguard.ts";
import { type Ctx, PermanentError, RetryableError } from "../plugins/types.ts";

export const FASTMAIL_SESSION_URL = "https://api.fastmail.com/jmap/session";
/** Hosts Fastmail's session hands out for API, upload, download and event source. */
export const FASTMAIL_HOSTS = [
  "api.fastmail.com",
  // Accounts are served from regional API hosts, e.g. phl.api.fastmail.com.
  "*.api.fastmail.com",
  "www.fastmailusercontent.com",
  "*.fastmailusercontent.com",
];

export interface JmapClientOptions {
  ctx: Ctx;
  token: string;
  sessionUrl?: string;
  /** Host allowlist; every URL the session hands out must match it. */
  hosts: readonly string[];
  submission?: boolean;
  resolver?: Resolver;
}

/**
 * Build a `JsonMetaClient` for one plugin instance. `json-meta-client` does
 * its own fetching, so a `beforeFetch` hook rejects any URL (session, API,
 * upload, download, event source) whose host isn't allowlisted or doesn't
 * resolve to a public address. The client is disposed when `ctx.signal` aborts.
 */
export function createJmapClient(opts: JmapClientOptions) {
  const guard = async ({ httpRequest }: { httpRequest: Request }) => {
    await assertUrlAllowed(httpRequest.url, opts.hosts, opts.resolver);
    return httpRequest;
  };
  const capabilities = opts.submission ? (["mail", "submission"] as const) : (["mail"] as const);
  const client = new JsonMetaClient({
    sessionUrl: opts.sessionUrl ?? FASTMAIL_SESSION_URL,
    auth: opts.token,
    capabilities,
    onWarning: (w) => opts.ctx.log.warn("jmap warning", { message: w.message }),
    hooks: { beforeFetch: [guard], beforeEventSourceConnect: [guard] },
  });
  const dispose = () => client[Symbol.dispose]();
  if (opts.ctx.signal.aborted) dispose();
  else opts.ctx.signal.addEventListener("abort", dispose, { once: true });
  return client;
}

export type JmapClient = ReturnType<typeof createJmapClient>;

export async function primaryMailAccount(client: JmapClient): Promise<string> {
  const session = await client.session;
  const id = session.primaryAccounts["urn:ietf:params:jmap:mail"];
  if (!id) throw new PermanentError("This JMAP account has no mail capability");
  return id;
}

/** Map `json-meta-client` errors to retryable vs. permanent run errors. */
export function mapJmapError(err: unknown): Error {
  if (err instanceof PermanentError || err instanceof RetryableError) return err;
  if (!isJsonMetaError(err)) return err instanceof Error ? err : new Error(String(err));
  // Several error classes share JsonMetaError's shape, so type guards on them
  // narrow too far; check the distinct shapes first and read the message up front.
  const message = err.message;
  if (isHttpError(err)) {
    const s = err.status;
    if (s === 401 || s === 403)
      return new PermanentError("JMAP token was rejected (check the API token and its scopes)", {
        cause: err,
      });
    if (s === 429 || s >= 500)
      return new RetryableError(`JMAP server returned ${s}`, { cause: err });
    return new PermanentError(`JMAP server returned ${s}`, { cause: err });
  }
  if (isJmapError(err)) {
    const retryable = ["serverUnavailable", "serverFail", "rateLimit", "tooManyRequests"].some(
      (t) => err.type.endsWith(t),
    );
    return retryable
      ? new RetryableError(`JMAP error: ${err.type}`, { cause: err })
      : new PermanentError(`JMAP error: ${err.type} ${err.detail ?? ""}`.trim(), { cause: err });
  }
  if (isNetworkError(err)) {
    // The request guard's refusals arrive wrapped as network errors; retrying won't help.
    if (err.cause instanceof HostNotAllowedError || err.cause instanceof BlockedAddressError)
      return new PermanentError(err.cause.message, { cause: err });
    return new RetryableError(`JMAP network error: ${err.message}`, { cause: err });
  }
  if (isMethodCallError(err)) return new PermanentError(err.message, { cause: err });
  if (isCancellationError(err)) return new RetryableError("JMAP request cancelled", { cause: err });
  if (isConfigurationError(err)) return new PermanentError(message, { cause: err });
  return new RetryableError(message, { cause: err });
}
