import { randomUUID } from "node:crypto";
import { mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { EditionFiles } from "../plugins/types.ts";
import type { Repo } from "./repo.ts";

/**
 * Stored EPUBs live under `<dataDir>/editions/<owner>/<edition>/<run>/`.
 * A run can hold several files when an edition is split into volumes, so a
 * run's `epub_path` names its directory, relative to the data directory.
 */
export const EDITIONS_DIR = "editions";
const ID = /^[A-Za-z0-9_-]{1,100}$/;

function assertId(kind: string, id: string): void {
  if (!ID.test(id)) throw new Error(`Invalid ${kind} id for file storage`);
}

/** A plain, safe file name: no directories, no leading dots, `.epub` kept. */
export function safeFilename(name: string): string {
  const base = path.posix
    .basename(name.replaceAll("\\", "/"))
    .normalize("NFKD")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[.-]+/, "")
    .slice(0, 120);
  return base || "edition.epub";
}

export function editionDir(ownerId: string, editionId: string): string {
  assertId("owner", ownerId);
  assertId("edition", editionId);
  return path.posix.join(EDITIONS_DIR, ownerId, editionId);
}

/** Resolve a stored relative path, refusing anything outside `<dataDir>/editions/`. */
export function resolveStored(dataDir: string, relative: string): string {
  const root = path.resolve(dataDir, EDITIONS_DIR);
  const full = path.resolve(dataDir, relative);
  if (!full.startsWith(root + path.sep)) throw new Error("Path outside edition storage");
  return full;
}

export interface FilesScope {
  ownerId: string;
  editionId: string;
  runId: string;
}

/** The `ctx.files` a delivery plugin gets for one run. */
export function createEditionFiles(
  deps: { dataDir: string; repo: Repo },
  scope: FilesScope,
): EditionFiles {
  assertId("run", scope.runId);
  const runDir = path.posix.join(editionDir(scope.ownerId, scope.editionId), scope.runId);
  return {
    async save(filename, bytes) {
      const name = safeFilename(filename);
      const dir = resolveStored(deps.dataDir, runDir);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      // Write then rename, so a crash never leaves a half-written EPUB behind.
      const tmp = path.join(dir, `.${randomUUID()}.tmp`);
      await writeFile(tmp, bytes, { mode: 0o600 });
      await rename(tmp, path.join(dir, name));
      deps.repo.systemSetRunEpubPath(scope.runId, runDir);
      return path.posix.join(runDir, name);
    },
    async prune(keep) {
      const stored = deps.repo.systemStoredEpubs(scope.editionId);
      for (const old of stored.slice(Math.max(keep, 1))) {
        await rm(resolveStored(deps.dataDir, old.path), { recursive: true, force: true });
        deps.repo.systemClearEpubPath(old.runId);
      }
    },
  };
}

export interface StoredFile {
  name: string;
  size: number;
}

/** The EPUBs stored for a run, by name. Empty when none are left. */
export async function runFiles(dataDir: string, epubPath: string | null): Promise<StoredFile[]> {
  if (!epubPath) return [];
  const dir = resolveStored(dataDir, epubPath);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const files: StoredFile[] = [];
  for (const name of names.toSorted()) {
    if (name.startsWith(".") || safeFilename(name) !== name) continue;
    const s = await stat(path.join(dir, name)).catch(() => null);
    if (s?.isFile()) files.push({ name, size: s.size });
  }
  return files;
}

/** Remove everything stored for an edition (when it's deleted). */
export async function removeEditionFiles(
  dataDir: string,
  ownerId: string,
  editionId: string,
): Promise<void> {
  const dir = resolveStored(dataDir, editionDir(ownerId, editionId));
  await rm(dir, { recursive: true, force: true });
}
