#!/bin/sh
# mi-singbox 统一防火墙/数据面控制脚本
# 支持三种模式：
#   - ebpf     (Linux 6.18 OpenWrt：由 sing-box eBPF shared inbound 接管 TC/Cgroup，仅做共存清理与状态探针)
#   - nft      (Linux 6.18 OpenWrt：独立 table inet mi_singbox 与 firewall4 inet fw4 并存，零污染)
#   - iptables (原厂 Linux 5.4：iptables 1.6.2 + ipset 6.38 + CONNMARK)

set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
. "$SCRIPT_DIR/common.sh"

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
EBPF_DATA_PLANE="${EBPF_DATA_PLANE:-packet_rewrite}"

BYPASS_MAC_FILE="$SHARED_ETC_DIR/bypass.mac"
BYPASS_IP_FILE="$SHARED_ETC_DIR/bypass.ip"
VPN_BYPASS_FILE="$SHARED_ETC_DIR/vpn_bypass.conf"
CUSTOM_RULES_FILE="$SHARED_ETC_DIR/custom_rules.conf"
CN_IP_FILE="$SHARED_DATA_DIR/cn_ip.txt"
# 放行标准 VPN (WireGuard/IPsec/OpenVPN/Tailscale/ZeroTier)、UU STUN/TURN (3478/5349)、Cloudflare Tunnel (7844)
VPN_PORTS="500,1194,1701,1723,3478,4500,5349,7844,9993,41641,51820"

SET_DIRECT="mi_direct_ip"
SET_BMAC="mi_bypass_mac"
SET_BIP="mi_bypass_ip"

MODE="$(resolve_proxy_mode)"
if [ -z "${IPV6_PROXY:-}" ]; then
    if [ "$MODE" = "ebpf" ]; then IPV6_PROXY=1; else IPV6_PROXY=0; fi
fi

log_msg() {
    logger -t mi-singbox-fw "$1" 2>/dev/null || true
    echo "[fw] $1"
}

emit_direct_cidrs() {
    for cidr in \
        0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 \
        169.254.0.0/16 172.16.0.0/12 192.168.0.0/16 \
        224.0.0.0/4 240.0.0.0/4 42.99.140.232/32; do
        echo "$cidr"
    done
    if [ "$CN_IP_BYPASS" = "1" ] && [ -s "$CN_IP_FILE" ]; then
        awk '/^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+/ { print $1 }' "$CN_IP_FILE"
    fi
    if [ -s "$VPN_BYPASS_FILE" ]; then
        awk '{ gsub(/#.*/, ""); gsub(/[[:space:]]/, ""); if ($0 ~ /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+(\/[0-9]+)?$/) print $0 }' "$VPN_BYPASS_FILE"
    fi
    if [ -s "$CUSTOM_RULES_FILE" ]; then
        awk -F',' '{
            gsub(/#.*/, ""); gsub(/[[:space:]]/, "");
            t = toupper($1); v = $2; out = $3;
            if ((t == "IP-CIDR" || t == "IP") && (out == "DIRECT" || out == "🎯全球直连") && v ~ /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+(\/[0-9]+)?$/) {
                print v
            }
        }' "$CUSTOM_RULES_FILE"
    fi
}

emit_bypass_macs() {
    [ -s "$BYPASS_MAC_FILE" ] || return 0
    awk '{ gsub(/#.*/, ""); gsub(/[[:space:]]/, ""); if ($0 ~ /^([0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}$/) print tolower($0) }' "$BYPASS_MAC_FILE"
}

emit_bypass_ips() {
    if [ -s "$BYPASS_IP_FILE" ]; then
        awk '{ gsub(/#.*/, ""); gsub(/[[:space:]]/, ""); if ($0 ~ /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/) print $0 }' "$BYPASS_IP_FILE"
    fi
    if command -v iptables >/dev/null 2>&1; then
        iptables -t nat -S PREROUTING 2>/dev/null | awk '
            /-j DNAT/ {
                for (i=1; i<=NF; i++) {
                    if ($i == "-s" && i < NF) {
                        ip = $(i+1); sub(/\/32$/, "", ip)
                        if (ip ~ /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/) print ip
                    }
                }
            }'
    fi
}

# ==================== 共享清理（never flush fw4!） ====================

cleanup_iptables_rules() {
    command -v iptables >/dev/null 2>&1 || return 0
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
}

cleanup_nft_table() {
    if command -v nft >/dev/null 2>&1; then
        nft delete table inet mi_singbox 2>/dev/null || true
    fi
}

cleanup_policy_routes() {
    while ip rule del fwmark "$TPROXY_MARK" lookup "$TPROXY_TABLE" 2>/dev/null; do :; done
    while ip rule del fwmark "$TPROXY_MARK" lookup 100 2>/dev/null; do :; done
    ip route flush table "$TPROXY_TABLE" 2>/dev/null || true
}

fw_stop() {
    cleanup_iptables_rules
    cleanup_nft_table
    cleanup_policy_routes

    # 仅在 sing-box 已停止时清理残留的 eBPF TC clsact 钩子（切勿误删运行中的 hook！）
    if [ "$MODE" = "ebpf" ] && ! pidof sing-box >/dev/null 2>&1; then
        if command -v tc >/dev/null 2>&1; then
            tc qdisc del dev "$LAN_IFACE" clsact 2>/dev/null || true
        fi
        # 内核正常退出会自行还原；被 SIGKILL / OOM 杀掉时会残留为 1
        echo 0 2>/dev/null > "/proc/sys/net/ipv4/conf/$LAN_IFACE/route_localnet" || true
    fi
}

# ==================== 模式 1: eBPF (Linux 6.18) ====================

fw_start_ebpf() {
    # 清理可能遗留的 nft/iptables/tproxy 规则（绝不删除运行中的 clsact/tcx hook！）
    cleanup_iptables_rules
    cleanup_nft_table
    cleanup_policy_routes

    sysctl -w net.ipv4.ip_forward=1 >/dev/null 2>&1 || true
    sysctl -w net.core.bpf_jit_enable=1 >/dev/null 2>&1 || true
    log_msg "eBPF data plane active on $LAN_IFACE ($EBPF_DATA_PLANE, ipv6=$IPV6_PROXY); netfilter rules clean"
}

fw_status_ebpf() {
    BIN="$(resolve_singbox_bin 2>/dev/null || true)"
    echo "=== Proxy Mode: eBPF ($EBPF_DATA_PLANE on $LAN_IFACE) ==="
    if [ -x "$BIN" ]; then
        IPV6_FLAG="--ipv6=false"
        [ "$IPV6_PROXY" = "1" ] && IPV6_FLAG="--ipv6=true"
        "$BIN" ebpf-status --mode shared --shared-data-plane "$EBPF_DATA_PLANE" --interface "$LAN_IFACE" "$IPV6_FLAG" --json 2>&1 || true
    fi
    if command -v bpftool >/dev/null 2>&1; then
        echo "=== bpftool net ==="
        bpftool net show 2>&1 || true
    fi
    if command -v tc >/dev/null 2>&1; then
        echo "=== tc filters ($LAN_IFACE) ==="
        tc filter show dev "$LAN_IFACE" ingress 2>&1 || true
        tc filter show dev "$LAN_IFACE" egress 2>&1 || true
    fi
}

# ==================== 模式 2: nftables (table inet mi_singbox) ====================

build_nft_set_elements() {
    awk '{ if (NR > 1) printf ", "; printf "%s", $0 }'
}

fw_start_nft() {
    command -v nft >/dev/null 2>&1 || { log_msg "ERROR: nft binary missing"; return 1; }
    fw_stop

    DIRECT_ELEMS="$(emit_direct_cidrs | sort -u | build_nft_set_elements)"
    BMAC_ELEMS="$(emit_bypass_macs | sort -u | build_nft_set_elements)"
    BIP_ELEMS="$(emit_bypass_ips | sort -u | build_nft_set_elements)"

    if [ -n "$COMMON_PORTS" ]; then
        TCP_PORT_RULE="iifname \"$LAN_IFACE\" tcp dport { $COMMON_PORTS } redirect to :$REDIR_PORT"
        UDP_PORT_MATCH="udp dport { $COMMON_PORTS }"
    else
        TCP_PORT_RULE="iifname \"$LAN_IFACE\" tcp dport 1-65535 redirect to :$REDIR_PORT"
        UDP_PORT_MATCH="meta l4proto udp"
    fi

    ip rule add pref 20000 fwmark "$TPROXY_MARK" lookup "$TPROXY_TABLE"
    ip route replace local 0.0.0.0/0 dev lo table "$TPROXY_TABLE"

    {
        echo "table inet mi_singbox {"
        echo "    set direct_ip {"
        echo "        type ipv4_addr"
        echo "        flags interval"
        echo "        auto-merge"
        [ -n "$DIRECT_ELEMS" ] && echo "        elements = { $DIRECT_ELEMS }"
        echo "    }"
        echo "    set bypass_mac {"
        echo "        type ether_addr"
        [ -n "$BMAC_ELEMS" ] && echo "        elements = { $BMAC_ELEMS }"
        echo "    }"
        echo "    set bypass_ip {"
        echo "        type ipv4_addr"
        [ -n "$BIP_ELEMS" ] && echo "        elements = { $BIP_ELEMS }"
        echo "    }"
        echo "    chain prerouting_nat {"
        echo "        type nat hook prerouting priority dstnat - 10; policy accept;"
        echo "        iifname != \"$LAN_IFACE\" return"
        echo "        meta mark $ROUTING_MARK return"
        echo "        ether saddr @bypass_mac return"
        echo "        ip saddr @bypass_ip return"
        echo "        udp dport 53 redirect to :$DNS_PORT"
        echo "        tcp dport 53 redirect to :$DNS_PORT"
        echo "        meta mark != 0x0 return"
        echo "        ip daddr $FAKEIP_CIDR tcp dport 1-65535 redirect to :$REDIR_PORT"
        echo "        tcp dport { $VPN_PORTS } return"
        echo "        ip daddr @direct_ip return"
        echo "        $TCP_PORT_RULE"
        echo "    }"
        echo "    chain prerouting_mangle {"
        echo "        type filter hook prerouting priority mangle; policy accept;"
        echo "        iifname != \"$LAN_IFACE\" return"
        echo "        meta l4proto != udp return"
        echo "        meta mark != 0x0 return"
        echo "        udp dport 53 return"
        echo "        ct mark $TPROXY_MARK tproxy ip to :$TPROXY_PORT meta mark set $TPROXY_MARK accept"
        echo "        ct mark $BYPASS_CMARK return"
        echo "        ether saddr @bypass_mac ct mark set $BYPASS_CMARK return"
        echo "        ip saddr @bypass_ip ct mark set $BYPASS_CMARK return"
        echo "        ip daddr $FAKEIP_CIDR ip saddr $LAN_SUBNET ct mark set $TPROXY_MARK tproxy ip to :$TPROXY_PORT meta mark set $TPROXY_MARK accept"
        echo "        udp dport { $VPN_PORTS } ct mark set $BYPASS_CMARK return"
        echo "        ip daddr @direct_ip ct mark set $BYPASS_CMARK return"
        echo "        $UDP_PORT_MATCH ip saddr $LAN_SUBNET ct mark set $TPROXY_MARK tproxy ip to :$TPROXY_PORT meta mark set $TPROXY_MARK accept"
        echo "    }"
        echo "}"
    } | nft -f -

    log_msg "nftables table inet mi_singbox active (TCP:$REDIR_PORT UDP:$TPROXY_PORT DNS:$DNS_PORT)"
}

fw_status_nft() {
    echo "=== Proxy Mode: nftables (table inet mi_singbox) ==="
    nft list table inet mi_singbox 2>&1 || echo "(not loaded)"
    echo "=== IP RULE / TABLE $TPROXY_TABLE ==="
    ip rule show | grep -E "$TPROXY_MARK|lookup $TPROXY_TABLE" || echo "(none)"
    ip route show table "$TPROXY_TABLE" 2>/dev/null || echo "(empty)"
}

# ==================== 模式 3: iptables + ipset (原厂 Linux 5.4) ====================

load_ipsets() {
    ipset create "$SET_DIRECT" hash:net maxelem 65536 -exist 2>/dev/null || true
    ipset flush "$SET_DIRECT" 2>/dev/null || true
    emit_direct_cidrs | awk -v set="$SET_DIRECT" '{ printf "add %s %s\n", set, $0 }' | ipset restore -! 2>/dev/null

    ipset create "$SET_BMAC" hash:mac maxelem 1024 -exist 2>/dev/null || true
    ipset flush "$SET_BMAC" 2>/dev/null || true
    emit_bypass_macs | awk -v set="$SET_BMAC" '{ printf "add %s %s\n", set, toupper($0) }' | ipset restore -! 2>/dev/null || true

    ipset create "$SET_BIP" hash:ip maxelem 1024 -exist 2>/dev/null || true
    ipset flush "$SET_BIP" 2>/dev/null || true
    emit_bypass_ips | awk -v set="$SET_BIP" '{ printf "add %s %s\n", set, $0 }' | ipset restore -! 2>/dev/null || true
}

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

fw_start_iptables() {
    fw_stop
    load_ipsets

    # 1. DNS 劫持 (br-lan 53 -> 1053)
    iptables -t nat -N mi_sb_dns
    iptables -t nat -A mi_sb_dns -m mark --mark "$ROUTING_MARK" -j RETURN
    iptables -t nat -A mi_sb_dns -m set --match-set "$SET_BMAC" src -j RETURN
    iptables -t nat -A mi_sb_dns -m set --match-set "$SET_BIP" src -j RETURN
    iptables -t nat -A mi_sb_dns -s "$LAN_SUBNET" -p udp -j REDIRECT --to-ports "$DNS_PORT"
    iptables -t nat -A mi_sb_dns -s "$LAN_SUBNET" -p tcp -j REDIRECT --to-ports "$DNS_PORT"

    iptables -t nat -I PREROUTING 1 -i "$LAN_IFACE" -p udp --dport 53 -j mi_sb_dns
    iptables -t nat -I PREROUTING 2 -i "$LAN_IFACE" -p tcp --dport 53 -j mi_sb_dns

    # 1b. IPv6 DNS 劫持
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

    # 2. TCP FakeIP 极速链
    iptables -t nat -N mi_sb_tcp_fake
    iptables -t nat -A mi_sb_tcp_fake -m mark ! --mark 0x0 -j RETURN
    iptables -t nat -A mi_sb_tcp_fake -m set --match-set "$SET_BMAC" src -j RETURN
    iptables -t nat -A mi_sb_tcp_fake -m set --match-set "$SET_BIP" src -j RETURN
    iptables -t nat -A mi_sb_tcp_fake -s "$LAN_SUBNET" -p tcp -j REDIRECT --to-ports "$REDIR_PORT"

    # 3. TCP 普通流量链
    iptables -t nat -N mi_sb_tcp
    iptables -t nat -A mi_sb_tcp -m mark ! --mark 0x0 -j RETURN
    iptables -t nat -A mi_sb_tcp -p tcp -m multiport --dports "$VPN_PORTS" -j RETURN
    iptables -t nat -A mi_sb_tcp -m set --match-set "$SET_DIRECT" dst -j RETURN
    iptables -t nat -A mi_sb_tcp -m set --match-set "$SET_BMAC" src -j RETURN
    iptables -t nat -A mi_sb_tcp -m set --match-set "$SET_BIP" src -j RETURN
    iptables -t nat -A mi_sb_tcp -s "$LAN_SUBNET" -p tcp -j REDIRECT --to-ports "$REDIR_PORT"

    iptables -t nat -A PREROUTING -i "$LAN_IFACE" -d "$FAKEIP_CIDR" -p tcp -j mi_sb_tcp_fake
    attach_port_jumps nat tcp mi_sb_tcp ""

    # 4. UDP TPROXY + CONNMARK
    ip rule add pref 20000 fwmark "$TPROXY_MARK" lookup "$TPROXY_TABLE"
    ip route replace local 0.0.0.0/0 dev lo table "$TPROXY_TABLE"

    PHYSDEV_MATCH=""
    if iptables -t mangle -m physdev -h >/dev/null 2>&1; then
        PHYSDEV_MATCH="-m physdev ! --physdev-is-bridged"
    fi

    iptables -t mangle -N mi_sb_udp_fake
    iptables -t mangle -A mi_sb_udp_fake -m mark ! --mark 0x0 -j RETURN
    iptables -t mangle -A mi_sb_udp_fake -m connmark --mark "$TPROXY_MARK" -p udp -j TPROXY --on-port "$TPROXY_PORT" --tproxy-mark "$TPROXY_MARK/$TPROXY_MARK"
    iptables -t mangle -A mi_sb_udp_fake -m connmark --mark "$BYPASS_CMARK" -j RETURN
    iptables -t mangle -A mi_sb_udp_fake -m set --match-set "$SET_BMAC" src -j CONNMARK --set-mark "$BYPASS_CMARK"
    iptables -t mangle -A mi_sb_udp_fake -m set --match-set "$SET_BIP" src -j CONNMARK --set-mark "$BYPASS_CMARK"
    iptables -t mangle -A mi_sb_udp_fake -m connmark --mark "$BYPASS_CMARK" -j RETURN
    iptables -t mangle -A mi_sb_udp_fake -s "$LAN_SUBNET" -p udp -j CONNMARK --set-mark "$TPROXY_MARK"
    iptables -t mangle -A mi_sb_udp_fake -s "$LAN_SUBNET" -p udp -j TPROXY --on-port "$TPROXY_PORT" --tproxy-mark "$TPROXY_MARK/$TPROXY_MARK"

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

fw_status_iptables() {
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

fw_start() {
    case "$MODE" in
        ebpf)     fw_start_ebpf ;;
        nft)      fw_start_nft ;;
        iptables) fw_start_iptables ;;
        *)        log_msg "ERROR: unknown PROXY_MODE=$MODE"; return 1 ;;
    esac
}

fw_status() {
    case "$MODE" in
        ebpf)     fw_status_ebpf ;;
        nft)      fw_status_nft ;;
        iptables) fw_status_iptables ;;
    esac
}

case "${1:-}" in
    start)   fw_start ;;
    stop)    fw_stop && log_msg "firewall/data-plane cleanup done" ;;
    restart) fw_start ;;
    status)  fw_status ;;
    *)       echo "Usage: $0 {start|stop|restart|status}" >&2; exit 1 ;;
esac
