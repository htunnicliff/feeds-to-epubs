import type { EmailUpdate, UpdatePatch } from "json-meta-client/rfc-types";
import * as z from "zod";
import {
  createJmapClient,
  FASTMAIL_HOSTS,
  FASTMAIL_SESSION_URL,
  mapJmapError,
  primaryMailAccount,
} from "../../lib/jmap.ts";
import { hostsFor } from "../sources/jmap-mailbox.ts";
import type { Resolver } from "../netguard.ts";
import { defineDelivery, PermanentError } from "../types.ts";

export const KindleJmapConfig = z.object({
  kindleAddress: z
    .email()
    .refine((a) => /@(free\.)?kindle\.com$/i.test(a), "Must be a @kindle.com address")
    .describe("Your Send-to-Kindle address (ends in @kindle.com)"),
  fromAddress: z
    .email()
    .describe("Sending identity (must be approved in Amazon's Personal Document Settings)"),
  sessionUrl: z
    .url({ protocol: /^https$/ })
    .default(FASTMAIL_SESSION_URL)
    .describe("JMAP session URL"),
});
export type KindleJmapConfig = z.infer<typeof KindleJmapConfig>;

export const SUBMISSION_TOKEN_SECRET = "apiToken";
/** Amazon accepts up to 50 MB per email; stay well under after MIME encoding. */
export const KINDLE_MAX_BYTES = 35 * 1024 * 1024;

export class EpubTooLargeForKindleError extends PermanentError {
  override name = "EpubTooLargeForKindleError";
}

/**
 * Build the delivery. `resolver` exists for tests; production resolves through DNS.
 */
export function createKindleJmapDelivery(deps: { resolver?: Resolver } = {}) {
  return defineDelivery<KindleJmapConfig>({
    id: "kindle-jmap",
    version: 1,
    name: "Send to Kindle (via JMAP / Fastmail)",
    description: "Emails the EPUB to your Kindle address from your own mail account.",
    hosts: FASTMAIL_HOSTS,
    config: KindleJmapConfig,
    secrets: [SUBMISSION_TOKEN_SECRET],
    maxBytes: KINDLE_MAX_BYTES,
    // Kindle fonts have no color emoji; they render as empty boxes.
    emoji: false,

    async send(ctx, cfg, epub) {
      ctx.signal.throwIfAborted();
      if (epub.bytes.byteLength > KINDLE_MAX_BYTES) {
        throw new EpubTooLargeForKindleError(
          `EPUB is ${(epub.bytes.byteLength / 1048576).toFixed(1)} MB; Send to Kindle accepts at most ${KINDLE_MAX_BYTES / 1048576} MB here`,
        );
      }
      const token = await ctx.secrets.get(SUBMISSION_TOKEN_SECRET);
      if (!token)
        throw new PermanentError(
          "No JMAP API token (with submission scope) saved for this edition",
        );
      const client = createJmapClient({
        ctx,
        token,
        sessionUrl: cfg.sessionUrl,
        hosts: hostsFor(cfg),
        submission: true,
        resolver: deps.resolver,
      });
      try {
        const accountId = await primaryMailAccount(client);
        const [identities, mailboxes, upload] = await Promise.all([
          client.api.Identity.get({ ids: null }),
          client.api.Mailbox.get({ ids: null, properties: ["id", "role"] }),
          client.blob.upload(
            new Blob([epub.bytes as Uint8Array<ArrayBuffer>], { type: "application/epub+zip" }),
            { accountId },
          ),
        ]);
        const identity = identities.list.find(
          (i) => i.email.toLowerCase() === cfg.fromAddress.toLowerCase(),
        );
        if (!identity)
          throw new PermanentError(`No sending identity for ${cfg.fromAddress} in this account`);
        const drafts = mailboxes.list.find((m) => m.role === "drafts");
        const sent = mailboxes.list.find((m) => m.role === "sent");
        if (!drafts) throw new PermanentError("This account has no Drafts mailbox");

        // Create the draft and submit it in one request; the submission refers
        // to the draft by creation id, and on success it moves to Sent.
        const draft = client.api.Email.set({
          create: {
            draft: {
              mailboxIds: { [drafts.id]: true },
              keywords: { $draft: true, $seen: true },
              from: [{ name: identity.name || null, email: identity.email }],
              to: [{ name: null, email: cfg.kindleAddress }],
              subject: epub.title,
              bodyStructure: {
                type: "multipart/mixed",
                subParts: [
                  { partId: "text", type: "text/plain" },
                  {
                    blobId: upload.blobId,
                    type: "application/epub+zip",
                    // Send to Kindle titles the book after the attachment's name.
                    name: kindleFilename(epub.title),
                    disposition: "attachment",
                  },
                ],
              },
              bodyValues: { text: { value: `${epub.title}\n\nSent by Feeds to EPUBs.\n` } },
            },
          },
        });
        // Move the sent message out of Drafts (into Sent, when there is one).
        const moved: UpdatePatch<EmailUpdate> = {};
        moved["keywords/$draft"] = null;
        if (sent) {
          moved[`mailboxIds/${drafts.id}`] = null;
          moved[`mailboxIds/${sent.id}`] = true;
        }
        const submission = client.api.EmailSubmission.set({
          create: { send: { identityId: identity.id, emailId: draft.createdRef("draft") } },
          onSuccessUpdateEmail: { "#send": moved },
        });
        const [draftResult, submissionResult] = await Promise.all([draft, submission]);
        const notCreated = draftResult.notCreated?.draft ?? submissionResult.notCreated?.send;
        if (notCreated)
          throw new PermanentError(
            `Mail server refused the message: ${notCreated.type}${notCreated.description ? ` (${notCreated.description})` : ""}`,
          );
        return { message: `Sent "${epub.title}" to ${cfg.kindleAddress}` };
      } catch (err) {
        throw mapJmapError(err);
      } finally {
        client[Symbol.dispose]();
      }
    },
  });
}

/**
 * Send to Kindle ignores the EPUB's own title and names the book after the
 * attachment, so the attachment carries the readable title:
 * "Morning reading for Saturday, the 5th of December, 2026" → the same plus ".epub".
 */
export function kindleFilename(title: string): string {
  const safe = title
    .replaceAll(":", ".")
    // oxlint-disable-next-line no-control-regex
    .replace(/[\\/*?"<>|\u0000-\u001f]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
  return `${safe || "Edition"}.epub`;
}

export const kindleJmap = createKindleJmapDelivery();
