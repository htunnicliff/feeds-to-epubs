# feeds-to-epubs

A self-hosted service that pulls content from pluggable sources (starting with an email mailbox over JMAP), builds an EPUB, and delivers it to a Kindle or keeps it for download. It runs in Docker on a Raspberry Pi behind a Cloudflare Tunnel, with passkey-only, invite-only sign-in.

The plan and roadmap live in [issue #1](https://github.com/htunnicliff/feeds-to-epubs/issues/1).

## Layout

| Path              | What it is                                                                                                   |
| ----------------- | ------------------------------------------------------------------------------------------------------------ |
| `packages/server` | The Node HTTP app. Runs its `.ts` sources directly on Node 26 (type stripping), with no build step.          |
| `packages/web`    | The small browser client (passkey flows), built with `vp build` into hashed static assets the server serves. |
| `infra/`          | The Pulumi program for Cloudflare and the Pi. Never shipped in the image.                                    |

## Toolchain

Everything goes through [Vite+](https://viteplus.dev) (`vp`), a dev-only dependency. Node is pinned in `.node-version` and pnpm in `package.json` (`packageManager`).

```sh
vp install            # install dependencies (pnpm, frozen lockfile in CI)
vp check              # format (Oxfmt), lint (Oxlint) and type-check every package
vp test               # run the tests (Vitest, imported from vite-plus/test)
vp run build          # build the web client (runs each package's build script)
vp dev                # from packages/web: serve the client against a local server on :3000
vp run <task>         # run a cached task from vite.config.ts, e.g. typecheck:infra
node packages/server/src/main.ts   # run the server, no loader or flags needed
```

`vp build` builds a single package, so at the workspace root use `vp run build` (or `vp -C packages/web build`).

Git hooks are installed by `vp config` (run automatically after `vp install`); the pre-commit hook runs `vp staged`, which formats and lints staged files.

### Supply-chain settings

`pnpm-workspace.yaml` sets `minimumReleaseAge` (3 days) so freshly published versions aren't installed, and `strictDepBuilds` with an empty `allowBuilds` list so no dependency lifecycle scripts run. To allow one, add it to `allowBuilds` deliberately.

## CI

`.github/workflows/ci.yml` runs on pull requests and pushes to `main`: `vp check`, `vp test`, `vp run build` and `vp pm audit --level high`, with the frozen lockfile and the Vite Task cache restored between runs. Third-party actions are pinned by commit SHA and the workflow token is read-only.

Renovate (`renovate.json`) waits 3 days after a release, groups minor and patch updates, and updates Vite+ in its own PR.
