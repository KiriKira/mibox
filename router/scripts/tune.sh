#!/bin/sh
# mi-singbox 内核网络缓冲区、eBPF JIT 与 CPU 调优脚本

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
BASE_DIR="${BASE_DIR:-$(cd "$SCRIPT_DIR/.." && pwd)}"
. "$SCRIPT_DIR/common.sh"

CPU_GOVERNOR="${CPU_GOVERNOR:-performance}"

set_sysctl() {
    key="$1"
    val="$2"
    sysctl -w "${key}=${val}" >/dev/null 2>&1 || true
}

apply_tune() {
    # 1. 解锁 8MB UDP/TCP Socket 缓冲区（适配 Hysteria2/QUIC 与高延迟 TCP）
    set_sysctl net.core.rmem_max 8388608
    set_sysctl net.core.wmem_max 8388608
    set_sysctl net.core.rmem_default 262144
    set_sysctl net.core.wmem_default 262144
    set_sysctl net.core.optmem_max 131072
    set_sysctl net.core.netdev_max_backlog 8192
    set_sysctl net.core.netdev_budget 600
    set_sysctl net.core.netdev_budget_usecs 8000
    set_sysctl net.core.somaxconn 4096

    # 2. Linux 6.18 eBPF JIT 开启（packet_rewrite / cgroup 零解释器开销）
    set_sysctl net.core.bpf_jit_enable 1
    set_sysctl net.core.bpf_jit_harden 0

    # 3. TCP 低延迟 / 抗 Bufferbloat / 长连接免慢启动 / TFO 双向开启
    set_sysctl net.ipv4.tcp_rmem "4096 262144 16777216"
    set_sysctl net.ipv4.tcp_wmem "4096 262144 16777216"
    set_sysctl net.ipv4.udp_rmem_min 16384
    set_sysctl net.ipv4.udp_wmem_min 16384
    set_sysctl net.ipv4.tcp_slow_start_after_idle 0
    set_sysctl net.ipv4.tcp_fastopen 3
    set_sysctl net.ipv4.tcp_notsent_lowat 16384
    set_sysctl net.ipv4.tcp_tw_reuse 1
    set_sysctl net.ipv4.tcp_fin_timeout 15
    set_sysctl net.ipv4.tcp_max_syn_backlog 4096
    set_sysctl net.ipv4.tcp_mtu_probing 1

    # 4. 扩容 Conntrack 表防止 BT/高并发丢包，并加快空闲 UDP/TCP 回收
    set_sysctl net.netfilter.nf_conntrack_max 65536
    set_sysctl net.netfilter.nf_conntrack_tcp_timeout_established 1800
    set_sysctl net.netfilter.nf_conntrack_udp_timeout 30
    set_sysctl net.netfilter.nf_conntrack_udp_timeout_stream 120

    # 5. CPU 调频策略（默认 performance）
    for gov in /sys/devices/system/cpu/cpu*/cpufreq/scaling_governor; do
        [ -w "$gov" ] && echo "$CPU_GOVERNOR" > "$gov" 2>/dev/null || true
    done
    if [ "$CPU_GOVERNOR" = "ondemand" ]; then
        [ -w /sys/devices/system/cpu/cpufreq/ondemand/up_threshold ] && echo 25 > /sys/devices/system/cpu/cpufreq/ondemand/up_threshold 2>/dev/null || true
    fi

    logger -t mi-singbox-tune "applied kernel tuning (governor=$CPU_GOVERNOR, bpf_jit=1, rmem_max=8MB, conntrack=65536)" 2>/dev/null || true
}

show_tune() {
    echo "=== CPU Governor & Freq ==="
    for c in 0 1 2 3; do
        g="$(cat /sys/devices/system/cpu/cpu${c}/cpufreq/scaling_governor 2>/dev/null || echo N/A)"
        f="$(cat /sys/devices/system/cpu/cpu${c}/cpufreq/scaling_cur_freq 2>/dev/null || echo 0)"
        printf "  cpu%d: %-12s %d MHz\n" "$c" "$g" "$((f / 1000))"
    done
    echo "=== Key Network & eBPF Sysctls ==="
    for k in net.core.bpf_jit_enable net.core.rmem_max net.core.wmem_max net.ipv4.tcp_fastopen net.ipv4.tcp_slow_start_after_idle net.ipv4.tcp_notsent_lowat net.netfilter.nf_conntrack_max net.netfilter.nf_conntrack_count; do
        printf "  %-38s = %s\n" "$k" "$(sysctl -n "$k" 2>/dev/null || echo N/A)"
    done
}

case "${1:-}" in
    status) show_tune ;;
    *) apply_tune ;;
esac
