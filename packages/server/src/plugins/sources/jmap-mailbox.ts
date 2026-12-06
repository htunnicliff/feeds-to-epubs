import type { EmailUpdate, UpdatePatch } from "json-meta-client/rfc-types";
import * as z from "zod";
import {
  createJmapClient,
  FASTMAIL_HOSTS,
  FASTMAIL_SESSION_URL,
  type JmapClient,
  mapJmapError,
  primaryMailAccount,
} from "../../lib/jmap.ts";
import type { Resolver } from "../netguard.ts";
import { type Ctx, defineSource, type Item, type ItemAsset, PermanentError } from "../types.ts";

export const JmapMailboxConfig = z.object({
  mailbox: z.string().trim().min(1).max(200).describe("Mailbox name (e.g. Newsletters) or id"),
  moveTo: z
    .string()
    .trim()
    .max(200)
    .optional()
    .describe(
      "After delivery, move emails to this mailbox (name or id). Leave blank to leave them.",
    ),
  sessionUrl: z
    .url({ protocol: /^https$/ })
    .default(FASTMAIL_SESSION_URL)
    .describe("JMAP session URL"),
  maxPerPull: z
    .number()
    .int()
    .min(1)
    .max(200)
    .default(50)
    .describe("Most emails to fetch per pull"),
});
export type JmapMailboxConfig = z.infer<typeof JmapMailboxConfig>;

export const TOKEN_SECRET = "apiToken";
const MAX_INLINE_IMAGE_BYTES = 5 * 1024 * 1024;

/** The JMAP session host must be allowlisted along with Fastmail's hosts. */
export function hostsFor(cfg: { sessionUrl?: string }): string[] {
  const host = new URL(cfg.sessionUrl ?? FASTMAIL_SESSION_URL).hostname;
  return [...new Set([...FASTMAIL_HOSTS, host])];
}

async function token(ctx: Ctx): Promise<string> {
  const t = await ctx.secrets.get(TOKEN_SECRET);
  if (!t) throw new PermanentError("No JMAP API token saved for this source");
  return t;
}

/** Resolve a mailbox name to its id (ids pass through), caching in kv. */
async function mailboxId(ctx: Ctx, client: JmapClient, nameOrId: string): Promise<string> {
  const cacheKey = `mailbox:${nameOrId}`;
  const cached = await ctx.kv.get(cacheKey);
  if (cached) return cached;
  const { list } = await client.api.Mailbox.get({ ids: null, properties: ["id", "name", "role"] });
  const match =
    list.find((m) => m.id === nameOrId) ??
    list.find((m) => m.name.toLowerCase() === nameOrId.toLowerCase()) ??
    list.find((m) => m.role === nameOrId.toLowerCase());
  if (!match) throw new PermanentError(`Mailbox "${nameOrId}" not found`);
  await ctx.kv.set(cacheKey, match.id);
  return match.id;
}

interface EmailAddress {
  name?: string | null;
  email?: string | null;
}

function formatFrom(from: readonly EmailAddress[] | null | undefined): string | undefined {
  const first = from?.[0];
  if (!first) return undefined;
  return first.name ? first.name : (first.email ?? undefined);
}

/**
 * The cursor is the newest `receivedAt` seen and JMAP's `after` filter is
 * exclusive. When a pull hits its limit, emails sharing the last timestamp
 * may continue past it, so leave those for the next pull rather than skip them.
 */
export function completeTimestamps<T extends { receivedAt?: string | null }>(
  sorted: T[],
  limit: number,
): T[] {
  if (sorted.length < limit) return sorted;
  const last = sorted.at(-1)?.receivedAt;
  const trimmed = sorted.filter((e) => e.receivedAt !== last);
  return trimmed.length > 0 ? trimmed : sorted;
}

function textToHtml(text: string): string {
  const esc = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return esc
    .split(/\n{2,}/)
    .map((p) => `<p>${p.replace(/\n/g, "<br>")}</p>`)
    .join("\n");
}

/**
 * Build the source. `resolver` exists for tests; production resolves through DNS.
 */
export function createJmapMailboxSource(deps: { resolver?: Resolver } = {}) {
  const connect = async (ctx: Ctx, cfg: JmapMailboxConfig) =>
    createJmapClient({
      ctx,
      token: await token(ctx),
      sessionUrl: cfg.sessionUrl,
      hosts: hostsFor(cfg),
      resolver: deps.resolver,
    });

  return defineSource<JmapMailboxConfig>({
    id: "jmap-mailbox",
    version: 1,
    name: "Email mailbox (JMAP / Fastmail)",
    description: "Turns emails in a mailbox (for example a Newsletters folder) into articles.",
    hosts: FASTMAIL_HOSTS,
    config: JmapMailboxConfig,
    secrets: [TOKEN_SECRET],

    async pull(ctx, cfg, cursor) {
      ctx.signal.throwIfAborted();
      const client = await connect(ctx, cfg);
      try {
        const inMailbox = await mailboxId(ctx, client, cfg.mailbox);
        const accountId = await primaryMailAccount(client);
        // One batched request: the query's ids feed Email/get by result reference.
        const query = client.api.Email.query({
          filter: cursor ? { inMailbox, after: cursor } : { inMailbox },
          sort: [{ property: "receivedAt", isAscending: true }],
          limit: cfg.maxPerPull,
        });
        const emails = client.api.Email.get({
          ids: query.resultRef("/ids"),
          properties: [
            "id",
            "messageId",
            "subject",
            "from",
            "receivedAt",
            "sentAt",
            "htmlBody",
            "textBody",
            "bodyValues",
            "attachments",
          ],
          fetchHTMLBodyValues: true,
          fetchTextBodyValues: true,
          maxBodyValueBytes: 2_000_000,
        });
        const [, { list }] = await Promise.all([query, emails]);
        const batch = completeTimestamps(
          [...list].sort((a, b) => (a.receivedAt ?? "").localeCompare(b.receivedAt ?? "")),
          cfg.maxPerPull,
        );

        const items: Item[] = [];
        let latest = cursor;
        for (const email of batch) {
          const parts = (email.htmlBody?.length ? email.htmlBody : email.textBody) ?? [];
          const isHtml = parts.some((p) => p.type === "text/html");
          const body = parts
            .map((p) => (p.partId ? (email.bodyValues?.[p.partId]?.value ?? "") : ""))
            .join("\n");
          const html = isHtml ? body : textToHtml(body);

          // Inline images referenced by cid:
          const assets: ItemAsset[] = [];
          for (const att of email.attachments ?? []) {
            if (!att.cid || !att.blobId || !att.type?.startsWith("image/")) continue;
            if (!html.toLowerCase().includes(`cid:${att.cid.toLowerCase()}`)) continue;
            if ((att.size ?? 0) > MAX_INLINE_IMAGE_BYTES) continue;
            const res = await client.blob.download({
              accountId,
              blobId: att.blobId,
              type: att.type,
              name: att.name ?? "image",
            });
            const data = new Uint8Array(await res.arrayBuffer());
            if (data.byteLength <= MAX_INLINE_IMAGE_BYTES)
              assets.push({ ref: `cid:${att.cid}`, mime: att.type, data });
          }

          const receivedAt = email.receivedAt ?? new Date().toISOString();
          items.push({
            id: email.messageId?.[0] ?? email.id,
            title: email.subject?.trim() || "(no subject)",
            author: formatFrom(email.from),
            publishedAt: Date.parse(email.sentAt ?? receivedAt),
            html,
            assets,
          });
          if (!latest || receivedAt > latest) latest = receivedAt;
        }
        // JMAP's `after` is exclusive, so the next pull starts after the newest email seen.
        return { items, cursor: latest };
      } catch (err) {
        throw mapJmapError(err);
      } finally {
        client[Symbol.dispose]();
      }
    },

    async watch(ctx, cfg, emit, report) {
      const client = await connect(ctx, cfg);
      const subscription = await client.onStateChange(
        (error, change) => {
          if (error) {
            // The client reconnects by itself with backoff.
            ctx.log.warn("jmap push error", { message: error.message });
            report?.(error.message);
            return;
          }
          report?.(null);
          // New mail anywhere in the account: ask the host to pull. Dedupe makes extra pulls harmless.
          if (change.entity === "Email" || change.entity === "EmailDelivery") emit([]);
        },
        { signal: ctx.signal, pingSeconds: 60 },
      );
      return {
        [Symbol.dispose]() {
          subscription[Symbol.dispose]();
          client[Symbol.dispose]();
        },
      };
    },

    async acknowledge(ctx, cfg, itemIds) {
      if (!cfg.moveTo || itemIds.length === 0) return;
      const client = await connect(ctx, cfg);
      try {
        const from = await mailboxId(ctx, client, cfg.mailbox);
        const to = await mailboxId(ctx, client, cfg.moveTo);
        const found = await client.api.Email.query({ filter: { inMailbox: from }, limit: 500 });
        const emails = await client.api.Email.get({
          ids: found.ids,
          properties: ["id", "messageId"],
        });
        const wanted = new Set(itemIds);
        const update: Record<string, UpdatePatch<EmailUpdate>> = {};
        for (const e of emails.list) {
          if (!wanted.has(e.messageId?.[0] ?? e.id)) continue;
          const patch: UpdatePatch<EmailUpdate> = {};
          patch[`mailboxIds/${from}`] = null;
          patch[`mailboxIds/${to}`] = true;
          update[e.id] = patch;
        }
        if (Object.keys(update).length) await client.api.Email.set({ update });
      } catch (err) {
        throw mapJmapError(err);
      } finally {
        client[Symbol.dispose]();
      }
    },
  });
}

export const jmapMailbox = createJmapMailboxSource();
