#!/usr/bin/env bash
# Builds the downloads for all platforms into release/ (needs web/dist, see `go generate`).
set -euo pipefail
cd "$(dirname "$0")/.."
rm -rf release && mkdir release
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

build() { # name GOOS GOARCH
  local dir="$tmp/$1" bin=easy-ente
  [ "$2" = windows ] && bin=easy-ente.exe
  mkdir "$dir"
  CGO_ENABLED=0 GOOS=$2 GOARCH=$3 go build -tags nodynamic -trimpath -ldflags "-s -w" -o "$dir/$bin" .
  cp LICENSE "$dir/"
  if [ "$2" = windows ]; then
    (cd "$dir" && zip -q - "$bin" LICENSE) > "release/easy-ente-$1.zip"
  else
    tar -czf "release/easy-ente-$1.tar.gz" -C "$dir" "$bin" LICENSE
  fi
}

build macos-arm64 darwin arm64
build macos-x64 darwin amd64
build linux-x64-experimental linux amd64
build linux-arm64-experimental linux arm64
build windows-x64-experimental windows amd64
(cd release && shasum -a 256 easy-ente-* > SHA256SUMS)
