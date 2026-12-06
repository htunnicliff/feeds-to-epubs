# syntax=docker/dockerfile:1
# Multi-stage build for linux/arm64 (Raspberry Pi) and amd64 (dev).
# Pinned by digest; Renovate updates the digest.
ARG NODE_IMAGE=node:26-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c

# ---- build: install with Vite+, build the web client, deploy prod deps -----
FROM ${NODE_IMAGE} AS build
WORKDIR /src
# The Vite+ CLI and pnpm exist only in this stage. Versions match the lockfile
# (vite-plus catalog entry) and package.json (packageManager).
# pnpm's own install script swaps its shim for the native binary, so it is
# the one package allowed to run scripts here.
RUN npm install --global --ignore-scripts vite-plus@1.8.0 \
 && npm install --global --allow-scripts=pnpm pnpm@12.25.1 \
 && pnpm --version
ENV CI=true
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .node-version ./
COPY packages/server/package.json packages/server/
COPY packages/web/package.json packages/web/
COPY infra/package.json infra/
# infra/ (Pulumi) is never installed into the image.
# --ignore-scripts: the root `prepare` script installs git hooks, which a build has no use for.
RUN vp install --frozen-lockfile --ignore-scripts --filter server --filter web --filter feeds-to-epubs
COPY tsconfig.base.json vite.config.ts ./
COPY packages/web packages/web
COPY packages/server packages/server
RUN vp -C packages/web build \
 && pnpm --filter server deploy --prod --legacy /out \
 && rm -rf /out/test

# ---- runtime: node + the server's production deps, nothing else ------------
FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production \
    DATA_DIR=/data \
    WEB_DIR=/app/web \
    PORT=3000 \
    HOST=0.0.0.0 \
    INSTALOADER_PYTHON=/opt/instaloader/bin/python
# ImageMagick for the "Optimize images for e-ink" transform (#44), with a
# deny-by-default policy: JPEG/PNG/GIF/WebP only, no delegates, small limits.
# Python + instaloader (hash-pinned, docker/instaloader-requirements.txt) for
# the Instagram source (#47).
COPY docker/instaloader-requirements.txt /tmp/instaloader-requirements.txt
RUN apt-get update \
 && apt-get install --yes --no-install-recommends imagemagick-6.q16 python3 python3-venv \
 && python3 -m venv /opt/instaloader \
 && /opt/instaloader/bin/pip install --no-cache-dir --require-hashes --only-binary=:all: \
      -r /tmp/instaloader-requirements.txt \
 && rm -rf /var/lib/apt/lists/* /tmp/instaloader-requirements.txt
COPY --chown=root:root --chmod=0444 docker/imagemagick-policy.xml /etc/ImageMagick-6/policy.xml
RUN groupadd --system --gid 10001 app \
 && useradd --system --uid 10001 --gid app --home-dir /nonexistent --shell /usr/sbin/nologin app \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn* /usr/local/bin/yarn /usr/local/bin/yarnpkg \
 && mkdir -p /data && chown app:app /data
WORKDIR /app
COPY --from=build --chown=root:root /out /app
COPY --from=build --chown=root:root /src/packages/web/dist /app/web
USER 10001:10001
EXPOSE 3000
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/healthz').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
COPY --chown=root:root --chmod=0555 docker/start.sh /usr/local/bin/start
# Node permission model; see docker/start.sh. IMAGE_PROCESSING=true (set in
# compose.yaml) adds --allow-child-process for ImageMagick.
CMD ["/usr/local/bin/start"]
