#!/bin/sh
# /data/other/mi-singbox/scripts/common.sh (or /mnt/other_vol/openwrt/mi-singbox/scripts/common.sh)
# 共享环境探测：自动识别 OpenWrt 6.18 隔离环境 vs 原厂 5.4，压缩/解压二进制与代理后端选择

detect_openwrt_618() {
    if [ -n "${MI_OPENWRT_618:-}" ]; then
        echo "$MI_OPENWRT_618"
        return 0
    fi
    if grep -q 'rd08_isolated=1' /proc/cmdline 2>/dev/null; then
        echo 1
        return 0
    fi
    case "$(uname -r 2>/dev/null)" in
        6.*|7.*) echo 1; return 0 ;;
    esac
    if [ -d /mnt/other_vol/openwrt ] && [ ! -d /data/other ]; then
        echo 1
        return 0
    fi
    echo 0
}

IS_OPENWRT_618="$(detect_openwrt_618)"

if [ -z "${BASE_DIR:-}" ]; then
    if [ -n "${MI_BASE_DIR:-}" ]; then
        BASE_DIR="$MI_BASE_DIR"
    elif [ "$IS_OPENWRT_618" = "1" ]; then
        BASE_DIR="/mnt/other_vol/openwrt/mi-singbox"
    else
        BASE_DIR="/data/other/mi-singbox"
    fi
fi

# 跨系统共享目录（bin / scripts / ui / ruleset / 共享规则与订阅列表）：
# 原厂 5.4 下若存在 /data/other_vol/openwrt/mi-singbox/etc，自动共用其中的规则、订阅、绕过列表与 ruleset，
# 仅将 env.conf / config.json / cache.db / traffic_stats.json.gz 保留在各自 BASE_DIR 中隔离。
if [ -n "${MI_SHARED_BASE_DIR:-}" ]; then
    SHARED_BASE_DIR="$MI_SHARED_BASE_DIR"
elif [ "$IS_OPENWRT_618" = "0" ] && [ -d /data/other_vol/openwrt/mi-singbox/etc ]; then
    SHARED_BASE_DIR="/data/other_vol/openwrt/mi-singbox"
else
    SHARED_BASE_DIR="$BASE_DIR"
fi
SHARED_ETC_DIR="${MI_SHARED_ETC_DIR:-$SHARED_BASE_DIR/etc}"
SHARED_DATA_DIR="${MI_SHARED_DATA_DIR:-$SHARED_BASE_DIR/data}"

# 优先读取当前系统专属的 env.conf（区分 5.4 iptables 与 6.18 ebpf 模式）
[ -f "$BASE_DIR/etc/env.conf" ] && . "$BASE_DIR/etc/env.conf"

# 直连真实 IP 时只代理这些端口。未设置才取默认值；显式留空（或 all）表示全端口
: "${COMMON_PORTS=22,80,143,194,443,465,587,853,993,995,5222,8080,8443,7531}"
if [ "$COMMON_PORTS" = "all" ]; then COMMON_PORTS=""; fi

# 兼容 gzip 压缩二进制以节省 /mnt/other_vol 闪存空间
resolve_singbox_bin() {
    plain="$BASE_DIR/bin/sing-box"
    gz="$BASE_DIR/bin/sing-box.gz"
    cache_dir="/tmp/mi-singbox-bin"
    cached="$cache_dir/sing-box"
    stamp="$cache_dir/stamp"

    if [ -x "$plain" ]; then
        echo "$plain"
        return 0
    fi
    if [ -f "$gz" ]; then
        cur_stamp="$(ls -l "$gz" 2>/dev/null || wc -c < "$gz")"
        if [ ! -x "$cached" ] || [ ! -f "$stamp" ] || [ "$(cat "$stamp" 2>/dev/null || true)" != "$cur_stamp" ]; then
            mkdir -p "$cache_dir"
            gzip -dc "$gz" > "${cached}.tmp"
            chmod +x "${cached}.tmp"
            mv -f "${cached}.tmp" "$cached"
            printf '%s\n' "$cur_stamp" > "$stamp"
        fi
        echo "$cached"
        return 0
    fi
    echo "$plain"
    return 1
}

resolve_proxy_mode() {
    want="${PROXY_MODE:-auto}"
    case "$want" in
        ebpf|nft|iptables)
            echo "$want"
            return 0
            ;;
    esac
    if [ "$IS_OPENWRT_618" = "1" ]; then
        echo "ebpf"
    elif command -v nft >/dev/null 2>&1 && nft list tables >/dev/null 2>&1; then
        echo "nft"
    else
        echo "iptables"
    fi
}
