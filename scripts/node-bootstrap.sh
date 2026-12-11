#!/bin/sh
# Prepare a server to run Docker workloads for the panel (shared by install.sh and server onboarding).
#
#   sh node-bootstrap.sh [--socat]
#
# Installs Docker Engine + the compose plugin from Docker's official apt repo (Ubuntu / Debian) when
# missing, adds the compose plugin to an existing Docker, and with --socat installs socat (the panel
# relays the Docker and Caddy sockets through it for non-root SSH users). Idempotent. Run as root.
set -eu

WITH_SOCAT=0
[ "${1:-}" = "--socat" ] && WITH_SOCAT=1

say() { printf '==> %s\n' "$*"; }
[ "$(id -u)" -eq 0 ] || { echo "node-bootstrap.sh must run as root" >&2; exit 1; }
export DEBIAN_FRONTEND=noninteractive

# Fresh cloud images run unattended-upgrades for the first minutes after boot: wait for the dpkg lock
# instead of failing with "Could not get lock".
APT="apt-get -o DPkg::Lock::Timeout=600"
apt_ready=0
apt_update() {
  [ $apt_ready -eq 1 ] && return 0
  i=0
  until $APT update -qq; do
    i=$((i + 1))
    [ $i -ge 20 ] && { echo "apt-get update kept failing (another apt process holds the lock?)" >&2; exit 1; }
    say "apt is busy (likely automatic updates after boot); retrying in 15s"
    sleep 15
  done
  apt_ready=1
}

install_docker() {
  . /etc/os-release
  case "${ID:-}" in
    ubuntu|debian) distro="$ID" ;;
    *) echo "Unsupported OS for automatic Docker install: ${ID:-unknown}. Install Docker manually and retry." >&2; exit 1 ;;
  esac
  say "Installing Docker Engine + compose plugin (download.docker.com, $distro ${VERSION_CODENAME:-})"
  apt_update
  $APT install -y -qq ca-certificates curl >/dev/null
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL "https://download.docker.com/linux/$distro/gpg" -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  codename="${UBUNTU_CODENAME:-${VERSION_CODENAME:-}}"
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/$distro $codename stable" \
    > /etc/apt/sources.list.d/docker.list
  apt_ready=0
  apt_update
  $APT install -y -qq docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin >/dev/null
  systemctl enable --now docker >/dev/null 2>&1 || true
}

if ! command -v docker >/dev/null 2>&1; then
  install_docker
elif ! docker compose version >/dev/null 2>&1; then
  say "Installing the docker compose plugin"
  apt_update
  $APT install -y -qq docker-compose-plugin >/dev/null
else
  say "Docker is already installed"
fi

if [ $WITH_SOCAT -eq 1 ] && ! command -v socat >/dev/null 2>&1; then
  say "Installing socat"
  apt_update
  $APT install -y -qq socat >/dev/null
fi

docker info >/dev/null 2>&1 || { echo "Docker is installed but the daemon is not running" >&2; exit 1; }
say "Docker $(docker version --format '{{.Server.Version}}'), compose $(docker compose version --short)"
