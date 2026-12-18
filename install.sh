#!/usr/bin/env bash
# /data0/codes/mi-singbox/install.sh — 一键编译（或解包 CI 产物）并安装部署到小米 BE6500 Pro (原厂 5.4 / OpenWrt 6.18)
#
# 用法:
#   ./install.sh                                  # 使用本地已编译产物推送安装到 192.168.31.1
#   ./install.sh --build                          # 先重新编译 core 与 webui，再推送安装
#   ./install.sh --bundle mibox-xxxx.tar.gz       # 直接解包 GitHub Actions mibox-bundle 产物部署
#   ./install.sh --target 6.18                    # 强制按 OpenWrt 6.18 eBPF (/mnt/other_vol) 安装
#   ROUTER_HOST=192.168.31.1 ROUTER_USER=root ./install.sh

set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROUTER_HOST="${ROUTER_HOST:-192.168.31.1}"
ROUTER_PORT="${ROUTER_PORT:-22}"
ROUTER_USER="${ROUTER_USER:-root}"

DO_BUILD=0
TARGET_MODE="auto"
BUNDLE_TAR=""

while [ "$#" -gt 0 ]; do
  case "$1" in
    --build)
      DO_BUILD=1
      ;;
    --bundle)
      shift
      BUNDLE_TAR="${1:?Missing argument for --bundle}"
      ;;
    --target)
      shift
      TARGET_MODE="${1:?Missing argument for --target (auto|5.4|6.18)}"
      ;;
    --host)
      shift
      ROUTER_HOST="${1:?Missing argument for --host}"
      ;;
    -h|--help)
      echo "用法: $0 [--build] [--bundle mibox-*.tar.gz] [--target auto|5.4|6.18] [--host 192.168.31.1]"
      exit 0
      ;;
    *)
      echo "未知参数: $1" >&2
      exit 2
      ;;
  esac
  shift
done

WORK_ROOT="$REPO_DIR"
TMP_UNPACK=""
cleanup() {
  [ -n "${STAGE_DIR:-}" ] && [ -d "${STAGE_DIR:-}" ] && rm -rf "$STAGE_DIR"
  [ -n "$TMP_UNPACK" ] && [ -d "$TMP_UNPACK" ] && rm -rf "$TMP_UNPACK"
}
trap cleanup EXIT

if [ -n "$BUNDLE_TAR" ]; then
  TMP_UNPACK="$(mktemp -d)"
  tar -C "$TMP_UNPACK" -xzf "$BUNDLE_TAR"
  WORK_ROOT="$TMP_UNPACK"
else
  if [ "$DO_BUILD" = "1" ] || { [ ! -x "$WORK_ROOT/core/dist/sing-box-linux-arm64" ] && [ ! -f "$WORK_ROOT/core/dist/sing-box-linux-arm64.gz" ]; }; then
    echo "==> 编译定制 sing-box (linux/arm64 + with_ebpf)..."
    "$REPO_DIR/core/build.sh"
  fi
  if [ "$DO_BUILD" = "1" ] || [ ! -f "$WORK_ROOT/webui/dist/index.html" ]; then
    echo "==> 构建一体化 Web 面板..."
    (cd "$REPO_DIR/webui" && npm install --no-audit --no-fund && npm run build)
  fi
fi

SSH_OPTS=(-p "$ROUTER_PORT" -o StrictHostKeyChecking=no -o HostKeyAlgorithms=+ssh-rsa -o PubkeyAcceptedAlgorithms=+ssh-rsa)

if [ "$TARGET_MODE" = "auto" ]; then
  echo "==> 探测目标路由器内核 (${ROUTER_USER}@${ROUTER_HOST})..."
  REMOTE_UNAME="$(ssh "${SSH_OPTS[@]}" "${ROUTER_USER}@${ROUTER_HOST}" "uname -r")"
  case "$REMOTE_UNAME" in
    6.*|7.*) TARGET_MODE="6.18" ;;
    *)       TARGET_MODE="5.4" ;;
  esac
  echo "    检测到内核: $REMOTE_UNAME -> 目标模式: $TARGET_MODE"
fi

STAGE_DIR="$(mktemp -d)"
mkdir -p "$STAGE_DIR/mi-singbox/bin" "$STAGE_DIR/mi-singbox/ui" "$STAGE_DIR/mi-singbox/scripts" "$STAGE_DIR/mi-singbox/etc"
cp -rf "$WORK_ROOT/webui/dist/"* "$STAGE_DIR/mi-singbox/ui/"
cp -f "$WORK_ROOT/router/scripts/"* "$STAGE_DIR/mi-singbox/scripts/"
cp -f "$WORK_ROOT/router/init.d-mi-singbox" "$STAGE_DIR/mi-singbox/init.d-mi-singbox"
cp -f "$WORK_ROOT/router/setup-local.sh" "$STAGE_DIR/mi-singbox/setup-local.sh"
cp -f "$WORK_ROOT/router/uninstall-shellcrash.sh" "$STAGE_DIR/mi-singbox/uninstall-shellcrash.sh"
cp -f "$WORK_ROOT/router/etc/"* "$STAGE_DIR/mi-singbox/etc/"

if [ "$TARGET_MODE" = "6.18" ]; then
  BASE_DIR="/mnt/other_vol/openwrt/mi-singbox"
  # 使用 gzip 压缩二进制大幅节省 UBIFS 闪存空间 (~8 MiB vs ~22 MiB)
  if [ -f "$WORK_ROOT/core/dist/sing-box-linux-arm64.gz" ]; then
    cp -f "$WORK_ROOT/core/dist/sing-box-linux-arm64.gz" "$STAGE_DIR/mi-singbox/bin/sing-box.gz"
  else
    gzip -9c "$WORK_ROOT/core/dist/sing-box-linux-arm64" > "$STAGE_DIR/mi-singbox/bin/sing-box.gz"
  fi

  echo "==> 推送 OpenWrt 6.18 eBPF 版 mi-singbox -> ${BASE_DIR}..."
  tar -C "$STAGE_DIR" -czf - mi-singbox | \
    ssh "${SSH_OPTS[@]}" "${ROUTER_USER}@${ROUTER_HOST}" "
      set -e
      avail_kb=\$(df -k /mnt/other_vol | awk 'NR==2 {print \$4}')
      [ \"\${avail_kb:-0}\" -ge 12288 ] || { echo \"ERROR: /mnt/other_vol free=\${avail_kb}KB (<12MB)\" >&2; exit 1; }
      rm -rf /tmp/mi-stage && mkdir -p /tmp/mi-stage
      tar -C /tmp/mi-stage -xzf -
      mkdir -p ${BASE_DIR}/bin ${BASE_DIR}/ui ${BASE_DIR}/scripts ${BASE_DIR}/etc ${BASE_DIR}/data ${BASE_DIR}/ruleset
      rm -rf ${BASE_DIR}/ui/* ${BASE_DIR}/bin/sing-box
      cp -rf /tmp/mi-stage/mi-singbox/ui/* ${BASE_DIR}/ui/
      cp -f /tmp/mi-stage/mi-singbox/bin/sing-box.gz ${BASE_DIR}/bin/sing-box.gz.new
      mv -f ${BASE_DIR}/bin/sing-box.gz.new ${BASE_DIR}/bin/sing-box.gz
      cp -f /tmp/mi-stage/mi-singbox/scripts/* ${BASE_DIR}/scripts/
      cp -f /tmp/mi-stage/mi-singbox/init.d-mi-singbox ${BASE_DIR}/init.d-mi-singbox
      cp -f /tmp/mi-stage/mi-singbox/setup-local.sh ${BASE_DIR}/setup-local.sh
      cp -f /tmp/mi-stage/mi-singbox/etc/* ${BASE_DIR}/etc/
      if [ ! -f ${BASE_DIR}/etc/env.conf ]; then
        cp -f ${BASE_DIR}/etc/env.conf.example ${BASE_DIR}/etc/env.conf
        sed -i 's/^PROXY_MODE=.*/PROXY_MODE=\"ebpf\"/' ${BASE_DIR}/etc/env.conf
      fi
      rm -rf /tmp/mi-stage
      sh ${BASE_DIR}/setup-local.sh
    "
else
  BASE_DIR="/data/other/mi-singbox"
  if [ -f "$WORK_ROOT/core/dist/sing-box-linux-arm64" ]; then
    cp -f "$WORK_ROOT/core/dist/sing-box-linux-arm64" "$STAGE_DIR/mi-singbox/bin/sing-box"
  else
    gzip -dc "$WORK_ROOT/core/dist/sing-box-linux-arm64.gz" > "$STAGE_DIR/mi-singbox/bin/sing-box"
    chmod +x "$STAGE_DIR/mi-singbox/bin/sing-box"
  fi
  cp -f "$WORK_ROOT/router/mi-singbox-boot.sh" "$STAGE_DIR/mi-singbox-boot.sh"

  echo "==> 推送原厂 5.4 版 mi-singbox -> ${BASE_DIR}..."
  tar -C "$STAGE_DIR" -czf - mi-singbox mi-singbox-boot.sh | \
    ssh "${SSH_OPTS[@]}" "${ROUTER_USER}@${ROUTER_HOST}" "
      set -e
      mkdir -p /data/other /tmp/mi-stage
      tar -C /tmp/mi-stage -xzf -
      mv -f /tmp/mi-stage/mi-singbox-boot.sh /data/mi-singbox-boot.sh
      mkdir -p ${BASE_DIR}/bin ${BASE_DIR}/ui ${BASE_DIR}/scripts ${BASE_DIR}/etc ${BASE_DIR}/data ${BASE_DIR}/ruleset
      rm -rf ${BASE_DIR}/ui/* ${BASE_DIR}/bin/sing-box.gz
      cp -rf /tmp/mi-stage/mi-singbox/ui/* ${BASE_DIR}/ui/
      cp -f /tmp/mi-stage/mi-singbox/bin/sing-box ${BASE_DIR}/bin/sing-box.new
      mv -f ${BASE_DIR}/bin/sing-box.new ${BASE_DIR}/bin/sing-box
      cp -f /tmp/mi-stage/mi-singbox/scripts/* ${BASE_DIR}/scripts/
      cp -f /tmp/mi-stage/mi-singbox/init.d-mi-singbox ${BASE_DIR}/init.d-mi-singbox
      cp -f /tmp/mi-stage/mi-singbox/setup-local.sh ${BASE_DIR}/setup-local.sh
      cp -f /tmp/mi-stage/mi-singbox/uninstall-shellcrash.sh ${BASE_DIR}/uninstall-shellcrash.sh
      cp -f /tmp/mi-stage/mi-singbox/etc/* ${BASE_DIR}/etc/
      rm -rf /tmp/mi-stage
      sh ${BASE_DIR}/setup-local.sh
    "
fi

echo "==> 全部部署完成！SSH 登录路由器后直接输入 mibox 即可打开管理界面。"
