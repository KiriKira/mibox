#!/bin/sh
# /data/other/mi-singbox/scripts/update.sh
# 将路由器本地 sources.conf (多订阅+自建节点URI) + custom_rules.conf (通配符/域名/IP规则)
# + vpn_bypass.conf (防双重代理/VPN放行) 动态 POST 给 Cloudflare Worker 转换，
# 经 sing-box check 校验后原子更新并 SIGHUP 热重载；失败零影响。

set -e

BASE_DIR="/data/other/mi-singbox"
BIN="$BASE_DIR/bin/sing-box"
CONF="$BASE_DIR/etc/config.json"
CONF_PREV="$BASE_DIR/etc/config.json.prev"
TMP_CONF="/tmp/mi-singbox-new.json"
TMP_PAYLOAD="/tmp/mi-singbox-payload.json"
ENV_FILE="$BASE_DIR/etc/env.conf"
SOURCES_FILE="$BASE_DIR/etc/sources.conf"
RULES_FILE="$BASE_DIR/etc/custom_rules.conf"
VPN_FILE="$BASE_DIR/etc/vpn_bypass.conf"
FW_SCRIPT="$BASE_DIR/scripts/fw.sh"

[ -f "$ENV_FILE" ] && . "$ENV_FILE"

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

build_payload() {
    subs_json="$(json_array_from_file "$SOURCES_FILE" subs)"
    nodes_json="$(json_array_from_file "$SOURCES_FILE" nodes)"
    rules_json="$(json_array_from_file "$RULES_FILE" all)"
    vpn_json="$(json_array_from_file "$VPN_FILE" all)"
    secret_val="$(get_clash_secret | sed 's/\\/\\\\/g; s/"/\\"/g')"
    inc_default="true"
    [ -s "$RULES_FILE" ] && inc_default="false"

    cat > "$TMP_PAYLOAD" << EOF
{
  "subscriptions": ${subs_json},
  "nodes": ${nodes_json},
  "custom_rules": ${rules_json},
  "bypass_direct": ${vpn_json},
  "include_default_rules": ${inc_default},
  "clash_secret": "${secret_val}",
  "ruleset_mode": "local"
}
EOF
}

update_rules() {
    BASE_URL="${RULESET_BASE_URL:-https://testingcf.jsdelivr.net/gh/DustinWin/ruleset_geodata@sing-box-ruleset}"
    mkdir -p "$BASE_DIR/ruleset" "$BASE_DIR/data"
    ok=0; fail=0
    for f in private.srs cn.srs cnip.srs ai.srs youtube.srs netflix.srs netflixip.srs telegramip.srs media.srs mediaip.srs google-cn.srs apple-cn.srs microsoft-cn.srs games-cn.srs games.srs proxy.srs; do
        tmp="/tmp/mi-rs-${f}"
        if curl -fsSL --connect-timeout 10 --max-time 30 -o "$tmp" "${BASE_URL}/${f}" && [ -s "$tmp" ]; then
            mv -f "$tmp" "$BASE_DIR/ruleset/${f}"
            ok=$((ok + 1))
        else
            rm -f "$tmp"
            fail=$((fail + 1))
        fi
    done
    tmp_cn="/tmp/mi-cn-ip.txt"
    CN_URL="${BASE_URL}/cnip.txt"
    if [ -n "$WORKER_URL" ]; then
        WORKER_ORIGIN="$(echo "$WORKER_URL" | sed -E 's|^(https?://[^/]+).*|\1|')"
        CN_URL="${WORKER_ORIGIN}/cn_ip"
    fi
    if [ -n "$WORKER_TOKEN" ] && [ -n "$WORKER_URL" ]; then
        curl -fsSL --connect-timeout 10 --max-time 30 -H "Authorization: Bearer $WORKER_TOKEN" -o "$tmp_cn" "$CN_URL" 2>/dev/null || true
    else
        curl -fsSL --connect-timeout 10 --max-time 30 -o "$tmp_cn" "$CN_URL" 2>/dev/null || true
    fi
    if [ -s "$tmp_cn" ] && [ "$(wc -l < "$tmp_cn")" -gt 500 ]; then
        mv -f "$tmp_cn" "$BASE_DIR/data/cn_ip.txt"
        echo "cn_ip.txt updated ($(wc -l < "$BASE_DIR/data/cn_ip.txt") entries)"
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
rm -f "$TMP_CONF"
if [ -n "$WORKER_TOKEN" ]; then
    curl -fsSL --connect-timeout 10 --max-time 45 \
        -X POST \
        -H "Authorization: Bearer $WORKER_TOKEN" \
        -H "Content-Type: application/json" \
        --data-binary "@$TMP_PAYLOAD" \
        -o "$TMP_CONF" "$CONVERT_URL"
else
    curl -fsSL --connect-timeout 10 --max-time 45 \
        -X POST \
        -H "Content-Type: application/json" \
        --data-binary "@$TMP_PAYLOAD" \
        -o "$TMP_CONF" "$CONVERT_URL"
fi
rm -f "$TMP_PAYLOAD"

if [ ! -s "$TMP_CONF" ]; then
    echo "ERROR: downloaded config is empty" >&2
    rm -f "$TMP_CONF"
    exit 1
fi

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
