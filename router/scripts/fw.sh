#!/bin/sh
# /data/other/mi-singbox/scripts/fw.sh
# 小米 BE6500 Pro (IPQ5322, Linux 5.4, iptables 1.6.2 + ipset 6.38) 透明代理防火墙
# 模式: TCP REDIRECT (:7892) + UDP TPROXY (:7893) + DNS Hijack (:1053)
# 特点:
#   - 仅拦截 br-lan，完全不动 br-miot 和 petbroker
#   - FakeIP (198.18.0.0/15) 全端口拦截，保证域名访问任意非标端口都正常代理
#   - 其余直连 IP 按 COMMON_PORTS 过滤，BT/PT/P2P 随机高端口直接绕过走高通 PPE 硬件加速
#   - 国内 IP 通过 ipset mi_cn_ip 放行，继续享受高通 PPE/ECM 硬件转发加速
#   - mangle PREROUTING 增加 ! --physdev-is-bridged 规避 QCA bridge-nf-call-iptables 冲突

set -e

BASE_DIR="/data/other/mi-singbox"
[ -f "$BASE_DIR/etc/env.conf" ] && . "$BASE_DIR/etc/env.conf"

LAN_IFACE="${LAN_IFACE:-br-lan}"
LAN_SUBNET="${LAN_SUBNET:-192.168.31.0/24}"
DNS_PORT="${DNS_PORT:-1053}"
REDIR_PORT="${REDIR_PORT:-7892}"
TPROXY_PORT="${TPROXY_PORT:-7893}"
TPROXY_MARK="${TPROXY_MARK:-0x1ed4}"
TPROXY_TABLE="${TPROXY_TABLE:-100}"
ROUTING_MARK="${ROUTING_MARK:-0x1ed6}"
FAKEIP_CIDR="${FAKEIP_CIDR:-198.18.0.0/15}"
COMMON_PORTS="${COMMON_PORTS:-22,80,143,194,443,465,587,853,993,995,5222,8080,8443,7531}"
CN_IP_BYPASS="${CN_IP_BYPASS:-1}"

BYPASS_MAC_FILE="$BASE_DIR/etc/bypass.mac"
BYPASS_IP_FILE="$BASE_DIR/etc/bypass.ip"
CN_IP_FILE="$BASE_DIR/data/cn_ip.txt"
IPSET_CN="mi_cn_ip"

log_msg() {
    logger -t mi-singbox-fw "$1" 2>/dev/null || true
    echo "[fw] $1"
}

load_cn_ipset() {
    [ "$CN_IP_BYPASS" = "1" ] || return 0
    [ -s "$CN_IP_FILE" ] || { log_msg "cn_ip.txt missing, skipping cn_ip ipset"; return 0; }
    ipset create "$IPSET_CN" hash:net maxelem 65536 -exist 2>/dev/null || true
    ipset flush "$IPSET_CN" 2>/dev/null || true
    awk '/^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+/ { printf "add %s %s\n", set, $1 }' set="$IPSET_CN" "$CN_IP_FILE" | ipset restore -! 2>/dev/null
}

add_bypass_rules() {
    table="$1"
    chain="$2"
    if [ -s "$BYPASS_MAC_FILE" ]; then
        while IFS= read -r mac || [ -n "$mac" ]; do
            mac="$(echo "$mac" | sed 's/#.*//; s/[[:space:]]//g' | tr 'a-f' 'A-F')"
            [ -n "$mac" ] || continue
            iptables -t "$table" -A "$chain" -m mac --mac-source "$mac" -j RETURN
        done < "$BYPASS_MAC_FILE"
    fi
    if [ -s "$BYPASS_IP_FILE" ]; then
        while IFS= read -r ip || [ -n "$ip" ]; do
            ip="$(echo "$ip" | sed 's/#.*//; s/[[:space:]]//g')"
            [ -n "$ip" ] || continue
            iptables -t "$table" -A "$chain" -s "$ip" -j RETURN
        done < "$BYPASS_IP_FILE"
    fi
}

add_reserved_return() {
    table="$1"
    chain="$2"
    iptables -t "$table" -A "$chain" -m mark --mark "$ROUTING_MARK" -j RETURN
    for cidr in \
        0.0.0.0/8 \
        10.0.0.0/8 \
        100.64.0.0/10 \
        127.0.0.0/8 \
        169.254.0.0/16 \
        172.16.0.0/12 \
        192.168.0.0/16 \
        224.0.0.0/4 \
        240.0.0.0/4; do
        iptables -t "$table" -A "$chain" -d "$cidr" -j RETURN
    done
    if [ "$CN_IP_BYPASS" = "1" ] && ipset list "$IPSET_CN" >/dev/null 2>&1; then
        iptables -t "$table" -A "$chain" -m set --match-set "$IPSET_CN" dst -j RETURN
    fi
}

# 将多端口按 15 个一组拆成 multiport 规则（iptables 限制单条最多 15 端口）
attach_port_jumps() {
    table="$1"
    proto="$2"
    target_chain="$3"
    extra_match="$4"

    # 1. FakeIP 网段全端口拦截（确保域名访问非标端口也能代理）
    # shellcheck disable=SC2086
    iptables -t "$table" -A PREROUTING -i "$LAN_IFACE" $extra_match -d "$FAKEIP_CIDR" -p "$proto" -j "$target_chain"

    # 2. 其余流量：若配置了 COMMON_PORTS 则仅拦截常用端口（放行 BT/P2P 高端口）
    if [ -z "$COMMON_PORTS" ]; then
        # shellcheck disable=SC2086
        iptables -t "$table" -A PREROUTING -i "$LAN_IFACE" $extra_match -p "$proto" -j "$target_chain"
        return 0
    fi

    chunk=""
    count=0
    OLD_IFS="$IFS"
    IFS=','
    for p in $COMMON_PORTS; do
        p="$(echo "$p" | tr -d '[:space:]')"
        [ -n "$p" ] || continue
        if [ -z "$chunk" ]; then chunk="$p"; else chunk="$chunk,$p"; fi
        count=$((count + 1))
        if [ "$count" -ge 15 ]; then
            # shellcheck disable=SC2086
            iptables -t "$table" -A PREROUTING -i "$LAN_IFACE" $extra_match -p "$proto" -m multiport --dports "$chunk" -j "$target_chain"
            chunk=""
            count=0
        fi
    done
    IFS="$OLD_IFS"
    if [ -n "$chunk" ]; then
        # shellcheck disable=SC2086
        iptables -t "$table" -A PREROUTING -i "$LAN_IFACE" $extra_match -p "$proto" -m multiport --dports "$chunk" -j "$target_chain"
    fi
}

fw_stop() {
    # 清理 nat 跳转与自定义链
    iptables -t nat -S PREROUTING 2>/dev/null | grep -E 'mi_sb_(dns|tcp)' | while IFS= read -r rule; do
        # shellcheck disable=SC2086
        iptables -t nat $(echo "$rule" | sed 's/^-A /-D /') 2>/dev/null || true
    done
    for c in mi_sb_dns mi_sb_tcp; do
        iptables -t nat -F "$c" 2>/dev/null || true
        iptables -t nat -X "$c" 2>/dev/null || true
    done

    # 清理 mangle 跳转与自定义链
    iptables -t mangle -S PREROUTING 2>/dev/null | grep -E 'mi_sb_udp' | while IFS= read -r rule; do
        # shellcheck disable=SC2086
        iptables -t mangle $(echo "$rule" | sed 's/^-A /-D /') 2>/dev/null || true
    done
    iptables -t mangle -F mi_sb_udp 2>/dev/null || true
    iptables -t mangle -X mi_sb_udp 2>/dev/null || true

    # 清理 UDP TPROXY 策略路由
    while ip rule del fwmark "$TPROXY_MARK" lookup "$TPROXY_TABLE" 2>/dev/null; do :; done
    ip route flush table "$TPROXY_TABLE" 2>/dev/null || true
}

fw_start() {
    fw_stop
    load_cn_ipset

    # -------- 1. DNS 劫持 (br-lan 53 -> 1053) --------
    iptables -t nat -N mi_sb_dns
    iptables -t nat -A mi_sb_dns -m mark --mark "$ROUTING_MARK" -j RETURN
    add_bypass_rules nat mi_sb_dns
    iptables -t nat -A mi_sb_dns -s "$LAN_SUBNET" -p udp -j REDIRECT --to-ports "$DNS_PORT"
    iptables -t nat -A mi_sb_dns -s "$LAN_SUBNET" -p tcp -j REDIRECT --to-ports "$DNS_PORT"

    iptables -t nat -I PREROUTING 1 -i "$LAN_IFACE" -p udp --dport 53 -j mi_sb_dns
    iptables -t nat -I PREROUTING 2 -i "$LAN_IFACE" -p tcp --dport 53 -j mi_sb_dns

    # -------- 2. TCP 透明代理 (REDIRECT -> 7892) --------
    iptables -t nat -N mi_sb_tcp
    iptables -t nat -A mi_sb_tcp -p tcp --dport 53 -j RETURN
    add_reserved_return nat mi_sb_tcp
    add_bypass_rules nat mi_sb_tcp
    iptables -t nat -A mi_sb_tcp -s "$LAN_SUBNET" -p tcp -j REDIRECT --to-ports "$REDIR_PORT"

    attach_port_jumps nat tcp mi_sb_tcp ""

    # -------- 3. UDP 透明代理 (TPROXY -> 7893) --------
    ip rule add fwmark "$TPROXY_MARK" lookup "$TPROXY_TABLE"
    ip route replace local 0.0.0.0/0 dev lo table "$TPROXY_TABLE"

    iptables -t mangle -N mi_sb_udp
    iptables -t mangle -A mi_sb_udp -p udp --dport 53 -j RETURN
    add_reserved_return mangle mi_sb_udp
    add_bypass_rules mangle mi_sb_udp
    iptables -t mangle -A mi_sb_udp -s "$LAN_SUBNET" -p udp -j TPROXY --on-port "$TPROXY_PORT" --tproxy-mark "$TPROXY_MARK/$TPROXY_MARK"

    # 规避高通 ECM bridge-nf-call-iptables=1 干扰二层桥接流量
    PHYSDEV_MATCH=""
    if iptables -t mangle -m physdev -h >/dev/null 2>&1; then
        PHYSDEV_MATCH="-m physdev ! --physdev-is-bridged"
    fi
    attach_port_jumps mangle udp mi_sb_udp "$PHYSDEV_MATCH"

    log_msg "firewall rules applied (TCP REDIRECT:$REDIR_PORT, UDP TPROXY:$TPROXY_PORT, DNS:$DNS_PORT, CN_BYPASS=$CN_IP_BYPASS)"
}

fw_status() {
    echo "=== NAT PREROUTING (mi_sb) ==="
    iptables -t nat -S PREROUTING | grep -E 'mi_sb_' || echo "(none)"
    echo "=== MANGLE PREROUTING (mi_sb) ==="
    iptables -t mangle -S PREROUTING | grep -E 'mi_sb_' || echo "(none)"
    echo "=== IP RULE / TABLE $TPROXY_TABLE ==="
    ip rule show | grep -E "$TPROXY_MARK|lookup $TPROXY_TABLE" || echo "(none)"
    ip route show table "$TPROXY_TABLE" 2>/dev/null || echo "(empty)"
    echo "=== IPSET $IPSET_CN ==="
    ipset list "$IPSET_CN" -t 2>/dev/null | grep -E 'Name:|Number of entries:' || echo "(not loaded)"
}

case "$1" in
    start) fw_start ;;
    stop) fw_stop && log_msg "firewall rules cleared" ;;
    restart) fw_start ;;
    status) fw_status ;;
    *) echo "Usage: $0 {start|stop|restart|status}" >&2; exit 1 ;;
esac
