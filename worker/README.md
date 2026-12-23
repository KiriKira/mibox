# mi-singbox Cloudflare Worker 动态订阅转换服务

支持**通过请求参数动态传入多个机场订阅 URL + 任意数量自建节点 URI（`vless://` / `hysteria2://` / `trojan://`）+ 自定义分流规则（支持通配符 `*.foo.com`、`vpn-*.corp.com`、域名、IP/CIDR）+ VPN / 防双重隧道直连放行**，输出适配小米 BE6500 Pro `mi-singbox v1.14.8-mi` 的极简配置。

> 这样后续你在路由器上直接用 **`mibox` TUI** 增删订阅链接、自建节点、自定义规则或 VPN 放行域名，**完全无需重新部署 Worker**！

---

## API 说明

鉴权方式：请求头 `Authorization: Bearer <ACCESS_TOKEN>` 或 URL 参数 `?token=<ACCESS_TOKEN>`。

### 1. `POST /convert`（路由器 `mibox` / `update.sh` 默认使用，无 URL 长度限制）
```json
{
  "subscriptions": [
    "https://example.com/sub1?clash=1",
    "https://example.com/sub2"
  ],
  "nodes": [
    "vless://<UUID>@tkproxy.example.zip:28443?encryption=none&flow=xtls-rprx-vision&security=reality&sni=www.microsoft.com&alpn=h2%2Chttp%2F1.1&fp=chrome&pbk=<PUBKEY>&sid=<SID>&type=tcp#tencent-tokyo | 👉 手动选择,🤖 AI 平台",
    "hysteria2://<PASS>@proxy.example.zip:20000/?sni=proxy.example.zip&obfs=salamander&obfs-password=<OBFS>#litemoe-hy2"
  ],
  "custom_rules": [
    "DOMAIN,assets.plex.tv,🚀 节点选择",
    "WILDCARD,*.plex.tv,DIRECT",
    "WILDCARD,gp-*.synopsys.com,DIRECT",
    "IP-CIDR,103.136.187.119/32,DIRECT"
  ],
  "bypass_direct": [
    "*.kiri.homes",
    "*.globalprotect.com"
  ],
  "include_default_rules": false,
  "clash_secret": "<OPTIONAL_CLASH_SECRET>",
  "ruleset_mode": "local",
  "mux": { "enabled": false }
}
```

### 2. `GET /` 或 `GET /convert`（方便浏览器 / curl 快速调试）
- 可重复传入多个 `url=`（支持机场订阅或直接传节点 URI）与多个 `node=`（URL 编码后的 `vless://` / `hysteria2://` / `trojan://`）：
  ```text
  https://<your-worker>.workers.dev/convert?token=<TOKEN>&url=<encoded_sub1>&url=<encoded_sub2>&node=<encoded_vless_uri>&node=<encoded_hy2_uri>
  ```
- 若未传 `url=` / `node=`，自动回退使用 Worker 环境变量 `SUB_URLS` / `CUSTOM_NODES_JSON`。

### 3. `GET /cn_ip` & `GET /health`
- `GET /cn_ip`：返回最新国内 IPv4 CIDR 列表；
- `GET /health`：免鉴权健康检查。

---

## 内置防双重隧道与 VPN 放行机制
1. **自动防双重代理**：Worker 自动提取所有订阅和自建节点的 `server` 域名/IP 以及共享机场父域名（如多个节点共享 `*.137872.xyz`、`*.openkiri.zip`），同时写入 `dns_direct`（绕过 FakeIP）与 `route.rules -> DIRECT`，手机/电脑自开梯子绝不会套娃双重隧道。
3. **内置 Anthropic / Claude 分流**：与 Junction 配置同一套匹配器（`anthropic.com` / `claude.ai` / `claude.com` / `clau.de` / `claude.dev` / `claudemcp*` / `claudeusercontent.com` 后缀、`anthropic.auth0.com` 等精确域、`datadog` / `sift` 关键字、`160.79.104.0/21` 与 `2607:6bc0::/32`），排在 `ai.srs` 之前统一进独立的 **`🧠 Anthropic`** select 组，A 查询直接送 `dns_fakeip`（不等长尾 evaluate）。组内成员：`sources.conf` 里显式声明该组的自建节点 → **全部自建节点**（不管它声明了哪些组）→ 当前生效的地区组 → `🚀 节点选择` → `👉 手动选择` → `DIRECT`；默认选第一个自建节点。即使上游 `ai.srs` 改版漏掉某个域名，Claude 也不会掉进「漏网之鱼」。
2. **VPN 流量保护**：标准 VPN 端口（WireGuard `51820`、IPsec `500/4500`、OpenVPN `1194`、L2TP/PPTP `1701/1723`、Tailscale `41641`）自动 `DIRECT`；公司 GlobalProtect / GlobalConnect 等 443 端口 SSL VPN 只需把网关域名/通配符加入 `bypass_direct` 或 `custom_rules`（如 `DOMAIN-SUFFIX,synopsys.com,DIRECT`），即同时免 FakeIP + 路由直连。

---

## 部署步骤（交给 Hermes）

```bash
cd /data0/codes/mi-singbox/worker
npm install

# 1. 只需设置鉴权 Token（可选设置默认 CLASH_SECRET；订阅/节点/规则全部可由路由器动态传入）
wrangler secret put ACCESS_TOKEN
# 可选默认回退值：
# wrangler secret put CLASH_SECRET
# wrangler secret put SUB_URLS

# 2. 部署
wrangler deploy
```

本地测试：
```bash
npm test
```
