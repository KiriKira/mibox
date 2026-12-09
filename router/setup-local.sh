#!/bin/sh
# /data/other/mi-singbox/setup-local.sh — 路由器端一键安装/修复脚本
# 幂等配置：procd 服务、UCI 开机自启钩子、/etc/profile 的 mibox 快捷命令、内核调优与透明代理切换

set -e

BASE_DIR="/data/other/mi-singbox"

echo "==> 1. 赋予脚本与内核可执行权限并初始化默认配置（不覆盖已有文件）..."
mkdir -p "$BASE_DIR/etc" "$BASE_DIR/data" "$BASE_DIR/ruleset"
[ -f "$BASE_DIR/etc/env.conf" ] || cp -f "$BASE_DIR/etc/env.conf.example" "$BASE_DIR/etc/env.conf"
[ -f "$BASE_DIR/etc/custom_rules.conf" ] || cp -f "$BASE_DIR/etc/custom_rules.conf.default" "$BASE_DIR/etc/custom_rules.conf"
[ -f "$BASE_DIR/etc/vpn_bypass.conf" ] || cp -f "$BASE_DIR/etc/vpn_bypass.conf.default" "$BASE_DIR/etc/vpn_bypass.conf"
[ -f "$BASE_DIR/etc/sources.conf" ] || cp -f "$BASE_DIR/etc/sources.conf.example" "$BASE_DIR/etc/sources.conf"
[ -f "$BASE_DIR/etc/bypass.mac" ] || cp -f /data/other/ShellCrash/configs/mac "$BASE_DIR/etc/bypass.mac" 2>/dev/null || touch "$BASE_DIR/etc/bypass.mac"
[ -f "$BASE_DIR/etc/bypass.ip" ] || cp -f /data/other/ShellCrash/configs/ip_filter "$BASE_DIR/etc/bypass.ip" 2>/dev/null || touch "$BASE_DIR/etc/bypass.ip"
[ -s "$BASE_DIR/data/cn_ip.txt" ] || cp -f /data/other/ShellCrash/cn_ip.txt "$BASE_DIR/data/cn_ip.txt" 2>/dev/null || true
chmod +x "$BASE_DIR/bin/sing-box" \
         "$BASE_DIR/init.d-mi-singbox" \
         "$BASE_DIR/scripts/fw.sh" \
         "$BASE_DIR/scripts/tune.sh" \
         "$BASE_DIR/scripts/update.sh" \
         "$BASE_DIR/scripts/mibox" \
         "$BASE_DIR/scripts/mi-proxy"
[ -f /data/mi-singbox-boot.sh ] && chmod +x /data/mi-singbox-boot.sh

echo "==> 2. 安装 /etc/init.d/mi-singbox 与 mibox 全局命令..."
cp -f "$BASE_DIR/init.d-mi-singbox" /etc/init.d/mi-singbox
chmod +x /etc/init.d/mi-singbox

if ! grep -q 'mi-singbox/scripts' /etc/profile 2>/dev/null; then
    cat >> /etc/profile << 'EOF'
export PATH="/data/other/mi-singbox/scripts:$PATH"
alias mibox='/data/other/mi-singbox/scripts/mibox'
EOF
elif ! grep -q "alias mibox=" /etc/profile 2>/dev/null; then
    echo "alias mibox='/data/other/mi-singbox/scripts/mibox'" >> /etc/profile
fi

echo "==> 3. 配置 UCI 防火墙自启钩子（保留原 ShellCrash 备份不删除）..."
uci set firewall.ShellCrash.enabled='0' 2>/dev/null || true
uci set firewall.mi_singbox=include
uci set firewall.mi_singbox.type='script'
uci set firewall.mi_singbox.path='/data/mi-singbox-boot.sh'
uci set firewall.mi_singbox.enabled='1'
uci commit firewall

# 清理原 ShellCrash 每 10 分钟保存面板配置的旧 cron
(crontab -l 2>/dev/null | grep -v 'ShellCrash/task/task.sh 106') | crontab - 2>/dev/null || true

echo "==> 4. 确保旧 ShellCrash 已停止，应用调优并启动 mi-singbox..."
/etc/init.d/shellcrash disable 2>/dev/null || true
/etc/init.d/shellcrash stop 2>/dev/null || true
[ -x /data/other/ShellCrash/start.sh ] && /data/other/ShellCrash/start.sh stop >/dev/null 2>&1 || true
killall CrashCore 2>/dev/null || true

rm -f "$BASE_DIR/.disabled"
/etc/init.d/mi-singbox enable
/etc/init.d/mi-singbox restart
sleep 2

echo "==> 安装完成！SSH 登录后直接输入 mibox 即可呼出交互式控制台。"
echo "    Web 面板地址: http://192.168.31.1:9999/ui"
