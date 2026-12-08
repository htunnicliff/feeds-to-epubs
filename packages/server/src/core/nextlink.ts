import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Next-edition link tokens are signed, not stored: `<edition id>.<epoch>.<signature>`,
 * where the signature is an HMAC of the first two parts under the server's
 * secret. Checking one needs only the secret and the edition's current
 * `link_epoch`; replacing an edition's link bumps the epoch, which kills every
 * token signed under the old one. (Rotating the server secret kills them all.)
 */

const SIGNATURE_BYTES = 16;
const SHAPE = /^([A-Za-z0-9_-]{1,100})\.(\d{1,9})\.([A-Za-z0-9_-]{22})$/;

function sign(secret: string, editionId: string, epoch: number): Buffer {
  return createHmac("sha256", secret)
    .update(`feeds-to-epubs:next-link:v1:${editionId}:${epoch}`)
    .digest()
    .subarray(0, SIGNATURE_BYTES);
}

export function signNextLink(secret: string, editionId: string, epoch: number): string {
  return `${editionId}.${epoch}.${sign(secret, editionId, epoch).toString("base64url")}`;
}

/** The edition and epoch a genuine token was signed for, or null for anything else. */
export function verifyNextLink(
  secret: string,
  token: string,
): { editionId: string; epoch: number } | null {
  const m = SHAPE.exec(token);
  if (!m) return null;
  const editionId = m[1];
  const epoch = Number(m[2]);
  const given = Buffer.from(m[3], "base64url");
  const expected = sign(secret, editionId, epoch);
  return given.length === expected.length && timingSafeEqual(given, expected)
    ? { editionId, epoch }
    : null;
}

/** The link that ends a book; `web/next.ts` serves it. */
export function nextLinkUrl(publicUrl: URL, token: string): string {
  return new URL(`/next/${token}`, publicUrl).href;
}
