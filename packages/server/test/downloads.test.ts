import { access } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { createEditionFiles } from "../src/core/files.ts";
import { MANUAL_TRIGGER } from "../src/core/trigger.ts";
import { get, makeTestApp, post, signInAs } from "./helpers.ts";

const bytes = new TextEncoder().encode("PK epub bytes");

async function setup() {
  const t = await makeTestApp();
  const ada = await signInAs(t.auth, { email: "ada@example.com" });
  const bob = await signInAs(t.auth, { email: "bob@example.com" });
  const edition = t.repo.createEdition(ada.user.id, {
    name: "Daily",
    trigger: MANUAL_TRIGGER,
    transforms: [],
    deliveryPluginId: "fake-delivery",
    deliveryConfig: {},
    nextRunAt: null,
  });
  const run = t.repo.systemStartRun(edition, "manual");
  if (!run) throw new Error("run lock held");
  const files = createEditionFiles(
    { dataDir: t.dataDir, repo: t.repo },
    { ownerId: ada.user.id, editionId: edition.id, runId: run.id },
  );
  await files.save("daily-2026-12-05.epub", bytes);
  t.repo.systemFinishRun(run.id, { status: "success", itemCount: 3 });
  const href = `/editions/${edition.id}/runs/${run.id}/files/daily-2026-12-05.epub`;
  return { ...t, ada, bob, edition, run, href };
}

describe("EPUB downloads", () => {
  it("serves the owner's EPUB as an attachment", async () => {
    const t = await setup();
    const res = await t.app.fetch(get(t.href, { cookie: t.ada.cookie }));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/epub+zip");
    expect(res.headers.get("content-disposition")).toBe(
      'attachment; filename="daily-2026-12-05.epub"',
    );
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes);
  });

  it("is owner-only", async () => {
    const t = await setup();
    expect((await t.app.fetch(get(t.href, { cookie: t.bob.cookie }))).status).toBe(404);
    const anon = await t.app.fetch(get(t.href));
    expect(anon.status).toBe(303);
    expect(anon.headers.get("location")).toMatch(/^\/sign-in/);
  });

  it("refuses other editions, unknown names and traversal", async () => {
    const t = await setup();
    const base = `/editions/${t.edition.id}/runs/${t.run.id}/files/`;
    for (const path of [
      `/editions/other/runs/${t.run.id}/files/daily-2026-12-05.epub`,
      `${base}missing.epub`,
      `${base}..%2F..%2Fapp.db`,
      `${base}.hidden`,
    ]) {
      const res = await t.app.fetch(get(path, { cookie: t.ada.cookie }));
      expect(res.status, path).toBe(404);
    }
  });

  it("lists stored EPUBs on the edition page", async () => {
    const t = await setup();
    const page = await (
      await t.app.fetch(get(`/editions/${t.edition.id}`, { cookie: t.ada.cookie }))
    ).text();
    expect(page).toContain("<h2>Downloads</h2>");
    expect(page).toContain(`href="${t.href}"`);
  });

  it("removes stored EPUBs when the edition is deleted", async () => {
    const t = await setup();
    const dir = join(t.dataDir, "editions", t.ada.user.id, t.edition.id);
    await access(dir);
    const res = await t.app.fetch(
      post(`/editions/${t.edition.id}/delete`, new URLSearchParams(), { cookie: t.ada.cookie }),
    );
    expect(res.status).toBe(303);
    await expect(access(dir)).rejects.toThrow();
  });
});
