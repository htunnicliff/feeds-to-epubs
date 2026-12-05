import { randomUUID } from "node:crypto";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import { admin } from "better-auth/plugins";
import type { Db } from "../db/db.ts";
import type { Logger } from "../log.ts";
import { invitesPlugin } from "./invites.ts";

export interface AuthDeps {
  db: Db;
  publicUrl: URL;
  secret: string;
  log: Logger;
  appName?: string;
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
    // No emailAndPassword and no social providers, so no sign-up path exists.
    emailAndPassword: { enabled: false },
    socialProviders: {},
    session: {
      expiresIn: 60 * 60 * 24 * 14,
      updateAge: 60 * 60 * 24,
      freshAge: 60 * 60,
    },
    user: { deleteUser: { enabled: false }, changeEmail: { enabled: false } },
    rateLimit: {
      enabled: true,
      storage: "database",
      window: 60,
      max: 60,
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
    plugins: [admin({ defaultRole: "user", adminRoles: ["admin"] }), invitesPlugin(db, publicUrl)],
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
];

export function isPublicAuthRoute(method: string, pathname: string): boolean {
  return PUBLIC_AUTH_ROUTES.some(([m, p]) => m === method && p === pathname);
}
