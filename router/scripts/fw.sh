#!/bin/sh
# /data/other/mi-singbox/scripts/fw.sh
# 小米 BE6500 Pro (IPQ5322, Linux 5.4, iptables 1.6.2 + ipset 6.38) 高性能 O(1) 透明代理防火墙
# 优化点:
#   1. 所有保留段 + 4500+ CN IP 合并进单个 ipset mi_direct_ip (O(1) 查表，替代 10 条线性规则)
#   2. 所有绕过 MAC / IP 合并进 ipset mi_bypass_mac / mi_bypass_ip (O(1) 查表)
#   3. 自动识别本机已有 DNAT 设备（如 petbroker 192.168.31.217）并放行，绝不抢占其流量
#   4. FakeIP (198.18.0.0/15) 走独立 3 条极速直通链，跳过 mi_direct_ip 查表，且全端口拦截
#   5. UDP mangle 增加 CONNMARK 极速路径：首包分类打标，后续包 1 条规则 O(1) 直接 TPROXY/RETURN
#   6. 仅作用于 br-lan + ! --physdev-is-bridged，规避高通 ECM 桥接冲突，国内流量直走 PPE 硬件加速

set -e

BASE_DIR="/data/other/mi-singbox"
[ -f "$BASE_DIR/etc/env.conf" ] && . "$BASE_DIR/etc/env.conf"

LAN_IFACE="${LAN_IFACE:-br-lan}"
LAN_SUBNET="${LAN_SUBNET:-192.168.31.0/24}"
DNS_PORT="${DNS_PORT:-1053}"
REDIR_PORT="${REDIR_PORT:-7892}"
TPROXY_PORT="${TPROXY_PORT:-7893}"
TPROXY_MARK="${TPROXY_MARK:-0x1ed4}"
BYPASS_CMARK="${BYPASS_CMARK:-0x1ed5}"
TPROXY_TABLE="${TPROXY_TABLE:-178}"
ROUTING_MARK="${ROUTING_MARK:-0x1ed6}"
FAKEIP_CIDR="${FAKEIP_CIDR:-198.18.0.0/15}"
COMMON_PORTS="${COMMON_PORTS:-22,80,143,194,443,465,587,853,993,995,5222,8080,8443,7531}"
CN_IP_BYPASS="${CN_IP_BYPASS:-1}"

BYPASS_MAC_FILE="$BASE_DIR/etc/bypass.mac"
BYPASS_IP_FILE="$BASE_DIR/etc/bypass.ip"
VPN_BYPASS_FILE="$BASE_DIR/etc/vpn_bypass.conf"
CUSTOM_RULES_FILE="$BASE_DIR/etc/custom_rules.conf"
CN_IP_FILE="$BASE_DIR/data/cn_ip.txt"
# 放行标准 VPN (WireGuard/IPsec/OpenVPN/Tailscale)、UU STUN/TURN (3478/5349)、Cloudflare Tunnel (7844)
VPN_PORTS="500,1194,1701,1723,3478,4500,5349,7844,41641,51820"

SET_DIRECT="mi_direct_ip"
SET_BMAC="mi_bypass_mac"
SET_BIP="mi_bypass_ip"

log_msg() {
    logger -t mi-singbox-fw "$1" 2>/dev/null || true
    echo "[fw] $1"
}

load_ipsets() {
    # 1. 合并所有保留/私网地址 + CN IP 到单个 hash:net ipset (O(1) 查表)
    ipset create "$SET_DIRECT" hash:net maxelem 65536 -exist 2>/dev/null || true
    ipset flush "$SET_DIRECT" 2>/dev/null || true
    {
        for cidr in \
            0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 \
            169.254.0.0/16 172.16.0.0/12 192.168.0.0/16 \
            224.0.0.0/4 240.0.0.0/4 42.99.140.232/32; do
            echo "add $SET_DIRECT $cidr"
        done
        if [ "$CN_IP_BYPASS" = "1" ] && [ -s "$CN_IP_FILE" ]; then
            awk '/^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+/ { printf "add %s %s\n", set, $1 }' set="$SET_DIRECT" "$CN_IP_FILE"
        fi
        # 加载 vpn_bypass.conf 中的纯 IP/CIDR（VPN 网关 / 自建梯子 IP 直接内核 O(1) 绕过）
        if [ -s "$VPN_BYPASS_FILE" ]; then
            awk '{ gsub(/#.*/, ""); gsub(/[[:space:]]/, ""); if ($0 ~ /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+(\/[0-9]+)?$/) printf "add %s %s\n", set, $0 }' \
                set="$SET_DIRECT" "$VPN_BYPASS_FILE"
        fi
        # 加载 custom_rules.conf 中目标为 DIRECT 的 IP-CIDR 规则
        if [ -s "$CUSTOM_RULES_FILE" ]; then
            awk -F',' '{
                gsub(/#.*/, ""); gsub(/[[:space:]]/, "");
                t = toupper($1); v = $2; out = $3;
                if ((t == "IP-CIDR" || t == "IP") && (out == "DIRECT" || out == "🎯全球直连") && v ~ /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+(\/[0-9]+)?$/) {
                    printf "add %s %s\n", set, v
                }
            }' set="$SET_DIRECT" "$CUSTOM_RULES_FILE"
        fi
    } | ipset restore -! 2>/dev/null

    # 2. 绕过 MAC 集合 (O(1) hash:mac)
    ipset create "$SET_BMAC" hash:mac maxelem 1024 -exist 2>/dev/null || true
    ipset flush "$SET_BMAC" 2>/dev/null || true
    if [ -s "$BYPASS_MAC_FILE" ]; then
        awk '{ gsub(/#.*/, ""); gsub(/[[:space:]]/, ""); if ($0 ~ /^([0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}$/) printf "add %s %s\n", set, toupper($0) }' \
            set="$SET_BMAC" "$BYPASS_MAC_FILE" | ipset restore -! 2>/dev/null || true
    fi

    # 3. 绕过 IP 集合 (O(1) hash:ip) + 自动保护已有本地 DNAT 设备（如 petbroker）
    ipset create "$SET_BIP" hash:ip maxelem 1024 -exist 2>/dev/null || true
    ipset flush "$SET_BIP" 2>/dev/null || true
    {
        if [ -s "$BYPASS_IP_FILE" ]; then
            awk '{ gsub(/#.*/, ""); gsub(/[[:space:]]/, ""); if ($0 ~ /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/) printf "add %s %s\n", set, $0 }' \
                set="$SET_BIP" "$BYPASS_IP_FILE"
        fi
        # 自动探测 nat PREROUTING 中已存在的单机 DNAT 源 IP（如 petbroker 的 192.168.31.217），避免劫持
        iptables -t nat -S PREROUTING 2>/dev/null | awk '
            /-j DNAT/ {
                for (i=1; i<=NF; i++) {
                    if ($i == "-s" && i < NF) {
                        ip = $(i+1); sub(/\/32$/, "", ip)
                        if (ip ~ /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/) printf "add %s %s\n", set, ip
                    }
                }
            }' set="$SET_BIP"
    } | ipset restore -! 2>/dev/null || true
}

# 将 COMMON_PORTS 按 15 个一组拆成 multiport 跳转规则
attach_port_jumps() {
    table="$1"
    proto="$2"
    target_chain="$3"
    extra_match="$4"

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
    iptables -t nat -S PREROUTING 2>/dev/null | grep -E 'mi_sb_' | while IFS= read -r rule; do
        # shellcheck disable=SC2086
        iptables -t nat $(echo "$rule" | sed 's/^-A /-D /') 2>/dev/null || true
    done
    for c in mi_sb_dns mi_sb_tcp mi_sb_tcp_fake; do
        iptables -t nat -F "$c" 2>/dev/null || true
        iptables -t nat -X "$c" 2>/dev/null || true
    done
    if command -v ip6tables >/dev/null 2>&1; then
        ip6tables -t nat -S PREROUTING 2>/dev/null | grep -E 'mi_sb_' | while IFS= read -r rule; do
            # shellcheck disable=SC2086
            ip6tables -t nat $(echo "$rule" | sed 's/^-A /-D /') 2>/dev/null || true
        done
        ip6tables -t nat -F mi_sb_dns6 2>/dev/null || true
        ip6tables -t nat -X mi_sb_dns6 2>/dev/null || true
    fi

    iptables -t mangle -S PREROUTING 2>/dev/null | grep -E 'mi_sb_' | while IFS= read -r rule; do
        # shellcheck disable=SC2086
        iptables -t mangle $(echo "$rule" | sed 's/^-A /-D /') 2>/dev/null || true
    done
    for c in mi_sb_udp mi_sb_udp_fake; do
        iptables -t mangle -F "$c" 2>/dev/null || true
        iptables -t mangle -X "$c" 2>/dev/null || true
    done

    while ip rule del fwmark "$TPROXY_MARK" lookup "$TPROXY_TABLE" 2>/dev/null; do :; done
    while ip rule del fwmark "$TPROXY_MARK" lookup 100 2>/dev/null; do :; done
    ip route flush table "$TPROXY_TABLE" 2>/dev/null || true
}

fw_start() {
    fw_stop
    load_ipsets

    # -------- 1. DNS 劫持 (br-lan 53 -> 1053, O(1) 绕过检查) --------
    iptables -t nat -N mi_sb_dns
    iptables -t nat -A mi_sb_dns -m mark --mark "$ROUTING_MARK" -j RETURN
    iptables -t nat -A mi_sb_dns -m set --match-set "$SET_BMAC" src -j RETURN
    iptables -t nat -A mi_sb_dns -m set --match-set "$SET_BIP" src -j RETURN
    iptables -t nat -A mi_sb_dns -s "$LAN_SUBNET" -p udp -j REDIRECT --to-ports "$DNS_PORT"
    iptables -t nat -A mi_sb_dns -s "$LAN_SUBNET" -p tcp -j REDIRECT --to-ports "$DNS_PORT"

    iptables -t nat -I PREROUTING 1 -i "$LAN_IFACE" -p udp --dport 53 -j mi_sb_dns
    iptables -t nat -I PREROUTING 2 -i "$LAN_IFACE" -p tcp --dport 53 -j mi_sb_dns

    # -------- 1b. IPv6 DNS 劫持 (br-lan IPv6 53 -> 1053，防止 RDNSS/DHCPv6/外部 v6 DNS 绕过) --------
    DNS6_ACTIVE=0
    if command -v ip6tables >/dev/null 2>&1 && ip6tables -t nat -L PREROUTING >/dev/null 2>&1; then
        ip6tables -t nat -N mi_sb_dns6
        ip6tables -t nat -A mi_sb_dns6 -m mark --mark "$ROUTING_MARK" -j RETURN
        ip6tables -t nat -A mi_sb_dns6 -m set --match-set "$SET_BMAC" src -j RETURN
        ip6tables -t nat -A mi_sb_dns6 -p udp -j REDIRECT --to-ports "$DNS_PORT"
        ip6tables -t nat -A mi_sb_dns6 -p tcp -j REDIRECT --to-ports "$DNS_PORT"

        ip6tables -t nat -I PREROUTING 1 -i "$LAN_IFACE" -p udp --dport 53 -j mi_sb_dns6
        ip6tables -t nat -I PREROUTING 2 -i "$LAN_IFACE" -p tcp --dport 53 -j mi_sb_dns6
        DNS6_ACTIVE=1
    fi

    # -------- 2. TCP FakeIP 极速直通链（礼让 UU 等插件已打标流量 + 绕过白名单） --------
    iptables -t nat -N mi_sb_tcp_fake
    iptables -t nat -A mi_sb_tcp_fake -m mark ! --mark 0x0 -j RETURN
    iptables -t nat -A mi_sb_tcp_fake -m set --match-set "$SET_BMAC" src -j RETURN
    iptables -t nat -A mi_sb_tcp_fake -m set --match-set "$SET_BIP" src -j RETURN
    iptables -t nat -A mi_sb_tcp_fake -s "$LAN_SUBNET" -p tcp -j REDIRECT --to-ports "$REDIR_PORT"

    # -------- 3. TCP 普通流量链（O(1) 查表 + 礼让 UU 已打标流量 + 放行 VPN/TURN/CF Tunnel 端口） --------
    iptables -t nat -N mi_sb_tcp
    iptables -t nat -A mi_sb_tcp -m mark ! --mark 0x0 -j RETURN
    iptables -t nat -A mi_sb_tcp -p tcp -m multiport --dports "$VPN_PORTS" -j RETURN
    iptables -t nat -A mi_sb_tcp -m set --match-set "$SET_DIRECT" dst -j RETURN
    iptables -t nat -A mi_sb_tcp -m set --match-set "$SET_BMAC" src -j RETURN
    iptables -t nat -A mi_sb_tcp -m set --match-set "$SET_BIP" src -j RETURN
    iptables -t nat -A mi_sb_tcp -s "$LAN_SUBNET" -p tcp -j REDIRECT --to-ports "$REDIR_PORT"

    iptables -t nat -A PREROUTING -i "$LAN_IFACE" -d "$FAKEIP_CIDR" -p tcp -j mi_sb_tcp_fake
    attach_port_jumps nat tcp mi_sb_tcp ""

    # -------- 4. UDP TPROXY + CONNMARK O(1) 极速路径（独立 table 178 + 礼让 UU 插件 fwmark） --------
    ip rule add pref 20000 fwmark "$TPROXY_MARK" lookup "$TPROXY_TABLE"
    ip route replace local 0.0.0.0/0 dev lo table "$TPROXY_TABLE"

    PHYSDEV_MATCH=""
    if iptables -t mangle -m physdev -h >/dev/null 2>&1; then
        PHYSDEV_MATCH="-m physdev ! --physdev-is-bridged"
    fi

    # 4a. UDP FakeIP 极速链（全端口，先礼让非零 mark）
    iptables -t mangle -N mi_sb_udp_fake
    iptables -t mangle -A mi_sb_udp_fake -m mark ! --mark 0x0 -j RETURN
    iptables -t mangle -A mi_sb_udp_fake -m connmark --mark "$TPROXY_MARK" -p udp -j TPROXY --on-port "$TPROXY_PORT" --tproxy-mark "$TPROXY_MARK/$TPROXY_MARK"
    iptables -t mangle -A mi_sb_udp_fake -m connmark --mark "$BYPASS_CMARK" -j RETURN
    iptables -t mangle -A mi_sb_udp_fake -m set --match-set "$SET_BMAC" src -j CONNMARK --set-mark "$BYPASS_CMARK"
    iptables -t mangle -A mi_sb_udp_fake -m set --match-set "$SET_BIP" src -j CONNMARK --set-mark "$BYPASS_CMARK"
    iptables -t mangle -A mi_sb_udp_fake -m connmark --mark "$BYPASS_CMARK" -j RETURN
    iptables -t mangle -A mi_sb_udp_fake -s "$LAN_SUBNET" -p udp -j CONNMARK --set-mark "$TPROXY_MARK"
    iptables -t mangle -A mi_sb_udp_fake -s "$LAN_SUBNET" -p udp -j TPROXY --on-port "$TPROXY_PORT" --tproxy-mark "$TPROXY_MARK/$TPROXY_MARK"

    # 4b. UDP 常用端口链（先礼让 UU 插件/防回环非零 mark，再 CONNMARK 极速直通，放行 VPN/TURN/CF Tunnel 端口）
    iptables -t mangle -N mi_sb_udp
    iptables -t mangle -A mi_sb_udp -m mark ! --mark 0x0 -j RETURN
    iptables -t mangle -A mi_sb_udp -m connmark --mark "$TPROXY_MARK" -p udp -j TPROXY --on-port "$TPROXY_PORT" --tproxy-mark "$TPROXY_MARK/$TPROXY_MARK"
    iptables -t mangle -A mi_sb_udp -m connmark --mark "$BYPASS_CMARK" -j RETURN
    iptables -t mangle -A mi_sb_udp -p udp --dport 53 -j RETURN
    iptables -t mangle -A mi_sb_udp -p udp -m multiport --dports "$VPN_PORTS" -j CONNMARK --set-mark "$BYPASS_CMARK"
    iptables -t mangle -A mi_sb_udp -m set --match-set "$SET_DIRECT" dst -j CONNMARK --set-mark "$BYPASS_CMARK"
    iptables -t mangle -A mi_sb_udp -m set --match-set "$SET_BMAC" src -j CONNMARK --set-mark "$BYPASS_CMARK"
    iptables -t mangle -A mi_sb_udp -m set --match-set "$SET_BIP" src -j CONNMARK --set-mark "$BYPASS_CMARK"
    iptables -t mangle -A mi_sb_udp -m connmark --mark "$BYPASS_CMARK" -j RETURN
    iptables -t mangle -A mi_sb_udp -s "$LAN_SUBNET" -p udp -j CONNMARK --set-mark "$TPROXY_MARK"
    iptables -t mangle -A mi_sb_udp -s "$LAN_SUBNET" -p udp -j TPROXY --on-port "$TPROXY_PORT" --tproxy-mark "$TPROXY_MARK/$TPROXY_MARK"

    # shellcheck disable=SC2086
    iptables -t mangle -A PREROUTING -i "$LAN_IFACE" $PHYSDEV_MATCH -d "$FAKEIP_CIDR" -p udp -j mi_sb_udp_fake
    attach_port_jumps mangle udp mi_sb_udp "$PHYSDEV_MATCH"

    log_msg "O(1) ipset+CONNMARK firewall active (TCP:$REDIR_PORT UDP:$TPROXY_PORT DNS:$DNS_PORT DNS6:$DNS6_ACTIVE CN_BYPASS=$CN_IP_BYPASS)"
}

fw_status() {
    echo "=== NAT PREROUTING (mi_sb) ==="
    iptables -t nat -S PREROUTING | grep -E 'mi_sb_' || echo "(none)"
    echo "=== IP6 NAT PREROUTING (mi_sb) ==="
    ip6tables -t nat -S PREROUTING 2>/dev/null | grep -E 'mi_sb_' || echo "(none)"
    echo "=== MANGLE PREROUTING (mi_sb) ==="
    iptables -t mangle -S PREROUTING | grep -E 'mi_sb_' || echo "(none)"
    echo "=== IPSETS (O(1) hash tables) ==="
    for s in "$SET_DIRECT" "$SET_BMAC" "$SET_BIP"; do
        cnt="$(ipset list "$s" -t 2>/dev/null | awk '/Number of entries:/ {print $4}')"
        printf "  %-16s entries: %s\n" "$s" "${cnt:-N/A}"
    done
    echo "=== IP RULE / TABLE $TPROXY_TABLE ==="
    ip rule show | grep -E "$TPROXY_MARK|lookup $TPROXY_TABLE" || echo "(none)"
    ip route show table "$TPROXY_TABLE" 2>/dev/null || echo "(empty)"
}

case "$1" in
    start) fw_start ;;
    stop) fw_stop && log_msg "firewall rules cleared" ;;
    restart) fw_start ;;
    status) fw_status ;;
    *) echo "Usage: $0 {start|stop|restart|status}" >&2; exit 1 ;;
esac
