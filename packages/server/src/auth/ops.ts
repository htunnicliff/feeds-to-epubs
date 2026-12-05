// Operator actions shared by the first-boot check and the CLI. They work on
// the database directly, so they need no HTTP session and no auth secret.
import type { Db } from "../db/db.ts";
import type { Logger } from "../log.ts";
import { createInvite, hasLiveAdminInvite, type Invite, inviteUrl } from "./invites.ts";

export interface UserRow {
  id: string;
  email: string;
  name: string;
  role: string | null;
}

export function countUsers(db: Db): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM "user"`).get() as { n: number }).n;
}

export function findUserByEmail(db: Db, email: string): UserRow | null {
  const row = db
    .prepare(`SELECT id, email, name, role FROM "user" WHERE email = ?`)
    .get(email.trim().toLowerCase()) as UserRow | undefined;
  return row ?? null;
}

/**
 * On a fresh install (no users, no live admin invite), create an admin invite
 * and log its URL. It is logged once: later boots see the live invite and stay
 * quiet. If the URL is lost, `cli.ts invite --admin` makes another.
 */
export function ensureFirstAdminInvite(db: Db, publicUrl: URL, log: Logger): string | null {
  if (countUsers(db) > 0 || hasLiveAdminInvite(db)) return null;
  const { invite, token } = createInvite(db, { purpose: "signup", role: "admin" });
  const url = inviteUrl(publicUrl, token);
  log.info("first-boot admin invite created; open this URL to register a passkey", {
    url,
    expiresAt: new Date(invite.expiresAt).toISOString(),
  });
  return url;
}

export function createSignupInvite(
  db: Db,
  publicUrl: URL,
  opts: { email?: string; admin?: boolean },
): { invite: Invite; url: string } {
  const email = opts.email?.trim().toLowerCase();
  if (email !== undefined && !/^[^\s@]+@[^\s@]+$/.test(email))
    throw new Error(`Not an email address: ${opts.email}`);
  if (email && findUserByEmail(db, email))
    throw new Error(`A user with email ${email} already exists`);
  const { invite, token } = createInvite(db, {
    purpose: "signup",
    role: opts.admin ? "admin" : "user",
    email: email ?? null,
  });
  return { invite, url: inviteUrl(publicUrl, token) };
}

export function createRecoveryInvite(
  db: Db,
  publicUrl: URL,
  email: string,
): { invite: Invite; url: string } {
  const user = findUserByEmail(db, email);
  if (!user) throw new Error(`No user with email ${email}`);
  const { invite, token } = createInvite(db, {
    purpose: "recover",
    userId: user.id,
    email: user.email,
  });
  return { invite, url: inviteUrl(publicUrl, token) };
}

/** Delete every session of a user, signing them out everywhere. */
export function revokeSessions(db: Db, email: string): number {
  const user = findUserByEmail(db, email);
  if (!user) throw new Error(`No user with email ${email}`);
  return Number(db.prepare(`DELETE FROM "session" WHERE userId = ?`).run(user.id).changes);
}
