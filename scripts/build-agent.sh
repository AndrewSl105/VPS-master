#!/bin/sh
# Build the panel-agent binaries the panel serves to nodes (same as the Dockerfile's agent stage):
#   agent/dist/<version>/linux-amd64, linux-arm64, SHA256SUMS
# Usage: pnpm agent:build [version]   (default: the VERSION file)
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
version=${1:-$(tr -d '[:space:]' < "$root/VERSION")}
out="$root/agent/dist/$version"
mkdir -p "$out"
cd "$root/agent"
for arch in amd64 arm64; do
  CGO_ENABLED=0 GOOS=linux GOARCH=$arch go build -trimpath \
    -ldflags "-s -w -X panel/agent/internal/version.Version=$version" -o "$out/linux-$arch" ./cmd/panel-agent
done
cd "$out"
if command -v sha256sum >/dev/null 2>&1; then sha256sum linux-amd64 linux-arm64 > SHA256SUMS; else shasum -a 256 linux-amd64 linux-arm64 > SHA256SUMS; fi
echo "built $out"
