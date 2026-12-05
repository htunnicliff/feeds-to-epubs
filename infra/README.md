# infra

Pulumi program (TypeScript, run directly by Node 26) that manages Cloudflare and deploys the app to a Raspberry Pi over SSH. Run `pulumi up` from a machine on the home LAN: it connects to the Pi by SSH.

## One-time setup

### 1. State backend: Cloudflare R2 (issue #2)

Create these by hand once (the backend can't create itself):

1. An R2 bucket, e.g. `feeds-to-epubs-pulumi`.
2. An R2 API token with **Object Read & Write** on that bucket only. Note its access key id and secret.

Then, in your shell (or a local, untracked env file):

```sh
export AWS_ACCESS_KEY_ID=<r2 access key id>
export AWS_SECRET_ACCESS_KEY=<r2 secret access key>
export PULUMI_BACKEND_URL="s3://feeds-to-epubs-pulumi?endpoint=<ACCOUNT_ID>.r2.cloudflarestorage.com&region=auto&s3ForcePathStyle=true"
export PULUMI_CONFIG_PASSPHRASE_FILE=~/.config/feeds-to-epubs/pulumi-passphrase
pulumi login
```

Secrets in the stack are encrypted with the passphrase provider. **Back up the passphrase** (e.g. in your password manager): without it the stack's secrets can't be decrypted.

```sh
cd infra
pulumi stack init prod --secrets-provider passphrase
```

### 2. Cloudflare API token

Create a custom token at _My Profile → API Tokens → Create Token_ with only:

| Scope                       | Permission                                                 |
| --------------------------- | ---------------------------------------------------------- |
| Account → Cloudflare Tunnel | Edit                                                       |
| Zone → DNS                  | Edit (only the app's zone)                                 |
| Zone → Zone WAF             | Edit (only the app's zone; for the rate-limit rule in #46) |

No Access permissions are needed: Cloudflare Access is not used (issue #3).

### 3. Stack configuration

```sh
pulumi config set --secret cloudflare:apiToken        # the token above
pulumi config set accountId <cloudflare account id>
pulumi config set zoneId <zone id>
pulumi config set hostname feeds.example.com
pulumi config set pi.host 192.168.1.50
pulumi config set pi.user pi
pulumi config set --secret pi.sshKey < ~/.ssh/feeds_pi   # private key (see step 0 in #18)
pulumi config set pi.lanCidr 192.168.1.0/24
pulumi config set pi.dedicated false   # only if the Pi runs other services (see "Bootstrap")
pulumi config set ghcr.repo ghcr.io/<owner>/feeds-to-epubs
pulumi config set --secret ghcr.pushToken   # classic PAT with write:packages (this machine only)
pulumi config set --secret ghcr.pullToken   # classic PAT with read:packages (stored on the Pi)
```

`pulumi preview` should then run cleanly against the empty stack.

## Type checking

`vp check` type-checks `infra/` with the rest of the workspace. Keep the code to erasable TypeScript (no enums, namespaces or parameter properties), since Node strips the types at run time.

`infra/Pulumi.prod.yaml` (your stack config) is gitignored because it holds account ids and encrypted secrets. Back it up alongside the passphrase.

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
pulumi config set pluginKeyGeneration 2   # one more than the current value (default 1)
pulumi up
```

Pulumi creates a new key and deploys a keyring with the new key first and the previous generation's key after it. On boot the app re-encrypts every stored secret under the new key and logs `plugin secrets re-encrypted`. The next bump drops the oldest key. To re-run the re-encryption by hand: `docker compose exec app node src/cli.ts rotate-key`. Don't use `--replace` on a plugin key: that discards the old key, and every saved token would have to be entered again.

## Image

`image.ts` builds the repo's `Dockerfile` for `linux/arm64` with `@pulumi/docker-build` and pushes it to private GHCR, with a registry build cache (`:buildcache`). It exports the image **digest**, and the Pi deploys `ghcr.io/<owner>/<name>@sha256:...`, never a mutable tag. The build needs Docker with buildx; on an amd64 machine it also needs QEMU binfmt for arm64 (Docker Desktop includes it; on Linux, `docker run --privileged --rm tonistiigi/binfmt --install arm64`).

Two GHCR tokens (classic PATs, since fine-grained tokens can't use GHCR yet):

- `ghcr.pushToken`: `write:packages`, used only on the machine running `pulumi up`.
- `ghcr.pullToken`: `read:packages` only, stored on the Pi for `docker login`.

If you'd rather not use a registry, the alternative is `docker save | ssh pi docker load` through a `remote.Command` (slower deploys); not implemented.

## The Pi

### Step 0 (manual, once)

1. Flash **Raspberry Pi OS Lite (64-bit)** with Raspberry Pi Imager. In its OS customisation, set the hostname and user (e.g. `pi`), enable SSH with **public-key authentication only**, and paste the public half of a key made for this purpose (`ssh-keygen -t ed25519 -f ~/.ssh/feeds_pi`).
2. Boot it on the LAN, give it a DHCP reservation, and check `ssh -i ~/.ssh/feeds_pi pi@<ip>` works.
3. Set `pi.host`, `pi.user`, `pi.sshKey` (the private key) and `pi.lanCidr` in the stack config.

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
cd infra
pulumi up
```

The first deploy logs a one-time admin invite URL. Read it with `ssh <pi> 'cd /opt/feeds-to-epubs && docker compose logs app | grep "first-boot admin invite"'`, or create a fresh one; see "Accounts and the operator CLI" in the root README.
