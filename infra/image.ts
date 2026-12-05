import * as dockerBuild from "@pulumi/docker-build";
import * as pulumi from "@pulumi/pulumi";
import path from "node:path";
import type { StackConfig } from "./config.ts";

export interface AppImage {
  /** sha256:... */
  digest: pulumi.Output<string>;
  /** ghcr.io/<owner>/<name>@sha256:... (deploys use this, never a tag) */
  ref: pulumi.Output<string>;
}

const repoRoot = path.resolve(import.meta.dirname, "..");

/**
 * Build the app image for linux/arm64 from the repo root (it's a pnpm
 * workspace) and push it to private GHCR. Needs Docker with buildx and, on
 * an amd64 machine, QEMU binfmt for arm64 (Docker Desktop has it).
 */
export function buildImage(config: StackConfig): AppImage {
  const repo = config.ghcr.repo;
  const image = new dockerBuild.Image("app-image", {
    context: { location: repoRoot },
    dockerfile: { location: path.join(repoRoot, "Dockerfile") },
    platforms: ["linux/arm64"],
    push: true,
    buildOnPreview: false,
    tags: [pulumi.interpolate`${repo}:${pulumi.getStack()}`],
    registries: [
      { address: "ghcr.io", username: config.ghcr.username, password: config.ghcr.pushToken },
    ],
    cacheFrom: [{ registry: { ref: `${repo}:buildcache` } }],
    cacheTo: [
      {
        registry: {
          ref: `${repo}:buildcache`,
          mode: "max",
          imageManifest: true,
          ociMediaTypes: true,
        },
      },
    ],
    labels: { "org.opencontainers.image.source": "https://github.com/htunnicliff/feeds-to-epubs" },
  });
  return { digest: image.digest, ref: pulumi.interpolate`${repo}@${image.digest}` };
}
