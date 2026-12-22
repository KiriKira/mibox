#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
UPSTREAM_DIR="${UPSTREAM_DIR:-$SCRIPT_DIR/.upstream-ebpf}"
BUILD_DIR="$SCRIPT_DIR/.build"
DIST_DIR="$SCRIPT_DIR/dist"

SINGBOX_REPO="${SINGBOX_REPO:-https://github.com/CHIZI-0618/sing-box.git}"
SINGBOX_BRANCH="${SINGBOX_BRANCH:-ebpf-inbound}"
SINGBOX_REF="${SINGBOX_REF:-463f196b5f4c5b59436cec04cb1552286b2d4322}"
VERSION="${VERSION:-1.15.0-ebpf-mi}"
TAGS="${TAGS:-with_quic,with_utls,with_clash_api,with_ebpf}"
GO_BIN="${GO_BIN:-go}"

if ! command -v "$GO_BIN" >/dev/null 2>&1; then
  echo "ERROR: go binary not found (set GO_BIN=/path/to/go)" >&2
  exit 1
fi

if [ ! -d "$UPSTREAM_DIR/.git" ]; then
  echo "==> Cloning ${SINGBOX_REPO} (${SINGBOX_BRANCH})..."
  git clone --depth 1 --branch "$SINGBOX_BRANCH" "$SINGBOX_REPO" "$UPSTREAM_DIR"
fi

if [ -n "$SINGBOX_REF" ]; then
  if ! git -C "$UPSTREAM_DIR" cat-file -e "${SINGBOX_REF}^{commit}" 2>/dev/null; then
    echo "==> Fetching pinned commit ${SINGBOX_REF}..."
    git -C "$UPSTREAM_DIR" fetch --depth 1 origin "$SINGBOX_REF"
  fi
  git -C "$UPSTREAM_DIR" checkout --detach "$SINGBOX_REF"
fi

echo "==> Preparing clean build workspace..."
rm -rf "$BUILD_DIR"
mkdir -p "$BUILD_DIR" "$DIST_DIR"
# Copy upstream excluding .git
tar -C "$UPSTREAM_DIR" --exclude='.git' -cf - . | tar -C "$BUILD_DIR" -xf -

echo "==> Applying mi-singbox overlay & patches..."
python3 "$SCRIPT_DIR/apply_patches.py" "$BUILD_DIR"
python3 "$SCRIPT_DIR/apply_patches.py" "$BUILD_DIR" >/dev/null # applying them again must be harmless
python3 "$SCRIPT_DIR/patch_ebpf.py" "$BUILD_DIR" "$GO_BIN"

if [ "${SLIM:-1}" = "1" ]; then
  echo "==> Cutting code this router never runs (SLIM=0 to keep it)..."
  python3 "$SCRIPT_DIR/slim.py" "$BUILD_DIR" "$GO_BIN"
fi

cd "$BUILD_DIR"

# Inlining trades size for speed. Pure control-plane packages (netlink setup, config decoding,
# the dashboard's HTTP/JSON, X.509) do not need that trade; the data path keeps it.
COLD_GCFLAGS=()
if [ "${SLIM:-1}" = "1" ]; then
  for pkg in github.com/sagernet/netlink/... github.com/cilium/ebpf/... github.com/jsimonetti/rtnetlink/... \
    github.com/mdlayher/... github.com/sagernet/nftables/... github.com/go-chi/... github.com/sagernet/sing-box/option \
    golang.org/x/text/... debug/... encoding/json/... encoding/asn1 net/http crypto/x509 mime/...; do
    COLD_GCFLAGS+=("-gcflags=$pkg=-l")
  done
fi

echo "==> Running unit tests..."
"$GO_BIN" test -tags "$TAGS" ./log/ ./common/antiloop/ ./common/trafficcontrol/... ./experimental/trafficstats/...
"$GO_BIN" test -tags "$TAGS" -run 'InsertRule' ./route/
"$GO_BIN" test -tags "$TAGS" -run 'Shared' ./protocol/ebpf/ github.com/CHIZI-0618/sing-ebpf/internal/core

LDFLAGS_SHARED="$(cat release/LDFLAGS 2>/dev/null || true)"
LDFLAGS="-X 'github.com/sagernet/sing-box/constant.Version=${VERSION}' ${LDFLAGS_SHARED} -s -w -buildid="

echo "==> Building linux/arm64 (Xiaomi BE6500 Pro / OpenWrt 6.18 eBPF, tags=$TAGS)..."
CGO_ENABLED=0 GOOS=linux GOARCH=arm64 \
  "$GO_BIN" build -trimpath -tags "$TAGS" -ldflags "$LDFLAGS" ${COLD_GCFLAGS[@]+"${COLD_GCFLAGS[@]}"} \
  -o "$DIST_DIR/sing-box-linux-arm64" ./cmd/mi-singbox

gzip -9c "$DIST_DIR/sing-box-linux-arm64" > "$DIST_DIR/sing-box-linux-arm64.gz"

if [ "${BUILD_HOST:-1}" = "1" ]; then
  HOST_OS="$("$GO_BIN" env GOHOSTOS)"
  HOST_ARCH="$("$GO_BIN" env GOHOSTARCH)"
  echo "==> Building host binary (${HOST_OS}/${HOST_ARCH}) for local validation..."
  CGO_ENABLED=0 GOOS="$HOST_OS" GOARCH="$HOST_ARCH" \
    "$GO_BIN" build -trimpath -tags "$TAGS" -ldflags "$LDFLAGS" ${COLD_GCFLAGS[@]+"${COLD_GCFLAGS[@]}"} \
    -o "$DIST_DIR/sing-box-${HOST_OS}-${HOST_ARCH}" ./cmd/mi-singbox
  "$DIST_DIR/sing-box-${HOST_OS}-${HOST_ARCH}" version
fi

echo "==> Build outputs:"
ls -lh "$DIST_DIR/"
