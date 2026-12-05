import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import type { Db } from "../db/db.ts";

/**
 * Account rules Better Auth doesn't enforce by itself:
 * - a user can't delete their last passkey (they'd be locked out; recovery
 *   then needs an operator).
 */
export function accountGuardsPlugin(db: Db) {
  return {
    id: "f2e-account-guards",
    hooks: {
      before: [
        {
          matcher: (ctx) => ctx.path === "/passkey/delete-passkey",
          handler: createAuthMiddleware(async (ctx) => {
            const session = await getSessionFromCtx(ctx);
            // No session: the endpoint's own middleware rejects the request.
            if (!session) return;
            const { n } = db
              .prepare("SELECT COUNT(*) AS n FROM passkey WHERE userId = ?")
              .get(session.user.id) as { n: number };
            if (n <= 1)
              throw new APIError("BAD_REQUEST", {
                message: "You can't delete your only passkey. Add another one first.",
              });
          }),
        },
      ],
    },
  } satisfies BetterAuthPlugin;
}
