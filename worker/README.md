# mi-singbox Cloudflare Worker 订阅转换服务

将机场订阅（Clash YAML 或 Base64 URI）与自建节点、自定义分流规则、`.srs` 二进制规则集、多路复用（Multiplex）策略合并，直接输出适配小米 BE6500 Pro 精简版 `mi-singbox` v1.14.8 的完整配置文件（仅 ~15-30 KB）。

## 接口说明

- `GET /health` — 健康检查（免鉴权）
- `GET /?token=<ACCESS_TOKEN>` 或 `GET /config?token=<ACCESS_TOKEN>` — 输出完整 sing-box JSON 配置
  - 可选查询参数：`&mux=1` 临时开启多路复用，`&mux=0` 临时关闭
  - 也支持请求头 `Authorization: Bearer <ACCESS_TOKEN>`
- `GET /cn_ip?token=<ACCESS_TOKEN>` — 返回最新国内 IPv4 CIDR 列表，供路由器刷新 `ipset cn_ip`

## 部署步骤（交给 Hermes / Wrangler）

```bash
cd /data0/codes/mi-singbox/worker
npm install

# 1. 配置必需的 Secrets（不要明文写入 wrangler.toml）
wrangler secret put ACCESS_TOKEN        # 自定义强随机鉴权 Token
wrangler secret put SUB_URLS            # 机场订阅地址（多个用逗号或换行分隔）
wrangler secret put CLASH_SECRET        # Web 面板 API 密钥（可留空）
wrangler secret put CUSTOM_NODES_JSON   # 自建节点 JSON 数组（格式见下方）

# 可选覆盖：
# wrangler secret put MUX_CONFIG_JSON
# wrangler secret put EXTRA_RULES_JSON

# 2. 部署
wrangler deploy
```

## `CUSTOM_NODES_JSON` 示例

```json
[
  {
    "type": "vless",
    "tag": "[4]US🇺🇸Kiri-Lite-Reality",
    "server": "<SERVER_IP>",
    "server_port": 2083,
    "uuid": "<UUID>",
    "flow": "xtls-rprx-vision",
    "tls": {
      "enabled": true,
      "server_name": "<SNI>",
      "alpn": ["h2", "http/1.1"],
      "utls": { "enabled": true, "fingerprint": "chrome" },
      "reality": { "enabled": true, "public_key": "<PUBKEY>", "short_id": "<SID>" }
    },
    "groups": ["👉 手动选择", "🤖 AI 平台"],
    "include_in_auto": false
  },
  {
    "type": "hysteria2",
    "tag": "[4]US🇺🇸Kiri-Lite-HY2",
    "server": "<SERVER_IP>",
    "server_port": 20000,
    "up_mbps": 30,
    "down_mbps": 100,
    "password": "<PASSWORD>",
    "obfs": { "type": "salamander", "password": "<OBFS_PASSWORD>" },
    "tls": { "enabled": true, "server_name": "<SNI>", "alpn": ["h3"] },
    "groups": ["👉 手动选择"],
    "include_in_auto": false
  }
]
```

## 本地验证

```bash
npm test
```
