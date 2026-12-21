#!/bin/sh
# /data/mi-singbox-boot.sh — 小米 BE6500 Pro 开机引导 + UCI 防火墙重载钩子 + SSH 软固化
# 保持极小体积 (<3KB) 以节省 /data 分区空间

BASE_DIR="/data/other/mi-singbox"
ENV_FILE="$BASE_DIR/etc/env.conf"
INIT_SRC="$BASE_DIR/init.d-mi-singbox"
INIT_DST="/etc/init.d/mi-singbox"

# 1. 等待 /data/other 加密分区挂载完成（兼容未压缩 bin/sing-box 与共用 bin/sing-box.gz）
i=0
while [ ! -x "$BASE_DIR/bin/sing-box" ] && [ ! -f "$BASE_DIR/bin/sing-box.gz" ]; do
    [ "$i" -ge 30 ] && exit 0
    i=$((i + 1))
    sleep 2
done

[ -f "$ENV_FILE" ] && . "$ENV_FILE"

# 2. 小米 SSH 软固化（接管原 ShellCrash autoSSH，不动 petbroker）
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

# 3. 闪存减写（接管原 ShellCrash auto_clean；/data 仅 9.4M 且常年 98% 满）
flash_save() {
    rm -rf /data/etc_bak /data/usr/log /data/usr/sec_cfg
    /etc/init.d/stat_points stop >/dev/null 2>&1
    /etc/init.d/stat_points disable >/dev/null 2>&1
    # BusyBox 1.25 sed 不支持 \#..# 备用分隔符地址，用普通 /re/ + b 跳过已注释行（幂等）
    sed -i -e '/^[[:space:]]*#/b' -e '/logrotate/s/^/#mi-flash-save /' -e '/sec_cfg_bak/s/^/#mi-flash-save /' /etc/crontabs/root 2>/dev/null
}

# 4. 确保 procd 服务脚本与 mibox TUI 快捷命令存在（兼容旧习惯：crash 同样呼出 mibox）
ensure_install() {
    if [ -f "$INIT_SRC" ] && [ ! -f "$INIT_DST" ]; then
        cp -f "$INIT_SRC" "$INIT_DST"
        chmod +x "$INIT_DST"
    fi
    if ! grep -q 'mi-singbox/scripts' /etc/profile 2>/dev/null; then
        cat >> /etc/profile << 'EOF'
export PATH="/data/other/mi-singbox/scripts:$PATH"
alias mibox='/data/other/mi-singbox/scripts/mibox'
alias crash='/data/other/mi-singbox/scripts/mibox'
EOF
    fi
    grep -q "alias crash=" /etc/profile 2>/dev/null || echo "alias crash='/data/other/mi-singbox/scripts/mibox'" >> /etc/profile
}

boot_main() {
    while ! ip addr show dev "${LAN_IFACE:-br-lan}" >/dev/null 2>&1; do
        sleep 3
    done
    ensure_ssh
    flash_save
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
        # 冷启动补偿：小米固件稍后会把 CPU 调度复位为 ondemand，petbroker 的 DNAT 也晚于我们建立；
        # 2 分钟后幂等重跑 tune.sh + fw.sh（重新探测 DNAT 设备加入 mi_bypass_ip），不重启 sing-box
        sleep 120
        "$BASE_DIR/scripts/tune.sh" >/dev/null 2>&1
        pidof sing-box >/dev/null 2>&1 && "$BASE_DIR/scripts/fw.sh" start >/dev/null 2>&1
    fi
}

case "$1" in
    ssh) ensure_ssh ;;
    flash) flash_save ;;
    *) boot_main & ;;
esac
