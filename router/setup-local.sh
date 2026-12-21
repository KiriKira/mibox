#!/bin/sh
# 路由器端一键安装/修复脚本（同时兼容原厂 Linux 5.4 与 OpenWrt 6.18 隔离环境）
set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
BASE_DIR="${BASE_DIR:-$SCRIPT_DIR}"
. "$BASE_DIR/scripts/common.sh"

echo "==> 1. 初始化目录与默认配置 (BASE_DIR=$BASE_DIR, OpenWrt618=$IS_OPENWRT_618)..."
mkdir -p "$BASE_DIR/etc" "$BASE_DIR/data" "$BASE_DIR/ruleset"
[ -f "$BASE_DIR/etc/env.conf" ] || cp -f "$BASE_DIR/etc/env.conf.example" "$BASE_DIR/etc/env.conf"
[ -f "$BASE_DIR/etc/custom_rules.conf" ] || cp -f "$BASE_DIR/etc/custom_rules.conf.default" "$BASE_DIR/etc/custom_rules.conf"
[ -f "$BASE_DIR/etc/vpn_bypass.conf" ] || cp -f "$BASE_DIR/etc/vpn_bypass.conf.default" "$BASE_DIR/etc/vpn_bypass.conf"
[ -f "$BASE_DIR/etc/sources.conf" ] || cp -f "$BASE_DIR/etc/sources.conf.example" "$BASE_DIR/etc/sources.conf"
[ -f "$BASE_DIR/etc/bypass.mac" ] || touch "$BASE_DIR/etc/bypass.mac"
[ -f "$BASE_DIR/etc/bypass.ip" ] || touch "$BASE_DIR/etc/bypass.ip"

[ -f "$BASE_DIR/bin/sing-box" ] && chmod +x "$BASE_DIR/bin/sing-box"
chmod +x "$BASE_DIR/init.d-mi-singbox" \
         "$BASE_DIR/scripts/common.sh" \
         "$BASE_DIR/scripts/fw.sh" \
         "$BASE_DIR/scripts/tune.sh" \
         "$BASE_DIR/scripts/update.sh" \
         "$BASE_DIR/scripts/mibox" \
         "$BASE_DIR/scripts/mi-proxy"
[ -f /data/mi-singbox-boot.sh ] && chmod +x /data/mi-singbox-boot.sh

echo "==> 2. 安装 /etc/init.d/mi-singbox 与 mibox 全局命令..."
cp -f "$BASE_DIR/init.d-mi-singbox" /etc/init.d/mi-singbox
chmod +x /etc/init.d/mi-singbox

if ! grep -q "${BASE_DIR}/scripts" /etc/profile 2>/dev/null; then
    cat >> /etc/profile << EOF
export PATH="${BASE_DIR}/scripts:\$PATH"
alias mibox='${BASE_DIR}/scripts/mibox'
alias crash='${BASE_DIR}/scripts/mibox'
EOF
else
    grep -q "alias mibox=" /etc/profile 2>/dev/null || echo "alias mibox='${BASE_DIR}/scripts/mibox'" >> /etc/profile
    grep -q "alias crash=" /etc/profile 2>/dev/null || echo "alias crash='${BASE_DIR}/scripts/mibox'" >> /etc/profile
fi

if [ "$IS_OPENWRT_618" = "1" ]; then
    echo "==> 3. OpenWrt 6.18 隔离环境：跳过原厂 ShellCrash / /data/mi-singbox-boot.sh 迁移钩子..."
    rm -f "$BASE_DIR/.disabled"
    /etc/init.d/mi-singbox enable
    if [ -s "$BASE_DIR/etc/config.json" ]; then
        /etc/init.d/mi-singbox restart
        sleep 2
    else
        echo "    提示：尚未生成 config.json，请设置 WORKER_URL 后执行 'mibox update'（或由 TUI 生成）。"
    fi
else
    echo "==> 3. 配置原厂 MiWiFi 5.4 UCI 防火墙开机自启钩子..."
    uci set firewall.ShellCrash.enabled='0' 2>/dev/null || true
    uci set firewall.mi_singbox=include
    uci set firewall.mi_singbox.type='script'
    uci set firewall.mi_singbox.path='/data/mi-singbox-boot.sh'
    uci set firewall.mi_singbox.enabled='1'
    uci commit firewall

    (crontab -l 2>/dev/null | grep -v 'ShellCrash/task/task.sh 106') | crontab - 2>/dev/null || true

    echo "==> 4. 清理旧 ShellCrash 残留（如有）并启动 mi-singbox..."
    /etc/init.d/shellcrash disable 2>/dev/null || true
    /etc/init.d/shellcrash stop 2>/dev/null || true
    [ -x /data/other/ShellCrash/start.sh ] && /data/other/ShellCrash/start.sh stop >/dev/null 2>&1 || true
    killall CrashCore 2>/dev/null || true

    rm -f "$BASE_DIR/.disabled"
    /etc/init.d/mi-singbox enable
    /etc/init.d/mi-singbox restart
    sleep 2
fi

echo "==> 安装完成！SSH 登录后直接输入 mibox 即可呼出交互式控制台。"
echo "    Web 面板地址: http://192.168.31.1:9999/ui"
