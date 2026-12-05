/**
 * A small in-memory JMAP server for plugin tests. `json-meta-client` fetches
 * on its own, so tests install `server.fetch` with `vi.stubGlobal("fetch", ...)`.
 * It implements just the methods our plugins call.
 */

export const API_URL = "https://api.fastmail.com/jmap/api/";
export const SESSION_URL = "https://api.fastmail.com/jmap/session";
const DOWNLOAD_URL =
  "https://www.fastmailusercontent.com/jmap/download/{accountId}/{blobId}/{name}?type={type}";
const UPLOAD_URL = "https://api.fastmail.com/jmap/upload/{accountId}/";
const EVENT_URL =
  "https://api.fastmail.com/jmap/event/?types={types}&closeafter={closeafter}&ping={ping}";
export const ACCOUNT = "u1";

export interface FakeMailbox {
  id: string;
  name: string;
  role?: string | null;
}

export interface FakeImage {
  cid: string;
  blobId: string;
  type: string;
  data: Uint8Array;
}

export interface FakeEmail {
  id: string;
  messageId?: string;
  subject: string;
  from?: { name?: string; email: string };
  receivedAt: string;
  html?: string;
  text?: string;
  images?: FakeImage[];
  mailboxIds: Record<string, boolean>;
  keywords?: Record<string, boolean>;
}

export interface FakeIdentity {
  id: string;
  email: string;
  name?: string;
}

export interface FakeJmapOptions {
  token: string;
  mailboxes?: FakeMailbox[];
  emails?: FakeEmail[];
  identities?: FakeIdentity[];
  submission?: boolean;
}

type Args = Record<string, unknown>;
type Call = [string, Args, string];

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

function resolveRefs(args: Args, responses: Call[]): Args {
  const out: Args = {};
  for (const [key, value] of Object.entries(args)) {
    if (key.startsWith("#")) {
      const ref = value as { resultOf: string; path: string };
      const source = responses.find((r) => r[2] === ref.resultOf);
      if (!source) throw new Error(`Unknown result reference ${ref.resultOf}`);
      const prop = ref.path.replace(/^\//, "");
      out[key.slice(1)] = source[1][prop];
    } else out[key] = value;
  }
  return out;
}

function applyPatch(e: FakeEmail, patch: Record<string, unknown>) {
  for (const [path, value] of Object.entries(patch)) {
    const [prop, key] = path.split("/");
    if (prop !== "mailboxIds" && prop !== "keywords") continue;
    const map = prop === "mailboxIds" ? e.mailboxIds : (e.keywords ??= {});
    if (key === undefined) Object.assign(map, value);
    else if (value === null) delete map[key];
    else map[key] = true;
  }
}

function emailView(e: FakeEmail, properties: string[] | undefined) {
  const parts = [] as { partId: string; type: string }[];
  const bodyValues: Record<string, { value: string }> = {};
  if (e.html !== undefined) {
    parts.push({ partId: "1", type: "text/html" });
    bodyValues["1"] = { value: e.html };
  }
  const textParts = e.text !== undefined ? [{ partId: "2", type: "text/plain" }] : [];
  if (e.text !== undefined) bodyValues["2"] = { value: e.text };
  const full: Record<string, unknown> = {
    id: e.id,
    messageId: e.messageId ? [e.messageId] : null,
    subject: e.subject,
    from: e.from ? [{ name: e.from.name ?? null, email: e.from.email }] : null,
    receivedAt: e.receivedAt,
    sentAt: e.receivedAt,
    mailboxIds: e.mailboxIds,
    htmlBody: parts.length ? parts : textParts,
    textBody: textParts.length ? textParts : parts,
    bodyValues,
    attachments: (e.images ?? []).map((i) => ({
      partId: `img-${i.cid}`,
      blobId: i.blobId,
      type: i.type,
      cid: i.cid,
      name: `${i.cid}.png`,
      size: i.data.byteLength,
      disposition: "inline",
    })),
  };
  if (!properties) return full;
  return Object.fromEntries(properties.map((p) => [p, full[p]]));
}

export function fakeJmapServer(opts: FakeJmapOptions) {
  const mailboxes = opts.mailboxes ?? [];
  const emails = opts.emails ?? [];
  const uploads = new Map<string, { type: string; data: Uint8Array }>();
  const created: Args[] = [];
  const submissions: Args[] = [];
  const requests: { method: string; url: string; host: string }[] = [];
  const calls: Call[] = [];
  /** Method names per API request, to check what was batched together. */
  const batches: string[][] = [];
  let nextId = 1;
  /** Set to make the next API request answer with this HTTP status. */
  let failNext: number | undefined;

  const blobs = () => {
    const all = new Map<string, { type: string; data: Uint8Array }>(uploads);
    for (const e of emails) for (const i of e.images ?? []) all.set(i.blobId, i);
    return all;
  };

  const capabilities: Record<string, unknown> = {
    "urn:ietf:params:jmap:core": {
      maxSizeUpload: 50_000_000,
      maxConcurrentUpload: 4,
      maxSizeRequest: 10_000_000,
      maxConcurrentRequests: 4,
      maxCallsInRequest: 16,
      maxObjectsInGet: 500,
      maxObjectsInSet: 500,
      collationAlgorithms: ["i;ascii-casemap"],
    },
    "urn:ietf:params:jmap:mail": {},
    ...(opts.submission ? { "urn:ietf:params:jmap:submission": {} } : {}),
  };
  const accountCapabilities: Record<string, unknown> = {
    "urn:ietf:params:jmap:mail": {
      maxMailboxesPerEmail: null,
      maxMailboxDepth: null,
      maxSizeMailboxName: 490,
      maxSizeAttachmentsPerEmail: 50_000_000,
      emailQuerySortOptions: ["receivedAt"],
      mayCreateTopLevelMailbox: true,
    },
    ...(opts.submission
      ? { "urn:ietf:params:jmap:submission": { maxDelayedSend: 0, submissionExtensions: {} } }
      : {}),
  };
  const session = {
    capabilities,
    accounts: {
      [ACCOUNT]: {
        name: "me@example.com",
        isPersonal: true,
        isReadOnly: false,
        accountCapabilities,
      },
    },
    primaryAccounts: Object.fromEntries(Object.keys(accountCapabilities).map((k) => [k, ACCOUNT])),
    username: "me@example.com",
    apiUrl: API_URL,
    downloadUrl: DOWNLOAD_URL,
    uploadUrl: UPLOAD_URL,
    eventSourceUrl: EVENT_URL,
    state: "s1",
  };

  function run(name: string, args: Args, creations: Map<string, string>): Args {
    switch (name) {
      case "Mailbox/get":
        return { accountId: ACCOUNT, state: "m1", list: mailboxes, notFound: [] };
      case "Email/query": {
        const filter = (args.filter ?? {}) as { inMailbox?: string; after?: string };
        let found = emails.filter(
          (e) =>
            (!filter.inMailbox || e.mailboxIds[filter.inMailbox]) &&
            (!filter.after || e.receivedAt > filter.after),
        );
        found = found.toSorted((a, b) => a.receivedAt.localeCompare(b.receivedAt));
        const limit = typeof args.limit === "number" ? args.limit : found.length;
        return {
          accountId: ACCOUNT,
          queryState: "q1",
          canCalculateChanges: false,
          position: 0,
          ids: found.slice(0, limit).map((e) => e.id),
        };
      }
      case "Email/get": {
        const ids = (args.ids as string[] | null) ?? emails.map((e) => e.id);
        const list = ids
          .map((id) => emails.find((e) => e.id === id))
          .filter((e) => e !== undefined)
          .map((e) => emailView(e, args.properties as string[] | undefined));
        return { accountId: ACCOUNT, state: "e1", list, notFound: [] };
      }
      case "Email/set": {
        const updated: Record<string, null> = {};
        for (const [id, patch] of Object.entries((args.update ?? {}) as Args)) {
          const e = emails.find((x) => x.id === id);
          if (e) {
            applyPatch(e, patch as Record<string, unknown>);
            updated[id] = null;
          }
        }
        const createdOut: Record<string, { id: string }> = {};
        for (const [key, value] of Object.entries((args.create ?? {}) as Args)) {
          const v = value as Args;
          const id = `E${nextId++}`;
          created.push(v);
          emails.push({
            id,
            subject: typeof v.subject === "string" ? v.subject : "",
            receivedAt: new Date().toISOString(),
            mailboxIds: { ...(v.mailboxIds as Record<string, boolean>) },
            keywords: { ...(v.keywords as Record<string, boolean>) },
          });
          creations.set(key, id);
          createdOut[key] = { id };
        }
        return {
          accountId: ACCOUNT,
          oldState: "e1",
          newState: "e2",
          updated,
          created: createdOut,
        };
      }
      case "Identity/get":
        return { accountId: ACCOUNT, state: "i1", list: opts.identities ?? [], notFound: [] };
      case "EmailSubmission/set": {
        const createdOut: Record<string, { id: string }> = {};
        const notCreated: Record<string, { type: string }> = {};
        const sentEmail = new Map<string, string>();
        for (const [key, value] of Object.entries((args.create ?? {}) as Args)) {
          const v = value as Args;
          const ref = String(v.emailId);
          const emailId = ref.startsWith("#") ? creations.get(ref.slice(1)) : ref;
          if (!emailId || !emails.some((e) => e.id === emailId)) {
            notCreated[key] = { type: "invalidProperties" };
            continue;
          }
          submissions.push({ ...v, emailId });
          sentEmail.set(key, emailId);
          createdOut[key] = { id: `S${nextId++}` };
        }
        for (const [ref, patch] of Object.entries((args.onSuccessUpdateEmail ?? {}) as Args)) {
          const emailId = sentEmail.get(ref.replace(/^#/, ""));
          const e = emails.find((x) => x.id === emailId);
          if (e) applyPatch(e, patch as Record<string, unknown>);
        }
        return {
          accountId: ACCOUNT,
          oldState: "x1",
          newState: "x2",
          created: createdOut,
          ...(Object.keys(notCreated).length ? { notCreated } : {}),
        };
      }
      default:
        return { type: "unknownMethod" };
    }
  }

  async function fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const req = new Request(input, init);
    const url = new URL(req.url);
    requests.push({ method: req.method, url: req.url, host: url.hostname });
    if (req.headers.get("authorization") !== `Bearer ${opts.token}`)
      return json({ type: "about:blank", status: 401, detail: "Unauthorized" }, 401);
    if (req.method === "GET" && req.url === SESSION_URL) return json(session);
    if (req.method === "POST" && req.url === API_URL) {
      if (failNext !== undefined) {
        const status = failNext;
        failNext = undefined;
        return json({ type: "about:blank", status }, status);
      }
      const body = (await req.json()) as { methodCalls: Call[] };
      const responses: Call[] = [];
      const creations = new Map<string, string>();
      batches.push(body.methodCalls.map((c) => c[0]));
      for (const [name, args, id] of body.methodCalls) {
        calls.push([name, args, id]);
        const result = run(name, resolveRefs(args, responses), creations);
        responses.push([result.type === "unknownMethod" ? "error" : name, result, id]);
      }
      return json({ methodResponses: responses, sessionState: "s1" });
    }
    if (req.method === "GET" && url.pathname === "/jmap/event/") {
      // One state change, then hold the stream open until the client hangs up.
      const change = { "@type": "StateChange", changed: { [ACCOUNT]: { Email: "e2" } } };
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(`event: state\ndata: ${JSON.stringify(change)}\n\n`),
          );
          req.signal.addEventListener("abort", () => controller.close(), { once: true });
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    }
    const download = url.pathname.match(/^\/jmap\/download\/[^/]+\/([^/]+)\//);
    if (req.method === "GET" && download) {
      const blob = blobs().get(decodeURIComponent(download[1] ?? ""));
      if (!blob) return new Response("not found", { status: 404 });
      return new Response(blob.data, { headers: { "content-type": blob.type } });
    }
    if (req.method === "POST" && url.pathname.startsWith("/jmap/upload/")) {
      const data = new Uint8Array(await req.arrayBuffer());
      const blobId = `B${nextId++}`;
      const type = req.headers.get("content-type") ?? "application/octet-stream";
      uploads.set(blobId, { type, data });
      return json({ accountId: ACCOUNT, blobId, type, size: data.byteLength }, 201);
    }
    return new Response("not found", { status: 404 });
  }

  return {
    fetch,
    requests,
    calls,
    batches,
    emails,
    uploads,
    created,
    submissions,
    failNextRequest(status: number) {
      failNext = status;
    },
  };
}

/** Resolves every host to a public address, so tests never touch DNS. */
export const publicResolver = async () => [{ address: "203.0.114.10", family: 4 as const }];
