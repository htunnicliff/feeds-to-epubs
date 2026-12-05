import { parseArgs } from "node:util";
import { createRecoveryInvite, createSignupInvite, revokeSessions } from "../auth/ops.ts";
import type { Db } from "../db/db.ts";
import type { SecretStore } from "../plugins/secrets.ts";

export const USAGE = `Usage: node src/cli.ts <command> [options]

Commands:
  invite [--email <address>] [--admin]   Create a signup invite and print its URL
  recover <email>                        Create a recovery invite for a user who lost their passkeys
  revoke-sessions <email>                Sign a user out everywhere
  rotate-key                             Re-encrypt plugin secrets under the current PLUGIN_MASTER_KEY
  help                                   Show this message

Invites expire after 48 hours and work once.`;

export interface CliDeps {
  db: Db;
  publicUrl: URL;
  /** Opens the plugin secret store (reads PLUGIN_MASTER_KEY); only rotate-key needs it. */
  secretStore?: () => SecretStore;
  out: (line: string) => void;
  err: (line: string) => void;
}

const expiry = (ms: number) => new Date(ms).toISOString();

/** Run one CLI command. Returns the process exit code. */
export function runCli(argv: string[], deps: CliDeps): number {
  const [command, ...rest] = argv;
  try {
    switch (command) {
      case "invite": {
        const { values } = parseArgs({
          args: rest,
          options: { email: { type: "string" }, admin: { type: "boolean", default: false } },
          strict: true,
        });
        const { invite, url } = createSignupInvite(deps.db, deps.publicUrl, values);
        const kind = invite.role === "admin" ? "Admin invite" : "Invite";
        const who = invite.email ? ` for ${invite.email}` : "";
        deps.out(`${kind}${who}, expires ${expiry(invite.expiresAt)}:`);
        deps.out(url);
        return 0;
      }
      case "recover": {
        const email = onePositional(rest, "recover <email>");
        const { invite, url } = createRecoveryInvite(deps.db, deps.publicUrl, email);
        deps.out(`Recovery invite for ${invite.email}, expires ${expiry(invite.expiresAt)}:`);
        deps.out(url);
        return 0;
      }
      case "revoke-sessions": {
        const email = onePositional(rest, "revoke-sessions <email>");
        const n = revokeSessions(deps.db, email);
        deps.out(`Revoked ${n} session${n === 1 ? "" : "s"} for ${email.trim().toLowerCase()}.`);
        return 0;
      }
      case "rotate-key": {
        if (!deps.secretStore) throw new Error("PLUGIN_MASTER_KEY is not available");
        const { updated, unreadable } = deps.secretStore().reencrypt();
        deps.out(
          `Re-encrypted ${updated} plugin secret${updated === 1 ? "" : "s"} under the current key.`,
        );
        if (unreadable) {
          deps.err(
            `${unreadable} secret${unreadable === 1 ? " uses" : "s use"} a key that isn't in PLUGIN_MASTER_KEY; users must enter ${unreadable === 1 ? "it" : "them"} again.`,
          );
          return 1;
        }
        return 0;
      }
      case "help":
      case "--help":
      case "-h":
        deps.out(USAGE);
        return 0;
      case undefined:
        deps.err(USAGE);
        return 2;
      default:
        deps.err(`Unknown command: ${command}\n\n${USAGE}`);
        return 2;
    }
  } catch (error) {
    deps.err(`Error: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

function onePositional(args: string[], usage: string): string {
  const { positionals } = parseArgs({ args, allowPositionals: true, strict: true });
  if (positionals.length !== 1) throw new Error(`Usage: node src/cli.ts ${usage}`);
  return positionals[0];
}
