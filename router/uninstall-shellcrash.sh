#!/bin/sh
# /data/other/mi-singbox/uninstall-shellcrash.sh — 彻底卸载 ShellCrash（一次性，幂等）
# 前提：mi-singbox 正在运行且透明代理规则已生效，否则拒绝执行。
# 会先把 ShellCrash 的配置（不含内核/面板/geo 数据）打包到 mi-singbox/backup/ 留档。

BASE_DIR="/data/other/mi-singbox"
SC_DIR="/data/other/ShellCrash"
BK_DIR="$BASE_DIR/backup"
TS="$(date +%Y%m%d-%H%M%S)"

echo "==> 0. 前置检查"
if ! pidof sing-box >/dev/null 2>&1 || ! ip rule show | grep -q 'lookup 178'; then
    echo "中止：mi-singbox 未运行或透明代理规则 (table 178) 不在，先修好再卸载 ShellCrash。" >&2
    exit 1
fi

echo "==> 1. 备份 ShellCrash 配置到 $BK_DIR（仅配置，含订阅等敏感信息，权限 600）"
if [ -d "$SC_DIR" ]; then
    mkdir -p "$BK_DIR"
    set --
    for p in configs yamls jsons providers; do
        [ -e "$SC_DIR/$p" ] && set -- "$@" "ShellCrash/$p"
    done
    [ -f /data/shellcrash_init.sh ] && cp -f /data/shellcrash_init.sh "$SC_DIR/configs/shellcrash_init.sh.bak" 2>/dev/null
    if [ $# -gt 0 ]; then
        tar -czf "$BK_DIR/shellcrash-configs-$TS.tar.gz" -C /data/other "$@" && chmod 600 "$BK_DIR/shellcrash-configs-$TS.tar.gz"
        ls -la "$BK_DIR/shellcrash-configs-$TS.tar.gz"
    fi
fi

echo "==> 2. 停止 ShellCrash 进程与服务"
[ -x /etc/init.d/shellcrash ] && { /etc/init.d/shellcrash stop; /etc/init.d/shellcrash disable; } >/dev/null 2>&1
killall CrashCore 2>/dev/null

echo "==> 3. 删除开机钩子 / 服务 / cron / profile 残留"
uci -q delete firewall.ShellCrash && uci commit firewall
rm -f /etc/init.d/shellcrash /etc/rc.d/*shellcrash* /data/shellcrash_init.sh
crontab -l 2>/dev/null | grep -v -e 'ShellCrash/' -e 'shellcrash' | crontab - 2>/dev/null
# 原 ShellCrash 注释掉的 logrotate/sec_cfg_bak（闪存减写）保持注释，仅改标记，由 mi-singbox-boot.sh 接管
sed -i 's/^#ShellCrash自动注释 /#mi-flash-save /' /etc/crontabs/root 2>/dev/null
sed -i -e '/CRASHDIR/d' -e '/alias crash=.*ShellCrash/d' /etc/profile 2>/dev/null
# 旧订阅域名的 hosts 钉扎
[ -f /data/etc/custom_hosts ] && sed -i '/# shellcrash subscription/d' /data/etc/custom_hosts

echo "==> 4. 删除 ShellCrash 程序目录与辅助脚本"
rm -rf "$SC_DIR" /tmp/ShellCrash
rm -f /data/other/shellcrash-add-*.sh* /data/other/shellcrash-patch-outbounds.awk*

echo "==> 5. 刷新 mi-singbox 安装（profile 别名 mibox/crash、boot 脚本闪存减写）"
sh /data/mi-singbox-boot.sh flash >/dev/null 2>&1
grep -q "alias crash=" /etc/profile || echo "alias crash='/data/other/mi-singbox/scripts/mibox'" >> /etc/profile

echo "==> 6. 校验"
pidof sing-box >/dev/null && echo "sing-box: running ($(pidof sing-box))" || echo "sing-box: NOT RUNNING" >&2
ip rule show | grep -q 'lookup 178' && echo "tproxy rule: ok" || echo "tproxy rule: MISSING" >&2
uci -q get firewall.ShellCrash >/dev/null && echo "uci ShellCrash: STILL PRESENT" >&2 || echo "uci ShellCrash: removed"
[ -e "$SC_DIR" ] && echo "$SC_DIR: STILL PRESENT" >&2 || echo "$SC_DIR: removed"
df -h /data /data/other | tail -n +2
echo "==> 完成。"
