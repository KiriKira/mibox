#!/bin/sh
# 将原厂 MiWiFi 5.4 的 /data/other/mi-singbox 与 OpenWrt 6.18 的
# /data/other_vol/openwrt/mi-singbox 共用 bin / scripts / ui / ruleset / 共享规则，
# 仅保留各自独立的 env.conf / config.json / cache.db / traffic_stats.json.gz。
# 必须在原厂 Linux 5.4（/data/other 与 /data/other_vol 同时挂载）下运行，幂等安全。
set -eu

STOCK_DIR="/data/other/mi-singbox"
SHARED_DIR="/data/other_vol/openwrt/mi-singbox"

if grep -q 'rd08_isolated=1' /proc/cmdline 2>/dev/null || [ ! -d /data/other ]; then
    echo "ERROR: 请在原厂 MiWiFi 5.4 下运行此脚本（当前未挂载 /data/other）" >&2
    exit 1
fi

if [ ! -d "$SHARED_DIR/scripts" ] || [ ! -f "$SHARED_DIR/bin/sing-box.gz" ]; then
    echo "ERROR: 未找到共享核心目录 $SHARED_DIR（缺少 scripts 或 bin/sing-box.gz）" >&2
    exit 1
fi

mkdir -p "$STOCK_DIR/etc" "$STOCK_DIR/data"

# 1. 若原厂 etc 中仍有规则/订阅而共享侧缺失，先补齐到共享侧（不覆盖共享侧已有文件）
for f in sources.conf custom_rules.conf vpn_bypass.conf bypass.mac bypass.ip; do
    if [ -f "$STOCK_DIR/etc/$f" ] && [ ! -f "$SHARED_DIR/etc/$f" ]; then
        cp -f "$STOCK_DIR/etc/$f" "$SHARED_DIR/etc/$f"
    fi
done
for f in cn_ip.txt rulesets.json; do
    if [ -f "$STOCK_DIR/data/$f" ] && [ ! -f "$SHARED_DIR/data/$f" ]; then
        cp -f "$STOCK_DIR/data/$f" "$SHARED_DIR/data/$f"
    fi
done

# 2. 停止正在运行的原厂 sing-box，避免替换 bin/ 时占用
[ -x /etc/init.d/mi-singbox ] && /etc/init.d/mi-singbox stop >/dev/null 2>&1 || true

# 3. 将共享目录替换为软链（释放 /data/other ~21 MiB 空间）
for sub in bin scripts ui ruleset; do
    dst="$STOCK_DIR/$sub"
    tgt="$SHARED_DIR/$sub"
    if [ -L "$dst" ] && [ "$(readlink "$dst")" = "$tgt" ]; then
        continue
    fi
    rm -rf "$dst"
    ln -s "$tgt" "$dst"
done

ln -sf "$SHARED_DIR/init.d-mi-singbox" "$STOCK_DIR/init.d-mi-singbox"
cp -f "$SHARED_DIR/init.d-mi-singbox" /etc/init.d/mi-singbox
chmod 755 /etc/init.d/mi-singbox

# 4. 确保 /data/mi-singbox-boot.sh 兼容 bin/sing-box.gz
if [ -f /data/mi-singbox-boot.sh ] && grep -q 'while \[ ! -x "\$BASE_DIR/bin/sing-box" \]; do' /data/mi-singbox-boot.sh; then
    sed -i 's|while \[ ! -x "\$BASE_DIR/bin/sing-box" \]; do|while [ ! -x "$BASE_DIR/bin/sing-box" ] \&\& [ ! -f "$BASE_DIR/bin/sing-box.gz" ]; do|' /data/mi-singbox-boot.sh
fi

# 5. 确保原厂 env.conf 显式锁定 iptables 模式，与 6.18 的 ebpf 模式隔离
if [ -f "$STOCK_DIR/etc/env.conf" ]; then
    if grep -q '^PROXY_MODE=' "$STOCK_DIR/etc/env.conf"; then
        sed -i 's/^PROXY_MODE=.*/PROXY_MODE="iptables"/' "$STOCK_DIR/etc/env.conf"
    else
        printf '\nPROXY_MODE="iptables"\n' >> "$STOCK_DIR/etc/env.conf"
    fi
fi

# 6. 校验并重新拉起原厂 5.4 mi-singbox
/etc/init.d/mi-singbox start
sleep 2
pidof sing-box >/dev/null 2>&1 || { echo "WARN: sing-box 未立即可见，请检查 logread / /tmp/mi-singbox-check.log" >&2; exit 1; }
sync

echo "==> 原厂 5.4 已切换为共用 $SHARED_DIR（bin/scripts/ui/ruleset/规则），配置独立于 $STOCK_DIR/etc/{env.conf,config.json}"
ls -la "$STOCK_DIR"
df -h /data/other /data/other_vol
