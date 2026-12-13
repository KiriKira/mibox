#!/usr/bin/env bash
# /data0/codes/mi-singbox/install.sh — 一键编译（可选）并安装部署到小米 BE6500 Pro 路由器
#
# 用法:
#   ./install.sh                     # 使用已编译产物推送安装到 192.168.31.1
#   ./install.sh --build             # 先重新编译 core 与 webui，再推送安装
#   ROUTER_HOST=192.168.31.1 ROUTER_USER=root ./install.sh

set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROUTER_HOST="${ROUTER_HOST:-192.168.31.1}"
ROUTER_USER="${ROUTER_USER:-root}"
BASE_DIR="/data/other/mi-singbox"

DO_BUILD=0
for arg in "$@"; do
  case "$arg" in
    --build) DO_BUILD=1 ;;
    -h|--help)
      echo "用法: $0 [--build]"
      echo "环境变量: ROUTER_HOST (默认 192.168.31.1), ROUTER_USER (默认 root)"
      exit 0
      ;;
  esac
done

if [ "$DO_BUILD" = "1" ] || [ ! -x "$REPO_DIR/core/dist/sing-box-linux-arm64" ]; then
  echo "==> 编译精简 sing-box (linux/arm64)..."
  "$REPO_DIR/core/build.sh"
fi

if [ "$DO_BUILD" = "1" ] || [ ! -f "$REPO_DIR/webui/dist/index.html" ]; then
  echo "==> 构建一体化 Web 面板..."
  (cd "$REPO_DIR/webui" && npm install --no-audit --no-fund && npm run build)
fi

SSH_OPTS=(-o StrictHostKeyChecking=no -o HostKeyAlgorithms=+ssh-rsa -o PubkeyAcceptedAlgorithms=+ssh-rsa)

echo "==> 打包安装归档并推送到 ${ROUTER_USER}@${ROUTER_HOST}..."
STAGE_DIR="$(mktemp -d)"
trap 'rm -rf "$STAGE_DIR"' EXIT

mkdir -p "$STAGE_DIR/mi-singbox/bin" "$STAGE_DIR/mi-singbox/ui" "$STAGE_DIR/mi-singbox/scripts" "$STAGE_DIR/mi-singbox/etc"
cp -f "$REPO_DIR/core/dist/sing-box-linux-arm64" "$STAGE_DIR/mi-singbox/bin/sing-box"
cp -rf "$REPO_DIR/webui/dist/"* "$STAGE_DIR/mi-singbox/ui/"
cp -f "$REPO_DIR/router/scripts/"* "$STAGE_DIR/mi-singbox/scripts/"
cp -f "$REPO_DIR/router/init.d-mi-singbox" "$STAGE_DIR/mi-singbox/init.d-mi-singbox"
cp -f "$REPO_DIR/router/setup-local.sh" "$STAGE_DIR/mi-singbox/setup-local.sh"
cp -f "$REPO_DIR/router/uninstall-shellcrash.sh" "$STAGE_DIR/mi-singbox/uninstall-shellcrash.sh"
cp -f "$REPO_DIR/router/etc/"* "$STAGE_DIR/mi-singbox/etc/"
cp -f "$REPO_DIR/router/mi-singbox-boot.sh" "$STAGE_DIR/mi-singbox-boot.sh"

tar -C "$STAGE_DIR" -czf - mi-singbox mi-singbox-boot.sh | \
  ssh "${SSH_OPTS[@]}" "${ROUTER_USER}@${ROUTER_HOST}" "
    set -e
    mkdir -p /data/other /tmp/mi-stage
    tar -C /tmp/mi-stage -xzf -
    mv -f /tmp/mi-stage/mi-singbox-boot.sh /data/mi-singbox-boot.sh
    mkdir -p ${BASE_DIR}/bin ${BASE_DIR}/ui ${BASE_DIR}/scripts ${BASE_DIR}/etc ${BASE_DIR}/data ${BASE_DIR}/ruleset
    rm -rf ${BASE_DIR}/ui/*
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

echo "==> 全部部署完成！SSH 登录路由器后直接输入 mibox 即可打开管理界面。"
