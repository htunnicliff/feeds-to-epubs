import { randomUUID } from "node:crypto";
import { cimd } from "@better-auth/cimd";
import { fetchClientMetadataResource } from "@better-auth/cimd/node";
import { mcp } from "@better-auth/mcp";
import { passkey } from "@better-auth/passkey";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { APIError } from "better-auth/api";
import { getMigrations } from "better-auth/db/migration";
import { admin, jwt } from "better-auth/plugins";
import type { Db } from "../db/db.ts";
import * as z from "zod";
import type { Logger } from "../log.ts";
import { accountGuardsPlugin } from "./guards.ts";
import { consumeInvite, findLiveInvite, invitesPlugin, setInviteUsedBy } from "./invites.ts";

/**
 * What the browser passes as the passkey plugin's `context` when redeeming
 * an invite: the token, plus name/email for a new account.
 */
export const RegistrationContext = z.object({
  token: z.string().min(20).max(200),
  name: z.string().trim().min(1).max(100).optional(),
  email: z.email().max(254).optional(),
});
export type RegistrationContext = z.infer<typeof RegistrationContext>;

function parseContext(raw: string | null | undefined): RegistrationContext {
  if (!raw) throw new APIError("BAD_REQUEST", { message: "An invite is required" });
  try {
    return RegistrationContext.parse(JSON.parse(raw));
  } catch {
    throw new APIError("BAD_REQUEST", { message: "Invalid invite" });
  }
}

export interface AuthDeps {
  db: Db;
  publicUrl: URL;
  secret: string;
  log: Logger;
  appName?: string;
}

/** The MCP endpoint, and the audience its access tokens are bound to. */
export function mcpResource(publicUrl: URL): string {
  return new URL("/mcp", publicUrl.origin).href;
}

export function authOptions({ db, publicUrl, secret, log, appName = "Feeds to EPUBs" }: AuthDeps) {
  const secure = publicUrl.protocol === "https:";
  return {
    appName,
    // Shares the app's node:sqlite database.
    database: db,
    secret,
    baseURL: publicUrl.origin,
    basePath: "/api/auth",
    trustedOrigins: [publicUrl.origin],
    // The JWT plugin's session-token route: session JWTs share the access
    // token signing key, so they must never be handed out (see mcp below).
    disabledPaths: ["/token"],
    // No emailAndPassword and no social providers, so no sign-up path exists.
    emailAndPassword: { enabled: false },
    socialProviders: {},
    session: {
      expiresIn: 60 * 60 * 24 * 14,
      updateAge: 60 * 60 * 24,
      freshAge: 60 * 60,
    },
    user: {
      deleteUser: { enabled: false },
      changeEmail: { enabled: false },
      additionalFields: {
        // Set by the session hook below; shown in the admin users list.
        lastSignInAt: { type: "date", required: false, input: false },
      },
    },
    databaseHooks: {
      session: {
        create: {
          after: async (session) => {
            db.prepare(`UPDATE "user" SET lastSignInAt = ? WHERE id = ?`).run(
              new Date().toISOString(),
              session.userId,
            );
          },
        },
      },
    },
    rateLimit: {
      enabled: true,
      storage: "database",
      window: 60,
      max: 60,
      customRules: {
        "/passkey/generate-authenticate-options": { window: 60, max: 20 },
        "/passkey/verify-authentication": { window: 60, max: 10 },
        "/passkey/generate-register-options": { window: 60, max: 10 },
        "/passkey/verify-registration": { window: 60, max: 10 },
      },
    },
    advanced: {
      // Secure cookies get Better Auth's `__Secure-` prefix. Better Auth can't
      // use `__Host-`, but these cookies meet its rules anyway: Secure, Path=/
      // and no Domain.
      useSecureCookies: secure,
      cookiePrefix: "f2e",
      defaultCookieAttributes: { sameSite: "strict", httpOnly: true, secure, path: "/" },
      // The node adapter sets this header to the trusted client address.
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
      database: { generateId: () => randomUUID() },
    },
    logger: {
      level: "warn",
      log: (level, message, ...args) => {
        const fields = args.length ? { args } : undefined;
        if (level === "error") log.error(`better-auth: ${message}`, fields);
        else if (level === "warn") log.warn(`better-auth: ${message}`, fields);
        else log.info(`better-auth: ${message}`, fields);
      },
    },
    plugins: [
      admin({ defaultRole: "user", adminRoles: ["admin"] }),
      passkey({
        rpID: publicUrl.hostname,
        rpName: appName,
        origin: publicUrl.origin,
        authenticatorSelection: { userVerification: "required", residentKey: "required" },
        registration: {
          requireSession: false,
          // Runs when the browser asks for registration options. Validates
          // the invite without consuming it; nothing is written yet.
          resolveUser: async ({ ctx, context }) => {
            const input = parseContext(context);
            const invite = findLiveInvite(db, input.token);
            if (!invite)
              throw new APIError("BAD_REQUEST", {
                message: "This invite is invalid or has expired",
              });
            if (invite.purpose === "recover") {
              const user = await ctx.context.internalAdapter.findUserById(invite.userId!);
              if (!user)
                throw new APIError("BAD_REQUEST", {
                  message: "This invite is invalid or has expired",
                });
              return { id: user.id, name: user.email, displayName: user.name };
            }
            const email = (invite.email ?? input.email)?.toLowerCase();
            if (!email || !input.name)
              throw new APIError("BAD_REQUEST", { message: "Name and email are required" });
            if (await ctx.context.internalAdapter.findUserByEmail(email)) {
              throw new APIError("BAD_REQUEST", {
                message: "An account with that email already exists",
              });
            }
            // Placeholder id: the real user is created after verification.
            return { id: `pending:${invite.id}`, name: email, displayName: input.name };
          },
          // Runs after the authenticator response verifies, inside the same
          // transaction that stores the passkey (with createSession: true).
          // Consumes the invite atomically and creates or resolves the user.
          afterVerification: async ({ ctx, user, context }) => {
            if (!context) {
              // Session path: a signed-in user adding a passkey.
              if (user.id.startsWith("pending:"))
                throw new APIError("BAD_REQUEST", { message: "An invite is required" });
              return { userId: user.id };
            }
            const input = parseContext(context);
            const live = findLiveInvite(db, input.token);
            if (!live)
              throw new APIError("BAD_REQUEST", {
                message: "This invite is invalid or has expired",
              });
            if (live.purpose === "recover") {
              const used = consumeInvite(db, input.token, {
                purpose: "recover",
                usedBy: live.userId,
              });
              if (!used || used.userId !== user.id)
                throw new APIError("BAD_REQUEST", { message: "This invite has already been used" });
              return { userId: used.userId };
            }
            const used = consumeInvite(db, input.token, { purpose: "signup", usedBy: null });
            if (!used || user.id !== `pending:${used.id}`)
              throw new APIError("BAD_REQUEST", { message: "This invite has already been used" });
            const created = await ctx.context.internalAdapter.createUser(
              {
                email: user.name,
                name: user.displayName ?? user.name,
                emailVerified: false,
                role: used.role,
              },
              { method: "passkey-invite" },
            );
            setInviteUsedBy(db, used.id, created.id);
            log.info("user created from invite", {
              userId: created.id,
              inviteId: used.id,
              role: used.role,
            });
            return { userId: created.id };
          },
        },
      }),
      invitesPlugin(db, publicUrl),
      accountGuardsPlugin(db),
      // Claude connector (MCP): an OAuth 2.1 provider whose access tokens are
      // JWTs bound to /mcp. Clients identify themselves with a Client ID
      // Metadata Document (MCP 2026-07-28) or, for older clients, open dynamic
      // registration. Either way nothing happens until the user signs in with
      // a passkey and approves the client on the consent page.
      jwt({ disableSettingJwtHeader: true }),
      mcp({
        resource: mcpResource(publicUrl),
        loginPage: "/sign-in",
        consentPage: "/connect",
        scopes: ["openid", "profile", "offline_access"],
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationDefaultApplicationType: "infer",
        refreshTokenReuseInterval: 0,
      }),
      cimd({ fetchClientMetadataResource, metadataProfile: "mcp-2026-07-28" }),
    ],
  } satisfies BetterAuthOptions;
}

export function createAuth(deps: AuthDeps) {
  return betterAuth(authOptions(deps));
}

export type Auth = ReturnType<typeof createAuth>;

/** Create or update Better Auth's tables (run at boot, before app migrations). */
export async function migrateAuth(deps: AuthDeps): Promise<void> {
  const { runMigrations } = await getMigrations(authOptions(deps));
  await runMigrations();
}

/**
 * The only Better Auth routes reachable over HTTP. Anything else under
 * /api/auth is a 404, even if an upgrade adds endpoints (e.g. a sign-up
 * path). Account and admin pages call `auth.api` server-side instead.
 */
export const PUBLIC_AUTH_ROUTES: ReadonlyArray<readonly [method: string, path: string]> = [
  ["GET", "/api/auth/get-session"],
  ["POST", "/api/auth/sign-out"],
  ["GET", "/api/auth/passkey/generate-authenticate-options"],
  ["POST", "/api/auth/passkey/verify-authentication"],
  ["GET", "/api/auth/passkey/generate-register-options"],
  ["POST", "/api/auth/passkey/verify-registration"],
  // Signed-in account management (each endpoint requires a session).
  ["POST", "/api/auth/passkey/update-passkey"],
  ["POST", "/api/auth/passkey/delete-passkey"],
  ["POST", "/api/auth/revoke-other-sessions"],
  // Admin-only (each endpoint checks the admin role itself).
  ["POST", "/api/auth/invite/create"],
  ["POST", "/api/auth/invite/revoke"],
  ["POST", "/api/auth/admin/ban-user"],
  ["POST", "/api/auth/admin/unban-user"],
  ["POST", "/api/auth/admin/revoke-user-sessions"],
  // Claude connector (MCP): OAuth authorization server.
  ["GET", "/api/auth/oauth2/authorize"],
  ["POST", "/api/auth/oauth2/consent"],
  ["POST", "/api/auth/oauth2/continue"],
  ["POST", "/api/auth/oauth2/token"],
  ["POST", "/api/auth/oauth2/register"],
  ["POST", "/api/auth/oauth2/revoke"],
  ["GET", "/api/auth/jwks"],
];

/**
 * Called by OAuth clients' servers, not our pages: no cookies, no Origin.
 * They authenticate with PKCE, client credentials or a bearer token instead,
 * so the same-origin check doesn't apply.
 */
export const MACHINE_ROUTES: ReadonlyArray<readonly [method: string, path: string]> = [
  ["POST", "/api/auth/oauth2/token"],
  ["POST", "/api/auth/oauth2/register"],
  ["POST", "/api/auth/oauth2/revoke"],
  ["POST", "/mcp"],
];

export function isMachineRoute(method: string, pathname: string): boolean {
  return MACHINE_ROUTES.some(([m, p]) => m === method && p === pathname);
}

export function isPublicAuthRoute(method: string, pathname: string): boolean {
  return PUBLIC_AUTH_ROUTES.some(([m, p]) => m === method && p === pathname);
}
