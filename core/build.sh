#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
UPSTREAM_DIR="$SCRIPT_DIR/.upstream"
BUILD_DIR="$SCRIPT_DIR/.build"
DIST_DIR="$SCRIPT_DIR/dist"

SINGBOX_TAG="${SINGBOX_TAG:-v1.14.8}"
VERSION="${VERSION:-1.14.8-mi}"
TAGS="with_quic,with_utls,with_clash_api"
GO_BIN="${GO_BIN:-go}"

if ! command -v "$GO_BIN" >/dev/null 2>&1; then
  echo "ERROR: go binary not found (set GO_BIN=/path/to/go)" >&2
  exit 1
fi

if [ ! -d "$UPSTREAM_DIR/.git" ]; then
  echo "==> Cloning SagerNet/sing-box $SINGBOX_TAG..."
  git clone --depth 1 --branch "$SINGBOX_TAG" https://github.com/SagerNet/sing-box.git "$UPSTREAM_DIR"
fi

echo "==> Preparing clean build workspace..."
rm -rf "$BUILD_DIR"
mkdir -p "$BUILD_DIR" "$DIST_DIR"
# Copy upstream excluding .git
tar -C "$UPSTREAM_DIR" --exclude='.git' -cf - . | tar -C "$BUILD_DIR" -xf -

echo "==> Applying mi-singbox overlay & patches..."
python3 "$SCRIPT_DIR/apply_patches.py" "$BUILD_DIR"

cd "$BUILD_DIR"

echo "==> Running trafficstats unit tests..."
"$GO_BIN" test -v -tags "$TAGS" ./experimental/trafficstats/...

LDFLAGS_SHARED="$(cat release/LDFLAGS 2>/dev/null || true)"
LDFLAGS="-X 'github.com/sagernet/sing-box/constant.Version=${VERSION}' ${LDFLAGS_SHARED} -s -w -buildid="

echo "==> Building linux/arm64 (Xiaomi BE6500 Pro / IPQ5322)..."
CGO_ENABLED=0 GOOS=linux GOARCH=arm64 \
  "$GO_BIN" build -trimpath -tags "$TAGS" -ldflags "$LDFLAGS" \
  -o "$DIST_DIR/sing-box-linux-arm64" ./cmd/mi-singbox

if [ "${BUILD_HOST:-1}" = "1" ]; then
  HOST_OS="$("$GO_BIN" env GOHOSTOS)"
  HOST_ARCH="$("$GO_BIN" env GOHOSTARCH)"
  echo "==> Building host binary (${HOST_OS}/${HOST_ARCH}) for local validation..."
  CGO_ENABLED=0 GOOS="$HOST_OS" GOARCH="$HOST_ARCH" \
    "$GO_BIN" build -trimpath -tags "$TAGS" -ldflags "$LDFLAGS" \
    -o "$DIST_DIR/sing-box-${HOST_OS}-${HOST_ARCH}" ./cmd/mi-singbox
  "$DIST_DIR/sing-box-${HOST_OS}-${HOST_ARCH}" version
fi

echo "==> Build outputs:"
ls -lh "$DIST_DIR/"
