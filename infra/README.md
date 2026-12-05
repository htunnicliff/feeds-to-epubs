# infra

Pulumi program (TypeScript, run directly by Node 26) that manages Cloudflare and deploys the app to a Raspberry Pi over SSH. Deploy from a machine that can reach the Pi (on the LAN or the tailnet):

```sh
vp run deploy:preview   # what would change
vp run deploy           # pulumi up --stack prod; add `-- --yes` to skip the prompt
```

Both wrap `op run --env-file=op.env -- pulumi …` in `infra/`, so they need the [1Password CLI](https://developer.1password.com/docs/cli/) (signed in) and the Pulumi CLI.

## Where configuration lives (#49)

Nothing secret is committed, and nothing secret is in stack config.

- **`Pulumi.prod.yaml` (committed):** plain settings only: `hostname`, `pi.user`, `pi.port`, `pi.lanCidr`, `pi.dedicated`, `ghcr.repo`, `ghcr.username`, `pluginKeyGeneration`, and the passphrase provider's `encryptionsalt`. `vp run check:stack-config` (also in CI) fails if a committed stack file has a `secure:` value or any of the keys below.
- **Environment variables:** every credential, plus the identifiers kept out of the public repo. The program stops with a message naming any that are missing.

  | Variable                | What                                                |
  | ----------------------- | --------------------------------------------------- |
  | `CLOUDFLARE_API_TOKEN`  | Cloudflare API token (below)                        |
  | `CLOUDFLARE_ACCOUNT_ID` | Cloudflare account id                               |
  | `CLOUDFLARE_ZONE_ID`    | Zone id of the app's hostname                       |
  | `PI_HOST`               | The Pi's address (Tailscale name or IP)             |
  | `PI_SSH_KEY`            | Private SSH key for `pi.user`                       |
  | `GHCR_PULL_TOKEN`       | GHCR token with `read:packages` (stored on the Pi)  |
  | `GHCR_PUSH_TOKEN`       | GHCR token with `write:packages` (pushes the image) |

  Pulumi itself also needs `PULUMI_BACKEND_URL`, `PULUMI_CONFIG_PASSPHRASE`, `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` (state on R2).

- **`op.env` (committed):** `op://` references for all of the above, never values. `op run` resolves them for one command and masks them in its output. Credentials are wrapped in `pulumi.secret`, so state and previews never show them.

Any other Pulumi command that reads the stack needs the same environment: run it as `op run --env-file=op.env -- pulumi …` from `infra/` (the examples below leave that prefix out).

The passphrase still matters: state on R2 encrypts the generated secrets (`secrets.ts`) and secret outputs with it.

### 1Password items

`op.env` expects a vault named `feeds-to-epubs` with one item, `Deploy`, holding these fields (CI's service account reads the same vault, see #48):

`cloudflare-api-token`, `cloudflare-account-id`, `cloudflare-zone-id`, `pi-host`, `ghcr-pull-token`, `ghcr-push-token`, `pulumi-backend-url`, `pulumi-passphrase`, `r2-access-key-id`, `r2-secret-access-key`

`PI_SSH_KEY` locally reads `op://Personal/Universal SSH Key/private key?ssh-format=openssh`. The `?ssh-format=openssh` asks 1Password for the OpenSSH encoding instead of PKCS#8; `@pulumi/command`'s SSH client reads either, and the program restores the trailing newline 1Password drops. Rename paths in `op.env` if your items differ.

## One-time setup

### 1. State backend: Cloudflare R2 (issue #2)

Create these by hand once (the backend can't create itself):

1. An R2 bucket, e.g. `feeds-to-epubs-pulumi`.
2. An R2 API token with **Object Read & Write** on that bucket only. Note its access key id and secret.

Store them in the `Deploy` item: `r2-access-key-id`, `r2-secret-access-key`, and `pulumi-backend-url` set to

```
s3://feeds-to-epubs-pulumi?endpoint=<ACCOUNT_ID>.r2.cloudflarestorage.com&region=auto&s3ForcePathStyle=true
```

Generate a long random `pulumi-passphrase` too. State is encrypted with it: without it the stack's generated secrets can't be decrypted, so keep it only in 1Password (and its backups). For a brand-new stack:

```sh
cd infra
op run --env-file=op.env -- pulumi stack init prod --secrets-provider passphrase
```

`prod` already exists, so `Pulumi.prod.yaml` and its `encryptionsalt` are in the repo.

### 2. Cloudflare API token

Create a custom token at _My Profile → API Tokens → Create Token_ with only:

| Scope                       | Permission                                                 |
| --------------------------- | ---------------------------------------------------------- |
| Account → Cloudflare Tunnel | Edit                                                       |
| Zone → DNS                  | Edit (only the app's zone)                                 |
| Zone → Zone WAF             | Edit (only the app's zone; for the rate-limit rule in #46) |

No Access permissions are needed: Cloudflare Access is not used (issue #3). Store the token as `cloudflare-api-token`, and the account and zone ids as `cloudflare-account-id` and `cloudflare-zone-id`.

### 3. Stack settings

Plain settings go in `Pulumi.prod.yaml` with `pulumi config set` (never `--secret`), then get committed:

```sh
pulumi config set hostname feeds.example.com
pulumi config set pi.user pi
pulumi config set pi.lanCidr 192.168.1.0/24
pulumi config set pi.dedicated false   # only if the Pi runs other services (see "Bootstrap")
pulumi config set ghcr.repo ghcr.io/<owner>/feeds-to-epubs
```

`vp run deploy:preview` should then run cleanly.

### Moving an existing stack off stack-config secrets (once)

Stacks set up before #49 kept credentials in a gitignored `Pulumi.prod.yaml`. The program now refuses to run while any of the old keys is set.

1. Put the values in the `Deploy` item (above). To read the old ones: `pulumi config get <key>` in `infra/` with your old environment.
2. Move the old file out of the way so `git pull` can bring in the committed one: `mv infra/Pulumi.prod.yaml ~/Pulumi.prod.yaml.bak && git pull`.
3. Check the committed file still matches your settings (`git diff` is empty if you had nothing extra), then `vp run deploy:preview`. Expect no resource changes. If the SSH key's encoding differs from the one you stored before (OpenSSH vs PKCS#8, or a trailing newline), the `remote.Command`s show an update to their connection; that re-runs the idempotent bootstrap and deploy steps once and is harmless.
4. Delete `~/Pulumi.prod.yaml.bak` once a deploy works; its encrypted values are useless without the passphrase, but there's no reason to keep them.

## Continuous deployment (#48)

The `deploy` job in `.github/workflows/ci.yml` runs `pulumi up --yes` on every push to `main` once `ci` and `image` pass. There's no approval step: deploy.ts checks `https://<hostname>/healthz` through the tunnel after the containers come up, so a broken deploy fails the job. Pushes queue behind a deploy in progress (`concurrency: deploy-prod`) instead of cancelling it.

The job runs on `ubuntu-24.04-arm`, so the arm64 image builds natively, with the same registry build cache as local deploys. It loads everything from the `feeds-to-epubs` vault with a 1Password service account, joins the tailnet as an ephemeral `tag:ci` node to reach the Pi, then runs Pulumi with those values passed only to the steps that need them.

### One-time setup

1. **Deploy key.** Make an SSH key just for CI (`ssh-keygen -t ed25519 -C feeds-to-epubs-ci`), add the public half to `~/.ssh/authorized_keys` of `pi.user` on the Pi, and save it in the vault as an SSH Key item named `Pi deploy key`. A leaked CI credential then opens only the Pi.
2. **Tailscale.** In the tailnet policy, add `tag:ci` to `tagOwners` and a grant that lets `tag:ci` reach only the Pi on port 22, for example:

   ```json
   "tagOwners": { "tag:ci": ["autogroup:admin"] },
   "grants": [{ "src": ["tag:ci"], "dst": ["<the Pi's tailnet name or tag>"], "ip": ["tcp:22"] }]
   ```

   Then create an OAuth client with the `auth_keys` write scope for `tag:ci`, and save its id and secret in the vault as an item `Tailscale CI` with fields `client-id` and `client-secret`.

3. **1Password.** Create a service account with read access to the `feeds-to-epubs` vault only.
4. **GitHub.** In _Settings → Environments → production_ (created by the first run, or create it now), add the service-account token as the environment secret `OP_SERVICE_ACCOUNT_TOKEN`, and limit deployment branches to `main`. Then turn CD on with the repository variable `CD_ENABLED` = `true` (_Settings → Secrets and variables → Actions → Variables_). Set it to anything else to pause deploys.
5. **Branch protection** on `main` (#11): a push now ships to production.

`PI_HOST` must be the Pi's tailnet address (MagicDNS name or `100.x` IP), since that's all the runner can reach.

### Deploying by hand

When CI can't (Actions down, or debugging), deploy from your machine with `vp run deploy` (see the top of this file). Both paths use the same state on R2 and the same stack lock, so they can't run over each other.

## Type checking

`vp check` type-checks `infra/` with the rest of the workspace. Keep the code to erasable TypeScript (no enums, namespaces or parameter properties), since Node strips the types at run time.

## Secrets and rotation

`secrets.ts` generates three 32-byte values with `random.RandomBytes`; they're marked secret, so state holds them encrypted and outputs never show them:

| Resource             | Used for                                                          |
| -------------------- | ----------------------------------------------------------------- |
| `tunnel-secret`      | The Cloudflare tunnel's secret                                    |
| `better-auth-secret` | `BETTER_AUTH_SECRET`: signs session cookies and tokens            |
| `plugin-master-key`  | `PLUGIN_MASTER_KEY`: encrypts stored plugin secrets (AES-256-GCM) |

To rotate the tunnel or Better Auth secret, replace the resource and redeploy:

```sh
pulumi up --replace "$(pulumi stack --show-urns | grep -o 'urn:[^ ]*RandomBytes::better-auth-secret')"
```

- **better-auth-secret:** everyone is signed out; nothing else changes.
- **tunnel-secret:** the tunnel is recreated with the new secret and the Pi gets a new token on the same deploy.

The plugin master key rotates by generation, so saved plugin secrets (API tokens) survive:

```sh
pulumi config set pluginKeyGeneration 2   # one more than the current value (default 1); commit it
vp run deploy
```

Pulumi creates a new key and deploys a keyring with the new key first and the previous generation's key after it. On boot the app re-encrypts every stored secret under the new key and logs `plugin secrets re-encrypted`. The next bump drops the oldest key. To re-run the re-encryption by hand: `docker compose exec app node src/cli.ts rotate-key`. Don't use `--replace` on a plugin key: that discards the old key, and every saved token would have to be entered again.

## Image

`image.ts` builds the repo's `Dockerfile` for `linux/arm64` with `@pulumi/docker-build` and pushes it to private GHCR, with a registry build cache (`:buildcache`). It exports the image **digest**, and the Pi deploys `ghcr.io/<owner>/<name>@sha256:...`, never a mutable tag. The build needs Docker with buildx; on an amd64 machine it also needs QEMU binfmt for arm64 (Docker Desktop includes it; on Linux, `docker run --privileged --rm tonistiigi/binfmt --install arm64`).

Two GHCR tokens (classic PATs, since fine-grained tokens can't use GHCR yet):

- `GHCR_PUSH_TOKEN` (`ghcr-push-token`): `write:packages`, used only by the machine running `pulumi up`.
- `GHCR_PULL_TOKEN` (`ghcr-pull-token`): `read:packages` only, stored on the Pi for `docker login`.

If you'd rather not use a registry, the alternative is `docker save | ssh pi docker load` through a `remote.Command` (slower deploys); not implemented.

## The Pi

### Step 0 (manual, once)

1. Flash **Raspberry Pi OS Lite (64-bit)** with Raspberry Pi Imager. In its OS customisation, set the hostname and user (e.g. `pi`), enable SSH with **public-key authentication only**, and paste the public half of a key made for this purpose (`ssh-keygen -t ed25519 -f ~/.ssh/feeds_pi`).
2. Boot it on the LAN, give it a DHCP reservation, and check `ssh -i ~/.ssh/feeds_pi pi@<ip>` works.
3. Store the address as `pi-host` and the private key in 1Password (`PI_SSH_KEY` in `op.env`), and set `pi.user` and `pi.lanCidr` in the stack config.

### Bootstrap

`host.ts` runs `scripts/bootstrap.sh` as root over SSH (one `remote.Command`, re-run only when the script's hash or `pi.lanCidr` changes). It's idempotent: running it twice changes nothing.

- Docker Engine and the compose plugin from Docker's apt repository; log rotation and `live-restore` in `daemon.json`
- `unattended-upgrades`
- ufw: deny all incoming, allow SSH from `pi.lanCidr` only (the tunnel is outbound-only)
- `/opt/feeds-to-epubs/{data,secrets}` (data owned by uid 10001, the app's user)
- Last: key-only SSH (no passwords, no root login), applied only after the deploy user's key login is proven and `sshd -t` passes

Raspberry Pi OS and Ubuntu both work: Docker's apt repository follows `/etc/os-release`, and a Docker repository you set up yourself is reused rather than added twice.

On a Pi that runs other services, set `pi.dedicated` to `false`. The bootstrap then leaves the host-wide settings alone: it doesn't turn on ufw (which would block everything but SSH), rewrite `/etc/docker/daemon.json` or restart Docker, or change SSH settings. The app needs no incoming ports either way, because the tunnel connects outward, and `compose.yaml` sets log rotation and `no-new-privileges` for its own containers.

Pulumi doesn't notice drift on the host. If you change the Pi by hand, `pulumi up --replace` the `bootstrap` resource to re-apply.

## Deploy

`deploy.ts` runs after the bootstrap, all over SSH:

1. Each app secret is written with `remote.Command` + `stdin` into `/opt/feeds-to-epubs/secrets/<name>` via `install -m 0400 -o 10001` (never on local disk or in argv).
2. The tunnel token goes into a root-only `cloudflared.env`.
3. `compose.yaml` is copied with `remote.CopyToRemote` (staged, then installed by the deploy step), and `.env` gets `IMAGE=<repo>@<digest>` and `PUBLIC_URL`.
4. `docker login ghcr.io --password-stdin` with the read-only pull token.
5. `docker compose pull && docker compose up -d --wait --remove-orphans`, triggered only by the image digest, the compose file's hash or a secret change. `--wait` fails if a container isn't healthy, which fails `pulumi up`.
6. From the machine running Pulumi, `https://<hostname>/healthz` must return 200 through the tunnel.

A second `pulumi up` with nothing changed is a no-op: every step is keyed on its inputs.

```sh
vp run deploy
```

The first deploy logs a one-time admin invite URL. Read it with `ssh <pi> 'cd /opt/feeds-to-epubs && docker compose logs app | grep "first-boot admin invite"'`, or create a fresh one; see "Accounts and the operator CLI" in the root README.
