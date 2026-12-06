import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { type Auth, mcpResource } from "../auth/auth.ts";
import type { Pipeline } from "../core/pipeline.ts";
import type { Edition, Repo, Run } from "../core/repo.ts";
import type { Logger } from "../log.ts";
import type { Registry } from "../plugins/registry.ts";
import type { Db } from "../db/db.ts";
import { hasConsent } from "../web/connect.ts";
import { describeTrigger } from "../web/editions.ts";

export interface McpDeps {
  auth: Auth;
  db: Db;
  repo: Repo;
  pipeline: Pipeline;
  registry: Registry;
  publicUrl: URL;
  log: Logger;
}

/** Runs started from Claude say so on the run page. */
export const MCP_TRIGGER = "claude";
const LOG_TAIL = 4000;

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

function runSummary(run: Run, publicUrl: URL) {
  return {
    id: run.id,
    editionId: run.editionId,
    status: run.status,
    trigger: run.trigger,
    startedAt: iso(run.startedAt),
    finishedAt: iso(run.finishedAt),
    itemCount: run.itemCount,
    error: run.error,
    url: new URL(`/editions/${run.editionId}/runs/${run.id}`, publicUrl).href,
  };
}

const result = (value: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
});
const failure = (message: string) => ({
  content: [{ type: "text" as const, text: message }],
  isError: true,
});

/**
 * The tools Claude gets for one signed-in user. Everything is scoped to
 * `userId`, the subject of the verified access token: an edition or run id
 * from another account reads as "not found".
 */
export function createMcpServer(deps: McpDeps, userId: string): McpServer {
  const { repo, pipeline, registry, publicUrl, log } = deps;
  const server = new McpServer({ name: "feeds-to-epubs", version: "1.0.0" });
  const describeEdition = (e: Edition) => {
    const last = repo.listRuns(userId, e.id, 1)[0];
    return {
      id: e.id,
      name: e.name,
      enabled: e.enabled,
      delivery: registry.delivery(e.deliveryPluginId)?.name ?? e.deliveryPluginId,
      trigger: describeTrigger(e),
      nextRunAt: iso(e.nextRunAt),
      unsentItems: repo.systemCountUnsent(e.id),
      lastRun: last ? runSummary(last, publicUrl) : null,
    };
  };

  server.registerTool(
    "list_editions",
    {
      title: "List editions",
      description:
        "List your editions (each one builds an EPUB from its sources and delivers it, e.g. to a Kindle), with their schedule, unsent item count and last run.",
      annotations: { readOnlyHint: true },
    },
    async () => result(repo.listEditions(userId).map(describeEdition)),
  );

  server.registerTool(
    "build_edition",
    {
      title: "Build and send an edition now",
      description:
        "Build an edition from its unsent items and deliver it now (for a Send to Kindle edition, this emails the book to the Kindle). Returns the run; check it with get_run. An edition with nothing new is skipped, not sent.",
      inputSchema: z.object({ edition_id: z.string().describe("Edition id from list_editions") }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ edition_id }) => {
      const edition = repo.getEdition(userId, edition_id);
      if (!edition) return failure(`No edition with id ${edition_id}`);
      const run = pipeline.startInBackground(edition, MCP_TRIGGER);
      if (!run) return failure(`"${edition.name}" is already building. Check its last run.`);
      log.info("build started from Claude", { edition: edition.id, run: run.id, user: userId });
      return result({ started: true, edition: edition.name, run: runSummary(run, publicUrl) });
    },
  );

  server.registerTool(
    "list_waiting_items",
    {
      title: "List an edition's waiting items",
      description:
        "The items an edition hasn't delivered yet, oldest first: what its next book would contain (up to 200 per book). Each has its title, source, author, link and date.",
      inputSchema: z.object({
        edition_id: z.string().describe("Edition id from list_editions"),
        limit: z.number().int().min(1).max(200).optional().describe("Default 50"),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ edition_id, limit }) => {
      const edition = repo.getEdition(userId, edition_id);
      if (!edition) return failure(`No edition with id ${edition_id}`);
      return result({
        edition: edition.name,
        total: repo.systemCountUnsent(edition.id),
        items: repo.systemUnsentSummaries(edition.id, limit ?? 50).map((i) => ({
          ...i,
          publishedAt: iso(i.publishedAt),
        })),
      });
    },
  );

  server.registerTool(
    "get_run",
    {
      title: "Get a run",
      description:
        "Status, item count, error and log of one run (a build of an edition). Status is running, success, failed or skipped.",
      inputSchema: z.object({
        run_id: z.string().describe("Run id from build_edition or list_runs"),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ run_id }) => {
      const run = repo.getRun(userId, run_id);
      if (!run) return failure(`No run with id ${run_id}`);
      const tail = run.log.length > LOG_TAIL ? `…${run.log.slice(-LOG_TAIL)}` : run.log;
      return result({ ...runSummary(run, publicUrl), log: tail });
    },
  );

  server.registerTool(
    "list_runs",
    {
      title: "List an edition's runs",
      description: "Recent runs of one edition, newest first.",
      inputSchema: z.object({
        edition_id: z.string().describe("Edition id from list_editions"),
        limit: z.number().int().min(1).max(50).optional().describe("Default 10"),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ edition_id, limit }) => {
      if (!repo.getEdition(userId, edition_id)) return failure(`No edition with id ${edition_id}`);
      return result(
        repo.listRuns(userId, edition_id, limit ?? 10).map((r) => runSummary(r, publicUrl)),
      );
    },
  );

  return server;
}

/**
 * `POST /mcp`: verifies the bearer access token (signature, issuer, audience
 * bound to /mcp, expiry) and serves MCP for the token's user. Both the
 * 2026-07-28 protocol and stateless 2025-era requests are answered.
 */
export function createMcpRoute(deps: McpDeps): (req: Request) => Promise<Response> {
  const handler = createMcpHandler((ctx) => {
    const userId = ctx.authInfo?.extra?.userId;
    if (typeof userId !== "string") throw new Error("MCP request without a verified user");
    return createMcpServer(deps, userId);
  });
  return requireMcpAuth(
    deps.auth,
    async (request, claims) => {
      const userId = typeof claims.sub === "string" ? claims.sub : null;
      const clientId = typeof claims.azp === "string" ? claims.azp : null;
      // Disconnecting an app on the account page takes effect at once, even
      // for access tokens that haven't expired.
      if (
        !userId ||
        !clientId ||
        !hasConsent(deps.db, userId, clientId) ||
        !(await userCanUseMcp(deps, userId))
      )
        return Response.json({ error: "invalid_token" }, { status: 401 });
      return handler.fetch(request, {
        authInfo: {
          token: "",
          clientId,
          scopes: typeof claims.scope === "string" ? claims.scope.split(" ") : [],
          expiresAt: typeof claims.exp === "number" ? claims.exp : undefined,
          extra: { userId },
        },
      });
    },
    { resource: mcpResource(deps.publicUrl) },
  );
}

/** Tokens outlive bans: check the account on every request. */
async function userCanUseMcp(deps: McpDeps, userId: string): Promise<boolean> {
  const ctx = await deps.auth.$context;
  const user = (await ctx.internalAdapter.findUserById(userId)) as {
    banned?: boolean | null;
    banExpires?: Date | null;
  } | null;
  if (!user) return false;
  return !user.banned || (user.banExpires != null && user.banExpires.getTime() < Date.now());
}
