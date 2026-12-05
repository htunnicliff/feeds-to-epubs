import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint, sessionMiddleware } from "better-auth/api";
import * as z from "zod";
import type { Db } from "../db/db.ts";

export type InvitePurpose = "signup" | "recover";
export type Role = "user" | "admin";

export interface Invite {
  id: string;
  purpose: InvitePurpose;
  role: Role;
  email: string | null;
  userId: string | null;
  createdBy: string | null;
  createdAt: number;
  expiresAt: number;
  usedAt: number | null;
  usedBy: string | null;
  revokedAt: number | null;
}

export const DEFAULT_INVITE_TTL_MS = 48 * 60 * 60 * 1000;

interface InviteRow {
  id: string;
  purpose: InvitePurpose;
  role: Role;
  email: string | null;
  user_id: string | null;
  created_by: string | null;
  created_at: number;
  expires_at: number;
  used_at: number | null;
  used_by: string | null;
  revoked_at: number | null;
}

function fromRow(r: InviteRow): Invite {
  return {
    id: r.id,
    purpose: r.purpose,
    role: r.role,
    email: r.email,
    userId: r.user_id,
    createdBy: r.created_by,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    usedAt: r.used_at,
    usedBy: r.used_by,
    revokedAt: r.revoked_at,
  };
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** 32 random bytes, base64url: 256 bits, so guessing is infeasible. */
export function generateToken(): string {
  return randomBytes(32).toString("base64url");
}

export interface CreateInviteInput {
  purpose: InvitePurpose;
  role?: Role;
  email?: string | null;
  userId?: string | null;
  createdBy?: string | null;
  ttlMs?: number;
}

/** Create an invite. The plaintext token is returned only here. */
export function createInvite(
  db: Db,
  input: CreateInviteInput,
  now = Date.now(),
): { invite: Invite; token: string } {
  if (input.purpose === "recover" && !input.userId)
    throw new Error("A recover invite needs a userId");
  const token = generateToken();
  const id = randomUUID();
  db.prepare(
    `INSERT INTO invite (id, token_hash, purpose, role, email, user_id, created_by, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    hashToken(token),
    input.purpose,
    input.role ?? "user",
    input.email?.toLowerCase() ?? null,
    input.userId ?? null,
    input.createdBy ?? null,
    now,
    now + (input.ttlMs ?? DEFAULT_INVITE_TTL_MS),
  );
  return { invite: getInvite(db, id)!, token };
}

export function getInvite(db: Db, id: string): Invite | null {
  const row = db.prepare("SELECT * FROM invite WHERE id = ?").get(id) as InviteRow | undefined;
  return row ? fromRow(row) : null;
}

export function listInvites(db: Db): Invite[] {
  return (
    db
      .prepare("SELECT * FROM invite ORDER BY created_at DESC LIMIT 200")
      .all() as unknown as InviteRow[]
  ).map(fromRow);
}

/** Find a live (unused, unexpired, unrevoked) invite by its token, without consuming it. */
export function findLiveInvite(db: Db, token: string, now = Date.now()): Invite | null {
  const row = db
    .prepare(
      "SELECT * FROM invite WHERE token_hash = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?",
    )
    .get(hashToken(token), now) as InviteRow | undefined;
  return row ? fromRow(row) : null;
}

export function hasLiveAdminInvite(db: Db, now = Date.now()): boolean {
  return !!db
    .prepare(
      "SELECT 1 FROM invite WHERE purpose = 'signup' AND role = 'admin' AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?",
    )
    .get(now);
}

export function revokeInvite(db: Db, id: string, now = Date.now()): boolean {
  return (
    db
      .prepare(
        "UPDATE invite SET revoked_at = ? WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL",
      )
      .run(now, id).changes === 1
  );
}

/**
 * Validate and mark an invite used in one statement, so exactly one of any
 * concurrent redemptions wins. `db` may be inside a caller's transaction.
 * Returns null when the token is unknown, used, revoked, expired or for
 * another purpose.
 */
export function consumeInvite(
  db: Db,
  token: string,
  opts: { purpose: InvitePurpose; usedBy: string | null; now?: number },
): Invite | null {
  const now = opts.now ?? Date.now();
  const row = db
    .prepare(
      `UPDATE invite SET used_at = ?, used_by = ?
       WHERE token_hash = ? AND purpose = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?
       RETURNING *`,
    )
    .get(now, opts.usedBy, hashToken(token), opts.purpose, now) as InviteRow | undefined;
  return row ? fromRow(row) : null;
}

/** Record who redeemed a signup invite once the user row exists. */
export function setInviteUsedBy(db: Db, id: string, userId: string): void {
  db.prepare("UPDATE invite SET used_by = ? WHERE id = ?").run(userId, id);
}

export function inviteUrl(publicUrl: URL, token: string): string {
  return new URL(`/invite/${token}`, publicUrl).toString();
}

function requireAdmin(session: { user: object } | null | undefined): void {
  // `role` comes from the admin plugin, which this plugin's types don't see.
  const role = session && "role" in session.user ? session.user.role : undefined;
  if (role !== "admin") throw new APIError("FORBIDDEN", { message: "Admins only" });
}

/**
 * Better Auth plugin exposing admin-only invite endpoints. The invite table
 * lives in the app's own migrations (STRICT, integer timestamps).
 */
export function invitesPlugin(db: Db, publicUrl: URL) {
  return {
    id: "invites",
    endpoints: {
      createInvite: createAuthEndpoint(
        "/invite/create",
        {
          method: "POST",
          use: [sessionMiddleware],
          body: z.object({
            purpose: z.enum(["signup", "recover"]),
            role: z.enum(["user", "admin"]).optional(),
            email: z.email().optional(),
            userId: z.string().optional(),
            ttlHours: z
              .number()
              .int()
              .min(1)
              .max(24 * 14)
              .optional(),
          }),
        },
        async (ctx) => {
          requireAdmin(ctx.context.session);
          const { purpose, role, email, userId, ttlHours } = ctx.body;
          if (purpose === "recover") {
            const user = userId ? await ctx.context.internalAdapter.findUserById(userId) : null;
            if (!user)
              throw new APIError("BAD_REQUEST", { message: "Unknown user for recovery invite" });
          } else if (email && (await ctx.context.internalAdapter.findUserByEmail(email))) {
            throw new APIError("BAD_REQUEST", { message: "A user with that email already exists" });
          }
          const { invite, token } = createInvite(db, {
            purpose,
            role: purpose === "signup" ? (role ?? "user") : "user",
            email: email ?? null,
            userId: purpose === "recover" ? userId : null,
            createdBy: ctx.context.session.user.id,
            ttlMs: ttlHours ? ttlHours * 3_600_000 : undefined,
          });
          return ctx.json({ invite, url: inviteUrl(publicUrl, token) });
        },
      ),
      listInvites: createAuthEndpoint(
        "/invite/list",
        { method: "GET", use: [sessionMiddleware] },
        async (ctx) => {
          requireAdmin(ctx.context.session);
          return ctx.json({ invites: listInvites(db) });
        },
      ),
      revokeInvite: createAuthEndpoint(
        "/invite/revoke",
        { method: "POST", use: [sessionMiddleware], body: z.object({ id: z.string() }) },
        async (ctx) => {
          requireAdmin(ctx.context.session);
          return ctx.json({ revoked: revokeInvite(db, ctx.body.id) });
        },
      ),
    },
  } satisfies BetterAuthPlugin;
}
