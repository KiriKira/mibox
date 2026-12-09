#!/bin/sh
# /data/other/mi-singbox/scripts/update.sh
# 从 Cloudflare Worker 原子更新配置，强校验后 SIGHUP 热重载；失败零影响

set -e

BASE_DIR="/data/other/mi-singbox"
BIN="$BASE_DIR/bin/sing-box"
CONF="$BASE_DIR/etc/config.json"
CONF_PREV="$BASE_DIR/etc/config.json.prev"
TMP_CONF="/tmp/mi-singbox-new.json"
ENV_FILE="$BASE_DIR/etc/env.conf"

[ -f "$ENV_FILE" ] && . "$ENV_FILE"

update_rules() {
    BASE_URL="${RULESET_BASE_URL:-https://testingcf.jsdelivr.net/gh/DustinWin/ruleset_geodata@sing-box-ruleset}"
    mkdir -p "$BASE_DIR/ruleset" "$BASE_DIR/data"
    ok=0; fail=0
    for f in private.srs cn.srs cnip.srs ads.srs ai.srs youtube.srs netflix.srs netflixip.srs telegramip.srs media.srs mediaip.srs google-cn.srs apple-cn.srs microsoft-cn.srs games-cn.srs games.srs proxy.srs; do
        tmp="/tmp/mi-rs-${f}"
        if curl -fsSL --connect-timeout 10 --max-time 30 -o "$tmp" "${BASE_URL}/${f}" && [ -s "$tmp" ]; then
            mv -f "$tmp" "$BASE_DIR/ruleset/${f}"
            ok=$((ok + 1))
        else
            rm -f "$tmp"
            fail=$((fail + 1))
        fi
    done
    # 更新 cn_ip.txt（优先走 Worker /cn_ip，回退 jsDelivr）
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

if [ -z "$WORKER_URL" ]; then
    echo "ERROR: WORKER_URL not configured in $ENV_FILE" >&2
    exit 1
fi

echo "Fetching config from Worker..."
rm -f "$TMP_CONF"
if [ -n "$WORKER_TOKEN" ]; then
    curl -fsSL --connect-timeout 10 --max-time 30 -H "Authorization: Bearer $WORKER_TOKEN" -o "$TMP_CONF" "$WORKER_URL"
else
    curl -fsSL --connect-timeout 10 --max-time 30 -o "$TMP_CONF" "$WORKER_URL"
fi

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
    echo "Config unchanged, skipping reload."
    rm -f "$TMP_CONF"
    exit 0
fi

[ -s "$CONF" ] && cp -f "$CONF" "$CONF_PREV"
mv -f "$TMP_CONF" "$CONF"
echo "Config updated atomically ($(wc -c < "$CONF") bytes)."

PID="$(pidof sing-box | awk '{print $1}')"
if [ -n "$PID" ]; then
    kill -HUP "$PID"
    echo "Sent SIGHUP hot-reload to sing-box (pid=$PID)."
else
    echo "sing-box is not running; starting via init.d..."
    /etc/init.d/mi-singbox start
fi
