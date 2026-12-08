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

### Python

The Instagram source runs a small Python script (`packages/server/src/plugins/sources/instagram/fetch.py`) with [instaloader](https://instaloader.github.io/). Its tooling is from [Astral](https://astral.sh): [uv](https://docs.astral.sh/uv/) manages the dependencies (`pyproject.toml`, `uv.lock` with hashes for every file, wheels only, 3-day `exclude-newer`), [ruff](https://docs.astral.sh/ruff/) lints and formats, and [ty](https://docs.astral.sh/ty/) type checks.

```sh
uv sync               # create .venv from uv.lock (instaloader + ruff + ty)
vp run check:python   # ruff format --check, ruff check, ty check
uv run ruff format    # format the Python
uv lock --upgrade-package instaloader   # bump instaloader when Instagram breaks it
```

`vp build` builds a single package, so at the workspace root use `vp run build` (or `vp -C packages/web build`).

Git hooks are installed by `vp config` (run automatically after `vp install`); the pre-commit hook runs `vp staged`, which formats and lints staged files.

### Supply-chain settings

`pnpm-workspace.yaml` sets `minimumReleaseAge` (3 days) so freshly published versions aren't installed, and `strictDepBuilds` with an empty `allowBuilds` list so no dependency lifecycle scripts run. To allow one, add it to `allowBuilds` deliberately.

## CI

`.github/workflows/ci.yml` runs on pull requests and pushes to `main`: `vp check`, `vp run check:python` (ruff and ty), `vp test`, `vp run build` and `vp pm audit --level high`, with the frozen lockfile and the Vite Task cache restored between runs. Third-party actions are pinned by commit SHA and the workflow token is read-only.

Renovate (`renovate.json`) waits 3 days after a release, groups minor and patch updates, and updates Vite+ in its own PR.

## Docker

The `Dockerfile` is multi-stage on `node:26-bookworm-slim` (pinned by digest):

- **build:** installs with Vite+ (`vp install --frozen-lockfile`), builds `packages/web`, then `pnpm deploy --prod` copies the server with production dependencies only.
- **runtime:** the server sources, its production `node_modules`, the built web assets, and instaloader in `/opt/instaloader` (installed by `uv sync --locked --no-dev` from `uv.lock` with Debian's `python3`; uv is mounted for that step only). No Vite+, pnpm, npm, uv, pip or dev dependencies. Runs as uid 10001 under the Node permission model: it may read `/app`, `/data` and `/run/secrets`, write only `/data`, and use the network (`--allow-net`, which Node 26 requires for listening and outbound fetches). `docker/start.sh` sets these flags. With `IMAGE_PROCESSING=true` (on in `compose.yaml`) it also adds `--allow-child-process`, so the "Optimize images for e-ink" transform can run ImageMagick, which is installed with a deny-by-default policy (`docker/imagemagick-policy.xml`: JPEG, PNG, GIF and WebP only, no delegates, small memory and size limits).

`compose.yaml` runs the app and `cloudflared` with no published ports, a read-only root filesystem, `cap_drop: [ALL]`, `no-new-privileges`, a tmpfs `/tmp`, a `./data` volume and file-based secrets. `IMAGE` and `PUBLIC_URL` come from `.env`; the tunnel token comes from a root-only `cloudflared.env`. Pulumi writes all of these on the Pi (see `infra/`).

For local development, `compose.dev.yaml` builds the image, publishes `127.0.0.1:3000` and skips `cloudflared`:

```sh
mkdir -p secrets/dev
openssl rand -base64 32 > secrets/dev/better_auth_secret
openssl rand -hex 32 > secrets/dev/plugin_master_key
IMAGE=feeds-to-epubs:dev PUBLIC_URL=http://localhost:3000 \
  docker compose -f compose.yaml -f compose.dev.yaml up --build
```

CI builds the image natively on an arm64 runner and checks that it runs read-only and becomes healthy.

## Web client

Pages are rendered on the server with a tagged-template helper (`packages/server/src/web/html.ts`) that escapes every interpolation unless it is itself `html`. The CSP is strict: `script-src 'self'` and `style-src 'self'`, no inline scripts or handlers.

`packages/web` bundles the Better Auth client and its passkey plugin with `vp build` into hashed files in `dist/assets`. The server reads `dist/.vite/manifest.json` to link them and serves `/assets/*` with `cache-control: immutable`.

To work on the client with hot reload, run the server against the Vite dev server, then open http://localhost:5173 (not :3000, because passkeys are bound to the public origin):

```sh
# terminal 1: the server, loading the client from vp dev
cd packages/server
export BETTER_AUTH_SECRET=$(openssl rand -base64 32) PLUGIN_MASTER_KEY=$(openssl rand -hex 32)
DATA_DIR=../../data PUBLIC_URL=http://localhost:5173 \
  TRUST_CF_CONNECTING_IP=false WEB_DEV=true node src/main.ts

# terminal 2: vp dev proxies pages and /api to the server
vp run dev
```

The first boot logs an admin invite URL. `WEB_DEV=true` loosens `style-src` for Vite's injected styles; never set it in production.

## Accounts and the operator CLI

There is no open sign-up. Every account starts from a one-time invite link (valid 48 hours) and registers a passkey; there are no passwords.

On first boot, with no users and no live admin invite, the server creates an admin invite and logs its URL once (`"msg":"first-boot admin invite created…"`). Open it to register the first admin. If you miss it or it expires, make another with the CLI.

The CLI works on the same database as the running server. On the Pi, run it inside the app container from `/opt/feeds-to-epubs`:

```sh
docker compose exec app node src/cli.ts invite                         # signup invite for anyone
docker compose exec app node src/cli.ts invite --email ada@example.com # email fixed by the invite
docker compose exec app node src/cli.ts invite --admin                 # admin invite
docker compose exec app node src/cli.ts recover ada@example.com        # lost passkeys: add a new one
docker compose exec app node src/cli.ts revoke-sessions ada@example.com
```

Each invite command prints the URL to send. A recovery invite adds a passkey to the existing account; it does not create a new one. With `compose.dev.yaml`, add `-f compose.yaml -f compose.dev.yaml` after `docker compose`.

## Instagram

The `instagram` source reads the accounts you list as you, with your browser's Instagram session ([instaloader](https://instaloader.github.io/) runs in the container). Instagram has no API for this, so it is against Instagram's terms: Instagram may sign the session out, ask "was this you?", or in rare cases restrict the account for a while. To keep that unlikely, the source reads Instagram at most every 3 hours (plus up to an hour of random delay), takes only new posts, and pauses for 24 hours at the first rate limit or challenge.

Setup: sign in on instagram.com in your browser, open the developer tools, and copy the value of the `sessionid` cookie (Application/Storage → Cookies → instagram.com). Create an "Instagram accounts" source, list usernames one per line, and paste the cookie into the sessionid field; it is stored encrypted. Keep "Embed images" on for editions that use it. If a run says "Instagram session expired", sign in again in the browser and paste the new cookie. Signing out of Instagram in that browser ends the session too, so use a browser profile you leave signed in.

## Using it from Claude

The app is an MCP server, so Claude can list your editions, build and send one (to your Kindle, say) and check how the run went. To connect it, in Claude open **Settings → Connectors → Add custom connector** and enter `https://<your hostname>/mcp`. Claude opens a sign-in page: sign in with your passkey, then approve the connection. After that you can ask Claude things like "send my morning reading to my Kindle now".

Tools: `list_editions`, `build_edition`, `get_run` and `list_runs`, each limited to the signed-in account. Runs started this way show the trigger `claude`.

How it works: Better Auth's `mcp()` plugin makes the app an OAuth 2.1 authorization server. Claude identifies itself with a Client ID Metadata Document or registers itself dynamically; neither grants anything until you approve it on the consent page. Access tokens are short-lived JWTs bound to `/mcp`. **Account → Connected apps** lists approved apps; **Disconnect** removes the approval and its tokens, and Claude loses access at once.

## Next-edition links

Instead of (or as well as) a schedule, an edition can be paced by your reading. Tick **End each book with a link that sends the next edition** on the edition's page. Every book then ends with a "Send me the next edition" page (on the last volume, if the book is split). Open that link in the Kindle's web browser when you finish and the next book is built and sent; if you leave a few days between books, no intermediate ones pile up. Set the schedule to "Only when I ask" to make the link the only trigger, and send the first book with **Build now**.

- If nothing new has arrived when you open the link, it is remembered, and the next book is sent as soon as something does.
- The link needs no sign-in. Its token is signed with the server's `BETTER_AUTH_SECRET` rather than stored, so treat the link like a password: anyone who has it can make that edition send. **Next-edition link → Replace link** on the edition page issues a new one and kills the old links in books already sent (rotating `BETTER_AUTH_SECRET` kills them all). Opening it is rate limited, and a `HEAD` request (link checkers) does nothing.
- The link uses `PUBLIC_URL`, so that address must be reachable from the Kindle's browser.
- Runs it starts show the trigger `link`.

## Backups and restore

The server backs up its database once a day, shortly after 09:00 UTC (or at the first chance after a restart, if that slot was missed). Backups are consistent online copies made with SQLite's backup API, written to `data/backups/app-<UTC time>.db` (on the Pi, `/opt/feeds-to-epubs/data/backups/`). The newest 14 are kept; set `BACKUP_KEEP` to change that. A failed backup is logged as `"database backup failed"` and retried on the next scheduler tick.

Items keep their full content (HTML and embedded images) for 30 days after they were fetched. After that, a daily pass cuts each one down to its title and link: the row stays so the source never re-adds it, but a compacted item is no longer sent, even by an edition that hasn't delivered it yet. This keeps the database, and each of its backups, from growing with every newsletter ever received.

The database holds accounts, passkeys, editions, sources, run history and plugin secrets. Built EPUBs live in `data/editions/` and are not part of the backup; they can be rebuilt or are already delivered.

Backups sit on the same disk as the database, so they protect against bad data, not a dead SD card. To keep a copy elsewhere, pull the newest one over Tailscale now and then:

```sh
ssh admin@<pi> 'sudo sh -c "cat \$(ls -1 /opt/feeds-to-epubs/data/backups/app-*.db | tail -n 1)"' > feeds-to-epubs-backup.db
```

To restore, on the Pi:

```sh
cd /opt/feeds-to-epubs
sudo ls data/backups/                                   # pick a backup
sudo docker compose stop app                            # closing the database folds the WAL back in
sudo mkdir -p data/before-restore
sudo mv data/app.db* data/before-restore/               # keep the current state, just in case
sudo install -o 10001 -g 10001 -m 0600 data/backups/app-20261206T090000Z.db data/app.db
sudo docker compose start app
```

Check `sudo docker compose logs app` for `"listening"`, then sign in. Once you're happy, `sudo rm -r data/before-restore`. A backup from an older app version is migrated forward on start.

Plugin secrets (mail tokens and the like) are encrypted with `PLUGIN_MASTER_KEY`, and sessions are signed with `BETTER_AUTH_SECRET`. Both live in Pulumi state, not the backup, so a backup restored on a new host only works when that host is deployed from the same Pulumi stack. Without the key, the app still starts but each edition's secrets must be entered again.

## Sending to a Kindle

The `kindle-jmap` delivery emails each EPUB from your own mail account (Fastmail, or any JMAP server). Amazon drops mail from senders it doesn't know, so set it up once:

1. Find your Kindle's address: on Amazon, open **Manage Your Content and Devices → Preferences → Personal Document Settings**. Each device lists a `…@kindle.com` address.
2. In the same section, under **Approved Personal Document E-mail List**, add the address you'll send from. It must match one of your mail account's sending identities.
3. On Fastmail, create an API token under **Settings → Privacy & Security → API tokens** (see [Fastmail's help page](https://www.fastmail.help/hc/en-us/articles/5254602856719)) with access to email and to sending email. Paste it into the edition's form; it's stored encrypted and never shown again.
4. Create an edition with the "Send to Kindle" delivery, your Kindle address and the approved sending address, then use **Build now** to check it arrives.

Amazon accepts attachments up to 50 MB per email. Editions larger than that are split into numbered volumes, each sent as its own email.

Every book gets a generated cover: the edition's name, the date, its issue number and the first few headlines, in black and white for e-ink. Each edition keeps one of three designs, picked from its name. Every book is also marked as the next issue of a series named after its edition (EPUB 3 `belongs-to-collection` and calibre's `calibre:series`). calibre, KOReader, Apple Books and Kobo group books by that; Kindle's "Group series in library" has so far only grouped books bought from Amazon, so on a Kindle the titles, which all start with the edition's name, are what keep an edition together.
