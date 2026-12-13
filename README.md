# mi-singbox — 小米 BE6500 Pro 专属极简透明代理方案

面向 **小米路由器 BE6500 Pro**（高通 IPQ5322 四核 Cortex-A53 / 1GB RAM / Linux 5.4 / iptables 1.6.2 + ipset 6.38）的定制化代理栈，彻底替代 ShellCrash + singboxr：

- **`core/`**：基于上游 `SagerNet/sing-box v1.14.8` 深度裁剪的 `linux/arm64` 内核：
  - 协议精简：仅保留 **Trojan / VLESS (Reality + Multiplex) / Hysteria2 (Salamander)** 出站（含 `ws / grpc / httpupgrade` 传输层）及 **REDIRECT / TPROXY / Direct DNS / Mixed (7890)** 入站，彻底移除 TUN、WireGuard、Tailscale、VMess、SS、OpenVPN、OpenConnect、Cloudflared、ACME 等膨胀组件及 50+ 冗余 CLI。
  - **内置持久化流量统计（`experimental/trafficstats`）**：支持实时开关、零拷贝复用 `trafficcontrol` 计数器，按天分桶记录 **每个节点流量**、**被代理域名/IP 流量**、**局域网设备流量**；有界内存上限 + 5 分钟脏刷盘 + 退出优雅落盘保护 NAND 闪存。
  - 支持 `SIGHUP` 配置预检 + 热重载。
- **`webui/`**：自研极简一体化 Web 面板（Preact + Vite，纯静态无外部 CDN，总产物 <150 KB），直接由内核挂载在 `:9999/ui`：
  - 概览（实时速率图、7天分布、流量统计总开关、一键更新订阅、热重载）
  - 节点管理（策略组切换 + 分组/单节点测速 + 自动持久记忆）
  - 实时连接管理
  - 流量统计（按节点 / 被代理域名与 IP / 局域网设备，支持今日/7天/30天/全部筛选与搜索）
  - 实时日志与系统状态
- **`router/`**：专为 BE6500 Pro 编写的极简管理脚本（`procd` + `iptables + ipset`）：
  - **TCP `REDIRECT` (:7892) + UDP `TPROXY` (:7893) + DNS 劫持 (:1053)**，零 TUN 开销；
  - **FakeIP (`198.18.0.0/15`) 全端口拦截 + 直连 IP `COMMON_PORTS` 过滤 + `cn_ip` ipset 放行**：域名访问非标端口全代理，BT/PT/P2P 随机端口与国内流量直走高通 PPE 硬件转发加速；
  - 仅作用于 `br-lan`，不干扰 `br-miot` 与 `petbroker`；接管小米 SSH 软固化与闪存减写，`mibox off` 紧急停用（全屋直连）。从 ShellCrash 迁移完成后可用 `uninstall-shellcrash.sh` 彻底卸载。
- **`worker/`**：Cloudflare Worker 订阅转换服务（合并机场订阅 + 自建节点 + Multiplex 策略 + 自定义规则 + 本地 `.srs` 二进制规则集，配置从 3.6 MB 缩减至 ~25 KB）。部署说明见 [worker/README.md](worker/README.md)。

## 快速命令

### 本地编译内核与面板
```bash
# 编译定制 sing-box (linux/arm64 + host) 并跑单元测试
./core/build.sh

# 构建一体化 Web 面板
cd webui && npm install && npm run build

# 运行 Cloudflare Worker 单元测试（含 sing-box check 集成校验）
cd worker && npm test
```

### 一键安装与 TUI 控制台
```bash
# 从电脑一键部署（--build 可重新编译内核与面板）
./install.sh

# SSH 登录路由器后直接输入 mibox 打开交互式 TUI（类似原 crash）
mibox
```

### 路由器端常用快捷命令
```bash
mibox                       # 打开交互式 TUI 菜单
mibox status                # 查看进程、内存、CPU 调优与 O(1) 防火墙状态
mibox bench                 # 一键代理速度与延迟自检
mibox update                # 从 Cloudflare Worker 更新配置并热重载
mibox update-rules          # 更新本地 .srs 规则集与 cn_ip.txt
mibox reload                # 校验并热重载配置 (SIGHUP)
mibox bypass list           # 查看绕过白名单
mibox bypass add <mac|ip>   # 添加绕过设备
mibox off                  # 紧急停用透明代理（全屋直连，重启后仍停用；mibox start 恢复）
# 另：输入 crash 等同于 mibox（兼容 ShellCrash 习惯）
```
