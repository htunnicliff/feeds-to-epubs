import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  createKindleJmapDelivery,
  EpubTooLargeForKindleError,
  KINDLE_MAX_BYTES,
  kindleFilename,
  KindleJmapConfig,
  SUBMISSION_TOKEN_SECRET,
} from "../../src/plugins/delivery/kindle-jmap.ts";
import { type Epub, PermanentError } from "../../src/plugins/types.ts";
import { checkDelivery, fakeCtx, sampleEpub } from "../kit/plugin-kit.ts";
import { fakeJmapServer, publicResolver } from "../support/jmap-server.ts";

const TOKEN = "fmu1-submission-token";
const delivery = createKindleJmapDelivery({ resolver: publicResolver });
const config = { kindleAddress: "reader_123@kindle.com", fromAddress: "Me@Example.com" };
const secrets = { [SUBMISSION_TOKEN_SECRET]: TOKEN };
const epub: Epub = { ...sampleEpub, filename: "daily-2026-12-05.epub", title: "Daily, Dec 5" };

let server: ReturnType<typeof fakeJmapServer>;
beforeEach(() => {
  server = fakeJmapServer({
    token: TOKEN,
    submission: true,
    mailboxes: [
      { id: "inbox", name: "Inbox", role: "inbox" },
      { id: "drafts", name: "Drafts", role: "drafts" },
      { id: "sent", name: "Sent", role: "sent" },
    ],
    identities: [
      { id: "id-other", email: "other@example.com" },
      { id: "id-me", email: "me@example.com", name: "Me" },
    ],
  });
  vi.stubGlobal("fetch", server.fetch);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function send(cfg: unknown = config, e: Epub = epub, s: Record<string, string> = secrets) {
  const { ctx } = fakeCtx({ hosts: delivery.hosts, secrets: s });
  return delivery.send(ctx, KindleJmapConfig.parse(cfg), e);
}

describe("kindle-jmap", () => {
  it("passes the delivery contract", async () => {
    await checkDelivery(delivery, { config, epub, secrets });
  });

  it("uploads the EPUB, then drafts and submits it in one request", async () => {
    const result = await send();
    expect(result?.message).toBe('Sent "Daily, Dec 5" to reader_123@kindle.com');

    const [upload] = [...server.uploads.values()];
    expect(upload?.type).toBe("application/epub+zip");
    expect(upload?.data).toEqual(epub.bytes);

    expect(server.batches.at(-1)).toEqual(["Email/set", "EmailSubmission/set"]);
    const draft = server.created[0] as Record<string, unknown>;
    expect(draft).toMatchObject({
      from: [{ name: "Me", email: "me@example.com" }],
      to: [{ name: null, email: "reader_123@kindle.com" }],
      subject: "Daily, Dec 5",
    });
    const parts = (draft.bodyStructure as { subParts: Record<string, unknown>[] }).subParts;
    const blobId = [...server.uploads.keys()][0];
    expect(parts[1]).toEqual({
      blobId,
      type: "application/epub+zip",
      name: "Daily, Dec 5.epub",
      disposition: "attachment",
    });
    expect(server.submissions).toEqual([
      expect.objectContaining({ identityId: "id-me", emailId: expect.any(String) }),
    ]);
  });

  it("moves the sent message from Drafts to Sent", async () => {
    await send();
    const sent = server.emails.at(-1);
    expect(sent?.mailboxIds).toEqual({ sent: true });
    expect(sent?.keywords).toEqual({ $seen: true });
  });

  it("refuses an EPUB over the size cap before contacting the server", async () => {
    const big: Epub = { ...epub, bytes: new Uint8Array(KINDLE_MAX_BYTES + 1) };
    await expect(send(config, big)).rejects.toThrow(EpubTooLargeForKindleError);
    expect(server.requests).toEqual([]);
    expect(delivery.maxBytes).toBe(KINDLE_MAX_BYTES);
  });

  it("fails permanently for an unknown identity or a missing token", async () => {
    await expect(send({ ...config, fromAddress: "nobody@example.com" })).rejects.toThrow(
      /No sending identity/,
    );
    await expect(send(config, epub, {})).rejects.toThrow(PermanentError);
    expect(server.submissions).toEqual([]);
  });

  it("only accepts Kindle addresses", () => {
    expect(() => KindleJmapConfig.parse({ ...config, kindleAddress: "me@gmail.com" })).toThrow();
    expect(KindleJmapConfig.parse({ ...config, kindleAddress: "x@free.kindle.com" })).toBeTruthy();
  });
});

describe("kindleFilename", () => {
  it("names the attachment after the edition title", () => {
    expect(kindleFilename("Morning reading for Saturday, the 5th of December, 2026")).toBe(
      "Morning reading for Saturday, the 5th of December, 2026.epub",
    );
    expect(kindleFilename('A/B: "c" (1 of 2)')).toBe("A-B. -c- (1 of 2).epub");
    expect(kindleFilename("  ")).toBe("Edition.epub");
  });
});
