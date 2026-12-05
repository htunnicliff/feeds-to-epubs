#!/usr/bin/env bash
# Idempotent host bootstrap for the Raspberry Pi (Raspberry Pi OS or Ubuntu,
# 64-bit). Run as root by Pulumi over SSH (`sudo bash -s` with this file on
# stdin). Every step checks before it changes anything, so a second run is a
# no-op.
#
# Required env: LAN_CIDR (who may SSH in), APP_DIR (default /opt/feeds-to-epubs)
# DEDICATED=1 (default) also manages host-wide settings: the ufw firewall,
# /etc/docker/daemon.json and key-only SSH. Set DEDICATED=0 on a Pi that runs
# other services, so the script leaves those alone.
set -euo pipefail

LAN_CIDR="${LAN_CIDR:?LAN_CIDR is required}"
APP_DIR="${APP_DIR:-/opt/feeds-to-epubs}"
APP_UID=10001
DEDICATED="${DEDICATED:-1}"
export DEBIAN_FRONTEND=noninteractive

log() { printf '[bootstrap] %s\n' "$*"; }
need_pkg() { ! dpkg-query -W -f='${Status}' "$1" 2>/dev/null | grep -q "install ok installed"; }

# ---- base packages and unattended upgrades -----------------------------------
missing=()
for p in ca-certificates curl gnupg ufw unattended-upgrades apt-listchanges; do
  need_pkg "$p" && missing+=("$p")
done
if ((${#missing[@]})); then
  log "installing ${missing[*]}"
  apt-get update -q
  apt-get install -y -q "${missing[@]}"
fi

AUTO=/etc/apt/apt.conf.d/20auto-upgrades
WANT_AUTO=$'APT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "1";\n'
if [[ "$(cat "$AUTO" 2>/dev/null)"$'\n' != "$WANT_AUTO" ]]; then
  log "enabling unattended-upgrades"
  printf '%s' "$WANT_AUTO" > "$AUTO"
fi

# ---- Docker Engine + compose plugin from Docker's apt repo -------------------
. /etc/os-release
# Docker publishes separate repos per distro; Raspberry Pi OS uses Debian's.
case "${ID}" in
  ubuntu | debian) DISTRO="${ID}" ;;
  raspbian) DISTRO=debian ;;
  *) DISTRO=debian ;;
esac
KEYRING=/etc/apt/keyrings/docker.asc
SOURCES=/etc/apt/sources.list.d/docker.sources
WANT_SOURCES="Types: deb
URIs: https://download.docker.com/linux/${DISTRO}
Suites: ${VERSION_CODENAME}
Components: stable
Architectures: $(dpkg --print-architecture)
Signed-By: ${KEYRING}"
# A Docker repo set up by hand (another file) wins: a second entry for the
# same repo with a different key makes apt refuse to update.
OTHER_DOCKER_REPO="$(grep -lsF download.docker.com /etc/apt/sources.list /etc/apt/sources.list.d/* | grep -vxF "$SOURCES" || true)"
if [[ -n "$OTHER_DOCKER_REPO" ]]; then
  if [[ -e "$SOURCES" ]]; then
    log "Docker's repo is already configured in ${OTHER_DOCKER_REPO//$'\n'/, }; removing ours"
    rm -f "$SOURCES"
  fi
else
  if [[ ! -s "$KEYRING" ]]; then
    log "adding Docker's apt key"
    install -m 0755 -d /etc/apt/keyrings
    curl -fsSL "https://download.docker.com/linux/${DISTRO}/gpg" -o "$KEYRING"
    chmod a+r "$KEYRING"
  fi
  if [[ "$(cat "$SOURCES" 2>/dev/null)" != "$WANT_SOURCES" ]]; then
    log "adding Docker's apt repository"
    printf '%s\n' "$WANT_SOURCES" > "$SOURCES"
    apt-get update -q
  fi
fi
missing=()
for p in docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin; do
  need_pkg "$p" && missing+=("$p")
done
if ((${#missing[@]})); then
  log "installing ${missing[*]}"
  apt-get install -y -q "${missing[@]}"
fi

# ---- Docker log rotation ---------------------------------------------------
DAEMON=/etc/docker/daemon.json
WANT_DAEMON='{
  "log-driver": "json-file",
  "log-opts": { "max-size": "10m", "max-file": "3" },
  "live-restore": true,
  "no-new-privileges": true
}'
install -d -m 0755 /etc/docker
if [[ "$DEDICATED" != 1 ]]; then
  # Shared host: don't rewrite Docker's settings or restart it under other
  # containers. compose.yaml sets log rotation and no-new-privileges per service.
  log "shared host: leaving $DAEMON alone"
elif [[ "$(cat "$DAEMON" 2>/dev/null)" != "$WANT_DAEMON" ]]; then
  log "configuring Docker logging"
  printf '%s\n' "$WANT_DAEMON" > "$DAEMON"
  systemctl restart docker
fi
systemctl is-enabled --quiet docker || systemctl enable --now docker

# ---- firewall: deny incoming; SSH from the LAN only ----------------------------
# The tunnel is outbound-only, so nothing else needs to come in.
if [[ "$DEDICATED" != 1 ]]; then
  log "shared host: leaving the firewall alone"
elif ! ufw status | grep -q "^Status: active"; then
  log "enabling ufw"
  ufw default deny incoming
  ufw default allow outgoing
  ufw allow from "$LAN_CIDR" to any port 22 proto tcp comment "ssh from LAN"
  ufw --force enable
else
  # Prints "Skipping adding existing rule" when it is already there.
  ufw allow from "$LAN_CIDR" to any port 22 proto tcp comment "ssh from LAN" >/dev/null
fi
# Remove SSH rules for any other source (e.g. an old LAN_CIDR or "Anywhere").
if [[ "$DEDICATED" == 1 ]]; then
  ufw status numbered | grep -E "\] 22/tcp( \(v6\))? +ALLOW IN" | grep -vF "$LAN_CIDR" | sed -E 's/^\[ *([0-9]+)\].*/\1/' | sort -rn | while read -r n; do
    log "removing stale ufw rule $n"
    ufw --force delete "$n"
  done
fi

# ---- app directories ---------------------------------------------------------
install -d -m 0755 -o root -g root "$APP_DIR"
install -d -m 0750 -o "$APP_UID" -g "$APP_UID" "$APP_DIR/data"
install -d -m 0750 -o root -g "$APP_UID" "$APP_DIR/secrets"
# Files Pulumi copies over SFTP as the deploy user land here first.
if [[ -n "${SUDO_USER:-}" ]]; then install -d -m 0755 -o "$SUDO_USER" -g "$SUDO_USER" "$APP_DIR/stage"; fi

# ---- SSH: key-only. Last, and only once key login is proven ------------------
# Pulumi reached this host with an SSH key, which proves key login works for
# the deploy user; also require that user to have an authorized key on disk.
DEPLOY_USER="${SUDO_USER:-}"
if [[ "$DEDICATED" != 1 ]]; then
  log "shared host: leaving SSH settings alone"
elif [[ -n "$DEPLOY_USER" ]] && [[ -s "$(getent passwd "$DEPLOY_USER" | cut -d: -f6)/.ssh/authorized_keys" ]]; then
  SSHD_DROPIN=/etc/ssh/sshd_config.d/10-feeds-to-epubs.conf
  WANT_SSHD='PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
PubkeyAuthentication yes
AuthenticationMethods publickey'
  if [[ "$(cat "$SSHD_DROPIN" 2>/dev/null)" != "$WANT_SSHD" ]]; then
    log "restricting SSH to keys only"
    printf '%s\n' "$WANT_SSHD" > "$SSHD_DROPIN"
    sshd -t
    systemctl reload ssh
  fi
else
  log "WARNING: no authorized_keys for '${DEPLOY_USER:-?}'; leaving SSH password settings unchanged"
fi

log "done"
