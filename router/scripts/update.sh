#!/bin/sh
# /data/other/mi-singbox/scripts/update.sh
# 将路由器本地 sources.conf (多订阅+自建节点URI) + custom_rules.conf (通配符/域名/IP/RULE-SET规则)
# + vpn_bypass.conf (防双重代理/VPN放行) 动态 POST 给 Cloudflare Worker 转换，
# 按需预下载缺失的本地 .srs 规则集（校验 SRS 魔数后原子替换），
# 经 sing-box check 校验后原子更新并 SIGHUP 热重载；失败零影响。

set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
. "$SCRIPT_DIR/common.sh"

BIN="$(resolve_singbox_bin 2>/dev/null || echo "$BASE_DIR/bin/sing-box")"
CONF="$BASE_DIR/etc/config.json"
CONF_PREV="$BASE_DIR/etc/config.json.prev"
TMP_CONF="/tmp/mi-singbox-new.json"
TMP_HEADERS="/tmp/mi-singbox-headers.txt"
TMP_PAYLOAD="/tmp/mi-singbox-payload.json"
ENV_FILE="$BASE_DIR/etc/env.conf"
SOURCES_FILE="$SHARED_ETC_DIR/sources.conf"
RULES_FILE="$SHARED_ETC_DIR/custom_rules.conf"
VPN_FILE="$SHARED_ETC_DIR/vpn_bypass.conf"
MAC_FILE="$SHARED_ETC_DIR/bypass.mac"
IP_FILE="$SHARED_ETC_DIR/bypass.ip"
FW_SCRIPT="$BASE_DIR/scripts/fw.sh"
RULESETS_JSON="$SHARED_DATA_DIR/rulesets.json"

DEFAULT_RULESET_TAGS="private cn cnip ai youtube netflix netflixip telegramip media mediaip google-cn apple-cn microsoft-cn games-cn games proxy"

worker_origin() {
    [ -n "$WORKER_URL" ] || return 1
    echo "$WORKER_URL" | sed -E 's|^(https?://[^/]+).*|\1|'
}

verify_srs_file() {
    f="$1"
    [ -s "$f" ] || return 1
    magic="$(dd if="$f" bs=1 count=3 2>/dev/null || true)"
    [ "$magic" = "SRS" ]
}

curl_fetch() {
    url="$1"
    out="$2"
    use_auth="$3"
    if [ "$use_auth" = "1" ] && [ -n "$WORKER_TOKEN" ]; then
        curl -fsSL --connect-timeout 10 --max-time 30 \
            -H "Authorization: Bearer $WORKER_TOKEN" \
            -o "$out" "$url" 2>/dev/null
    else
        curl -fsSL --connect-timeout 10 --max-time 30 \
            -o "$out" "$url" 2>/dev/null
    fi
}

# download_srs_tag <tag> [force: 0|1]
# Non-fatal: verifies non-empty + SRS magic before atomic mv; keeps existing file on failure.
download_srs_tag() {
    tag="$1"
    force="${2:-0}"
    case "$tag" in
        ""|*[!A-Za-z0-9._-]*)
            echo "WARN: skipping invalid ruleset tag: $tag" >&2
            return 1
            ;;
    esac
    file="${tag}.srs"
    dest="$BASE_DIR/ruleset/${file}"
    mkdir -p "$BASE_DIR/ruleset"

    if [ "$force" != "1" ] && verify_srs_file "$dest"; then
        return 0
    fi

    tmp="/tmp/mi-rs-${file}.tmp"
    rm -f "$tmp"

    BASE_URL="${RULESET_BASE_URL:-https://testingcf.jsdelivr.net/gh/DustinWin/ruleset_geodata@sing-box-ruleset}"
    FALLBACK_URL="${RULESET_FALLBACK_URL:-https://raw.githubusercontent.com/DustinWin/ruleset_geodata/sing-box-ruleset}"

    downloaded=0
    if origin="$(worker_origin 2>/dev/null)" && [ -n "$origin" ]; then
        if curl_fetch "${origin}/ruleset/${tag}.srs" "$tmp" 1 && verify_srs_file "$tmp"; then
            downloaded=1
        else
            rm -f "$tmp"
        fi
    fi

    if [ "$downloaded" -eq 0 ]; then
        if curl_fetch "${BASE_URL}/${file}" "$tmp" 0 && verify_srs_file "$tmp"; then
            downloaded=1
        else
            rm -f "$tmp"
        fi
    fi

    if [ "$downloaded" -eq 0 ] && [ "$FALLBACK_URL" != "$BASE_URL" ]; then
        if curl_fetch "${FALLBACK_URL}/${file}" "$tmp" 0 && verify_srs_file "$tmp"; then
            downloaded=1
        else
            rm -f "$tmp"
        fi
    fi

    if [ "$downloaded" -eq 1 ]; then
        mv -f "$tmp" "$dest"
        echo "ruleset ready: ${file} ($(wc -c < "$dest") bytes)"
        return 0
    fi

    rm -f "$tmp"
    echo "WARN: failed to download valid SRS for ${tag} (${file}); keeping existing file if present" >&2
    return 1
}

refresh_rulesets_catalog() {
    origin="$(worker_origin 2>/dev/null)" || return 0
    [ -n "$origin" ] || return 0
    mkdir -p "$BASE_DIR/data"
    tmp="/tmp/mi-rulesets.json.tmp"
    rm -f "$tmp"
    if curl_fetch "${origin}/sets" "$tmp" 1 && [ -s "$tmp" ] && grep -q '"sets"' "$tmp" 2>/dev/null; then
        mv -f "$tmp" "$RULESETS_JSON"
    else
        rm -f "$tmp"
        echo "WARN: failed to refresh rulesets catalog ($RULESETS_JSON); keeping existing file if present" >&2
    fi
}

extract_tags_from_config() {
    cfg="$1"
    [ -s "$cfg" ] || return 0
    grep -oE '"path"[[:space:]]*:[[:space:]]*"\./ruleset/[A-Za-z0-9._-]+\.srs"' "$cfg" 2>/dev/null \
        | sed -E 's|.*\./ruleset/([A-Za-z0-9._-]+)\.srs"|\1|' \
        | awk '!seen[$0]++'
}

extract_required_tags() {
    hdr="$1"
    cfg="$2"
    tags=""
    if [ -s "$hdr" ]; then
        tags="$(awk '
            BEGIN { IGNORECASE = 1 }
            /^x-required-rulesets:/ {
                sub(/^[^:]*:[[:space:]]*/, "")
                gsub(/\r/, "")
                gsub(/,/, "\n")
                print
            }
        ' "$hdr" | sed '/^[[:space:]]*$/d' | awk '!seen[$0]++')"
    fi
    if [ -z "$tags" ]; then
        tags="$(extract_tags_from_config "$cfg")"
    fi
    printf '%s\n' "$tags"
}

json_array_from_file() {
    file="$1"
    mode="$2" # all | subs | nodes
    [ -s "$file" ] || { printf '[]'; return 0; }
    awk -v mode="$mode" '
        function jesc(s) {
            gsub(/\\/, "\\\\", s)
            gsub(/"/, "\\\"", s)
            gsub(/\r/, "", s)
            gsub(/\t/, "\\t", s)
            return s
        }
        {
            line = $0
            sub(/^[[:space:]]+/, "", line)
            if (line == "" || substr(line, 1, 1) == "#") next
            # 仅对非 URI 行去掉行尾注释（URI 中 # 后是节点名称！）
            if (line !~ /^(https?|vless|trojan|hysteria2|hy2):\/\//) {
                sub(/[[:space:]]+#.*$/, "", line)
            }
            sub(/[[:space:]]+$/, "", line)
            if (line == "") next
            if (mode == "subs" && line !~ /^https?:\/\//) next
            if (mode == "nodes" && line !~ /^(vless|trojan|hysteria2|hy2):\/\//) next
            items[++n] = "\"" jesc(line) "\""
        }
        END {
            printf "["
            for (i = 1; i <= n; i++) {
                if (i > 1) printf ","
                printf "%s", items[i]
            }
            printf "]"
        }
    ' "$file"
}

get_clash_secret() {
    if [ -n "$CLASH_SECRET" ]; then
        printf '%s' "$CLASH_SECRET"
        return 0
    fi
    if [ -s "$CONF" ]; then
        grep -oE '"secret"[[:space:]]*:[[:space:]]*"[^"]*"' "$CONF" 2>/dev/null | head -n 1 | sed -E 's/.*"([^"]*)"$/\1/'
    fi
}

# "22,80" -> [22,80]；空字符串 -> []（全端口）。未设置时的默认值在 common.sh。
common_ports_json() {
    printf '%s\n' "$COMMON_PORTS" | awk '
        {
            gsub(/[[:space:]]+/, ",")
            count = split($0, items, ",")
            for (i = 1; i <= count; i++) {
                if (items[i] == "") continue
                given = 1
                if (items[i] !~ /^[0-9]+$/ || items[i] + 0 < 1 || items[i] + 0 > 65535) {
                    printf "WARN: COMMON_PORTS: ignoring \"%s\", not a port\n", items[i] > "/dev/stderr"
                    continue
                }
                if (!seen[items[i] + 0]++) list = list (list == "" ? "" : ",") (items[i] + 0)
            }
        }
        END {
            if (given && list == "") exit 1
            printf "[%s]", list
        }
    '
}

build_payload() {
    subs_json="$(json_array_from_file "$SOURCES_FILE" subs)"
    nodes_json="$(json_array_from_file "$SOURCES_FILE" nodes)"
    rules_json="$(json_array_from_file "$RULES_FILE" all)"
    vpn_json="$(json_array_from_file "$VPN_FILE" all)"
    bypass_macs_json="$(json_array_from_file "$MAC_FILE" all)"
    bypass_ips_json="$(json_array_from_file "$IP_FILE" all)"
    secret_val="$(get_clash_secret | sed 's/\\/\\\\/g; s/"/\\"/g')"
    inc_default="true"
    [ -s "$RULES_FILE" ] && inc_default="false"

    eff_mode="$(resolve_proxy_mode)"
    case "$eff_mode" in
        ebpf) worker_mode="ebpf" ;;
        nft)  worker_mode="nft" ;;
        *)    worker_mode="legacy" ;;
    esac
    ipv6_default=0
    [ "$eff_mode" = "ebpf" ] && ipv6_default=1
    ipv6_json="false"
    [ "${IPV6_PROXY:-$ipv6_default}" = "1" ] && ipv6_json="true"

    node_ipv6_json="false"
    [ "${NODE_PREFER_IPV6:-0}" = "1" ] && node_ipv6_json="true"
    # 写错的列表不能当成「全端口」
    ports_json="$(common_ports_json)" || {
        echo "ERROR: COMMON_PORTS=\"$COMMON_PORTS\" contains no valid port" >&2
        return 1
    }

    cat > "$TMP_PAYLOAD" << EOF
{
  "subscriptions": ${subs_json},
  "nodes": ${nodes_json},
  "custom_rules": ${rules_json},
  "bypass_direct": ${vpn_json},
  "include_default_rules": ${inc_default},
  "clash_secret": "${secret_val}",
  "ruleset_mode": "local",
  "proxy_mode": "${worker_mode}",
  "ebpf_data_plane": "${EBPF_DATA_PLANE:-packet_rewrite}",
  "lan_interface": "${LAN_IFACE:-br-lan}",
  "bypass_macs": ${bypass_macs_json},
  "bypass_ips": ${bypass_ips_json},
  "base_dir": "${BASE_DIR}",
  "bypass_dir": "${SHARED_ETC_DIR}",
  "ipv6_proxy": ${ipv6_json},
  "common_ports": ${ports_json},
  "node_prefer_ipv6": ${node_ipv6_json}
}
EOF
}

update_rules() {
    BASE_URL="${RULESET_BASE_URL:-https://testingcf.jsdelivr.net/gh/DustinWin/ruleset_geodata@sing-box-ruleset}"
    mkdir -p "$BASE_DIR/ruleset" "$BASE_DIR/data"
    refresh_rulesets_catalog || true

    all_tags="$(printf '%s\n' $DEFAULT_RULESET_TAGS; extract_tags_from_config "$CONF")"
    all_tags="$(printf '%s\n' "$all_tags" | sed '/^[[:space:]]*$/d' | awk '!seen[$0]++')"

    ok=0; fail=0
    for tag in $all_tags; do
        if download_srs_tag "$tag" 1; then
            ok=$((ok + 1))
        else
            fail=$((fail + 1))
        fi
    done

    tmp_cn="/tmp/mi-cn-ip.txt"
    CN_URL="${BASE_URL}/cnip.txt"
    if origin="$(worker_origin 2>/dev/null)" && [ -n "$origin" ]; then
        CN_URL="${origin}/cn_ip"
    fi
    if [ -n "$WORKER_TOKEN" ] && [ -n "$WORKER_URL" ]; then
        curl -fsSL --connect-timeout 10 --max-time 30 -H "Authorization: Bearer $WORKER_TOKEN" -o "$tmp_cn" "$CN_URL" 2>/dev/null || true
    else
        curl -fsSL --connect-timeout 10 --max-time 30 -o "$tmp_cn" "$CN_URL" 2>/dev/null || true
    fi
    if [ -s "$tmp_cn" ] && [ "$(wc -l < "$tmp_cn")" -gt 500 ]; then
        mkdir -p "$SHARED_DATA_DIR"
        mv -f "$tmp_cn" "$SHARED_DATA_DIR/cn_ip.txt"
        echo "cn_ip.txt updated ($(wc -l < "$SHARED_DATA_DIR/cn_ip.txt") entries)"
    else
        rm -f "$tmp_cn"
    fi
    echo "rulesets updated: ok=$ok fail=$fail"
}

if [ "$1" = "--rules" ]; then
    update_rules
    exit 0
fi

if [ "$1" = "--dump-payload" ]; then
    build_payload
    cat "$TMP_PAYLOAD"
    rm -f "$TMP_PAYLOAD"
    exit 0
fi

if [ -z "$WORKER_URL" ]; then
    echo "ERROR: WORKER_URL not configured in $ENV_FILE (use mibox menu 9 to set it)" >&2
    exit 1
fi

# 规范化 Worker 转换端点为 POST /convert
CONVERT_URL="$(echo "$WORKER_URL" | sed -E 's|/+$||')"
case "$CONVERT_URL" in
    */convert|*/convert\?*) ;;
    *\?*) CONVERT_URL="$(echo "$CONVERT_URL" | sed -E 's|\?|/convert?|')" ;;
    *) CONVERT_URL="${CONVERT_URL}/convert" ;;
esac

echo "Building conversion payload from sources.conf + custom_rules.conf + vpn_bypass.conf..."
build_payload

echo "Requesting converted config from Worker ($CONVERT_URL)..."
rm -f "$TMP_CONF" "$TMP_HEADERS"
if [ -n "$WORKER_TOKEN" ]; then
    curl -fsSL --connect-timeout 10 --max-time 45 \
        -D "$TMP_HEADERS" \
        -X POST \
        -H "Authorization: Bearer $WORKER_TOKEN" \
        -H "Content-Type: application/json" \
        --data-binary "@$TMP_PAYLOAD" \
        -o "$TMP_CONF" "$CONVERT_URL"
else
    curl -fsSL --connect-timeout 10 --max-time 45 \
        -D "$TMP_HEADERS" \
        -X POST \
        -H "Content-Type: application/json" \
        --data-binary "@$TMP_PAYLOAD" \
        -o "$TMP_CONF" "$CONVERT_URL"
fi
rm -f "$TMP_PAYLOAD"

if [ ! -s "$TMP_CONF" ]; then
    echo "ERROR: downloaded config is empty" >&2
    rm -f "$TMP_CONF" "$TMP_HEADERS"
    exit 1
fi

if [ -s "$TMP_HEADERS" ]; then
    rule_warns="$(awk 'BEGIN{IGNORECASE=1} /^x-rule-warnings:/ { sub(/^[^:]*:[[:space:]]*/, ""); gsub(/\r/, ""); print }' "$TMP_HEADERS")"
    if [ -n "$rule_warns" ]; then
        echo "WARN: Worker rule warnings: $rule_warns" >&2
    fi
fi

# 预下载缺失或损坏的本地 .srs 规则集（已有非空合法文件默认跳过，失败告警但不阻断）
req_tags="$(extract_required_tags "$TMP_HEADERS" "$TMP_CONF")"
rm -f "$TMP_HEADERS"
for tag in $req_tags; do
    download_srs_tag "$tag" 0 || true
done

# 刷新本地规则集目录缓存供 WebUI 使用（失败降级，不阻断）
refresh_rulesets_catalog || true

echo "Validating config with sing-box check..."
if ! "$BIN" check -D "$BASE_DIR" -c "$TMP_CONF" 2>&1; then
    echo "ERROR: config check failed! Keeping existing config intact." >&2
    rm -f "$TMP_CONF"
    exit 1
fi

if [ -s "$CONF" ] && cmp -s "$TMP_CONF" "$CONF"; then
    echo "Config unchanged, refreshing firewall ipsets only."
    rm -f "$TMP_CONF"
    [ -x "$FW_SCRIPT" ] && "$FW_SCRIPT" restart >/dev/null 2>&1 || true
    exit 0
fi

[ -s "$CONF" ] && cp -f "$CONF" "$CONF_PREV"
mv -f "$TMP_CONF" "$CONF"
echo "Config updated atomically ($(wc -c < "$CONF") bytes)."

# 同步刷新内核 ipset（使新增的 DIRECT/VPN IP 立即走内核 O(1) 绕过）
[ -x "$FW_SCRIPT" ] && "$FW_SCRIPT" restart >/dev/null 2>&1 || true

PID="$(pidof sing-box | awk '{print $1}')"
if [ -n "$PID" ]; then
    kill -HUP "$PID"
    echo "Sent SIGHUP hot-reload to sing-box (pid=$PID)."
else
    echo "sing-box is not running; starting via init.d..."
    /etc/init.d/mi-singbox start
fi
