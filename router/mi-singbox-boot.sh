#!/bin/sh
# /data/mi-singbox-boot.sh — 小米 BE6500 Pro 开机引导 + UCI 防火墙重载钩子 + SSH 软固化
# 保持极小体积 (<3KB) 以节省 /data 分区空间

BASE_DIR="/data/other/mi-singbox"
ENV_FILE="$BASE_DIR/etc/env.conf"
INIT_SRC="$BASE_DIR/init.d-mi-singbox"
INIT_DST="/etc/init.d/mi-singbox"

# 1. 等待 /data/other 加密分区挂载完成
i=0
while [ ! -x "$BASE_DIR/bin/sing-box" ]; do
    [ "$i" -ge 30 ] && exit 0
    i=$((i + 1))
    sleep 2
done

[ -f "$ENV_FILE" ] && . "$ENV_FILE"

# 2. 小米 SSH 软固化（平滑接管原 ShellCrash 的 autoSSH，不动 petbroker）
ensure_ssh() {
    [ "$(uci -c /usr/share/xiaoqiang get xiaoqiang_version.version.CHANNEL 2>/dev/null)" != "stable" ] && {
        uci -c /usr/share/xiaoqiang set xiaoqiang_version.version.CHANNEL='stable'
        uci -c /usr/share/xiaoqiang commit xiaoqiang_version.version
    }
    if [ -z "$(pidof dropbear)" ] || ! netstat -ntul 2>/dev/null | grep -q ':22 '; then
        sed -i 's/channel=.*/channel="debug"/g' /etc/init.d/dropbear 2>/dev/null
        /etc/init.d/dropbear restart >/dev/null 2>&1
        if [ -n "$MI_SSH_PWD" ]; then
            printf '%s\n%s\n' "$MI_SSH_PWD" "$MI_SSH_PWD" | passwd root >/dev/null 2>&1
        fi
    fi
    [ "$(nvram get ssh_en 2>/dev/null)" = "0" ] && nvram set ssh_en=1
    [ "$(nvram get telnet_en 2>/dev/null)" = "0" ] && nvram set telnet_en=1
    nvram commit >/dev/null 2>&1
    [ -s "$BASE_DIR/etc/dropbear_rsa_host_key" ] && ln -sf "$BASE_DIR/etc/dropbear_rsa_host_key" /etc/dropbear/dropbear_rsa_host_key
    [ -s "$BASE_DIR/etc/authorized_keys" ] && ln -sf "$BASE_DIR/etc/authorized_keys" /etc/dropbear/authorized_keys
}

# 3. 确保 procd 服务脚本与 CLI 快捷命令存在
ensure_install() {
    if [ -f "$INIT_SRC" ] && [ ! -f "$INIT_DST" ]; then
        cp -f "$INIT_SRC" "$INIT_DST"
        chmod +x "$INIT_DST"
    fi
    if [ ! -e /usr/bin/mi-proxy ] && [ -x "$BASE_DIR/scripts/mi-proxy" ]; then
        ln -sf "$BASE_DIR/scripts/mi-proxy" /usr/bin/mi-proxy 2>/dev/null || true
    fi
    if ! grep -q 'mi-singbox/scripts' /etc/profile 2>/dev/null; then
        echo 'export PATH="/data/other/mi-singbox/scripts:$PATH"' >> /etc/profile
    fi
}

boot_main() {
    while ! ip addr show dev "${LAN_IFACE:-br-lan}" >/dev/null 2>&1; do
        sleep 3
    done
    ensure_ssh
    ensure_install

    # 兼容用户自定义开机脚本
    [ -s /data/auto_start.sh ] && /bin/sh /data/auto_start.sh &
    [ -s /data/auto_ssh/auto_ssh.sh ] && /bin/sh /data/auto_ssh/auto_ssh.sh &

    [ -f "$BASE_DIR/.disabled" ] && exit 0

    if pidof sing-box >/dev/null 2>&1; then
        # 已在运行（如系统防火墙 reload 触发）：仅幂等补齐透明代理防火墙规则
        "$BASE_DIR/scripts/fw.sh" start >/dev/null 2>&1
    else
        "$INIT_DST" start >/dev/null 2>&1
    fi
}

case "$1" in
    ssh) ensure_ssh ;;
    *) boot_main & ;;
esac
