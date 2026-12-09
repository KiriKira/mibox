# Hermes 部署交接指南

本仓库 `/data0/codes/mi-singbox` 的所有组件（定制 `sing-box` 内核、一体化 `webui`、`worker` 动态订阅转换、`router` 脚本与 `mibox` TUI）均已完成本地编译与测试，部署由 **Hermes** 统一执行：

## 步骤 1：部署 Cloudflare Worker（动态多订阅 + 自建节点 + 规则转换）

```bash
cd /data0/codes/mi-singbox/worker
npm install

# 设置鉴权 Token（强随机字符串）
wrangler secret put ACCESS_TOKEN

# （可选）设置默认 Clash Web 面板密码
wrangler secret put CLASH_SECRET

# 部署 Worker
wrangler deploy
```

部署完成后记下 Worker 域名（例如 `https://mi-singbox-sub.<your-subdomain>.workers.dev`）。

## 步骤 2：将最新脚本与默认规则推送到小米 BE6500 Pro

```bash
cd /data0/codes/mi-singbox
./install.sh
```

`install.sh` 会自动推送 `bin/sing-box`、`ui/`、`scripts/{mibox,fw.sh,tune.sh,update.sh}`、`etc/{custom_rules.conf.default,vpn_bypass.conf.default,sources.conf.example}` 并执行 `setup-local.sh`（不会覆盖已存在的 `env.conf` / `sources.conf` / `custom_rules.conf` / `vpn_bypass.conf` / `bypass.mac` / `bypass.ip`）。

## 步骤 3：配置路由器的 Worker 地址与订阅/自建节点源

1. 在路由器 `/data/other/mi-singbox/etc/env.conf` 中填入：
   ```sh
   WORKER_URL="https://mi-singbox-sub.<your-subdomain>.workers.dev"
   WORKER_TOKEN="<你在步骤1设置的 ACCESS_TOKEN>"
   ```
2. 在路由器 `/data/other/mi-singbox/etc/sources.conf` 中填入你的机场订阅链接与自建节点 URI（每行一条，之后随时可用 `mibox` 菜单 `2` 增删）：
   ```text
   https://<你的机场订阅链接>?clash=1
   vless://<UUID>@tkproxy.openkiri.zip:28443?...#tencent-tokyo | 👉 手动选择,🤖 AI 平台
   hysteria2://<PASS>@proxy.openkiri.zip:20000/?...#litemoe-hy2 | 👉 手动选择
   ```
3. 执行一次转换拉取并热重载验证：
   ```sh
   /data/other/mi-singbox/scripts/mibox update
   ```

## 已完整迁移的原 ShellCrash 规则与保护机制
- **自定义分流规则**（`/data/other/mi-singbox/etc/custom_rules.conf`，`mibox` 菜单 `3` 可增删）：已迁移原 `ShellCrash/yamls/rules.yaml` 全部 34 条规则（修正了 `*.plex.tv` 通配符和 `🤖 AI 平台` 分组名）。
- **防双重代理 & VPN 放行**（`/data/other/mi-singbox/etc/vpn_bypass.conf`，`mibox` 菜单 `4` 可增删）：
  - 所有订阅/自建节点 server 域名及共享机场父域名由 Worker 自动免 FakeIP + 路由 `DIRECT`；
  - WireGuard (`51820`) / IPsec (`500,4500`) / OpenVPN (`1194`) / L2TP / Tailscale (`41641`) 在内核防火墙层和 sing-box 路由层双重直连放行；
  - 公司 GlobalConnect / GlobalProtect 等 443 端口 VPN 域名（已预置 `*.synopsys.com`、`*.globalprotect.com`、`*.paloaltonetworks.com`）与自建域（`*.kiri.homes`、`*.openkiri.zip`）及 IP 自动免 FakeIP + 路由直连 + 内核 `mi_direct_ip` ipset 绕过。
- **局域网绕过设备白名单**（`bypass.mac` / `bypass.ip`，`mibox` 菜单 `8` 可管理）：保留原 6 个 MAC + 3 个 IP，且自动探测保护 `petbroker` (`192.168.31.217`)。
- **网易 UU 游戏加速器 (`uuplugin`) 零冲突**：无 `utun` 设备冲突；改用独立策略路由表 `table 178`（不抢占 `table 100`）；`mi_sb_*` 链首条即用 `-m mark ! --mark 0x0 -j RETURN` 礼让 `plugin_PREROUTING` / UU 已打标游戏机流量；放行 STUN/TURN (`3478/5349`) 与 `*.uu.163.com`、`42.99.140.232/32`。
- **NAS IPv6 Cloudflare Tunnel (`cloudflared`) 免关代理直连**：移除全局 `ipv4_only`，在 DNS 规则中将 `argotunnel.com` / `cftunnel.com` / `cfargotunnel.com` 路由到 `dns_proxy` (DoH) 返回真实 SRV + 真实 IPv6 AAAA（AliDNS 会丢弃 `argotunnel.com` 的 AAAA），同时直连放行 `7844` 端口；其余代理域名仍为 IPv4 FakeIP + 空 AAAA (`NOERROR`) 无泄漏。
