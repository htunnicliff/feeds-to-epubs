import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { createEditionFiles } from "../../src/core/files.ts";
import { MANUAL_TRIGGER } from "../../src/core/trigger.ts";
import { DownloadConfig, downloadDelivery } from "../../src/plugins/delivery/download.ts";
import { PermanentError } from "../../src/plugins/types.ts";
import { makeTestApp, signInAs } from "../helpers.ts";
import { describeDeliveryContract, fakeCtx, sampleEpub } from "../kit/plugin-kit.ts";

describeDeliveryContract(downloadDelivery, { config: {}, epub: sampleEpub });

async function setup() {
  const t = await makeTestApp();
  const owner = (await signInAs(t.auth, { email: "ada@example.com" })).user.id;
  const edition = t.repo.createEdition(owner, {
    name: "Daily",
    trigger: MANUAL_TRIGGER,
    transforms: [],
    deliveryPluginId: "download",
    deliveryConfig: {},
    nextRunAt: null,
  });
  const send = async (filename: string, keep = 2) => {
    const run = t.repo.systemStartRun(edition, "manual");
    if (!run) throw new Error("run lock held");
    const files = createEditionFiles(
      { dataDir: t.dataDir, repo: t.repo },
      {
        ownerId: owner,
        editionId: edition.id,
        runId: run.id,
      },
    );
    const { ctx } = fakeCtx({ hosts: [], files });
    const result = await downloadDelivery.send(ctx, DownloadConfig.parse({ keep }), {
      ...sampleEpub,
      filename,
    });
    t.repo.systemFinishRun(run.id, { status: "success" });
    return { run, result };
  };
  return { ...t, owner, edition, send };
}

describe("download delivery", () => {
  it("stores the EPUB under editions/<owner>/<edition>/<run>/", async () => {
    const t = await setup();
    const { run, result } = await t.send("daily-2026-12-05.epub");
    expect(result?.storedPath).toBe(
      `editions/${t.owner}/${t.edition.id}/${run.id}/daily-2026-12-05.epub`,
    );
    expect(t.repo.getRun(t.owner, run.id)?.epubPath).toBe(
      `editions/${t.owner}/${t.edition.id}/${run.id}`,
    );
    const dir = join(t.dataDir, "editions", t.owner, t.edition.id, run.id);
    expect(await readdir(dir)).toEqual(["daily-2026-12-05.epub"]);
  });

  it("keeps only the newest N runs", async () => {
    const t = await setup();
    const a = await t.send("a.epub");
    await new Promise((r) => setTimeout(r, 2));
    const b = await t.send("b.epub");
    await new Promise((r) => setTimeout(r, 2));
    const c = await t.send("c.epub");
    expect(await readdir(join(t.dataDir, "editions", t.owner, t.edition.id))).toEqual(
      [b.run.id, c.run.id].toSorted(),
    );
    expect(t.repo.getRun(t.owner, a.run.id)?.epubPath).toBeNull();
    expect(t.repo.getRun(t.owner, c.run.id)?.epubPath).not.toBeNull();
  });

  it("keeps every volume of one run together", async () => {
    const t = await setup();
    const run = t.repo.systemStartRun(t.edition, "manual");
    if (!run) throw new Error("run lock held");
    const files = createEditionFiles(
      { dataDir: t.dataDir, repo: t.repo },
      { ownerId: t.owner, editionId: t.edition.id, runId: run.id },
    );
    const { ctx } = fakeCtx({ hosts: [], files });
    const cfg = DownloadConfig.parse({ keep: 1 });
    await downloadDelivery.send(ctx, cfg, { ...sampleEpub, filename: "x-1of2.epub" });
    await downloadDelivery.send(ctx, cfg, { ...sampleEpub, filename: "x-2of2.epub" });
    const dir = join(t.dataDir, "editions", t.owner, t.edition.id, run.id);
    expect(await readdir(dir)).toEqual(["x-1of2.epub", "x-2of2.epub"]);
  });

  it("flattens unsafe file names", async () => {
    const t = await setup();
    const { result } = await t.send("../../etc/.passwd");
    expect(result?.storedPath).toMatch(/\/passwd$/);
  });

  it("fails permanently without file storage", async () => {
    const ctx = { ...fakeCtx({ hosts: [] }).ctx, files: undefined };
    await expect(downloadDelivery.send(ctx, DownloadConfig.parse({}), sampleEpub)).rejects.toThrow(
      PermanentError,
    );
  });

  it("validates retention", () => {
    expect(DownloadConfig.parse({}).keep).toBe(10);
    expect(() => DownloadConfig.parse({ keep: 0 })).toThrow();
  });
});

describe("edition file ids", () => {
  it("refuse ids that could escape the storage directory", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "f2e-ids-"));
    const t = await makeTestApp();
    expect(() =>
      createEditionFiles({ dataDir, repo: t.repo }, { ownerId: "..", editionId: "e", runId: "r" }),
    ).toThrow(/Invalid owner id/);
  });
});
