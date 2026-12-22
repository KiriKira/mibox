# mi-singbox — 小米 BE6500 Pro 专属极简透明代理方案

面向 **小米路由器 BE6500 Pro**（高通 IPQ5322 四核 Cortex-A53 / 1GB RAM / Linux 5.4 / iptables 1.6.2 + ipset 6.38）的定制化代理栈，彻底替代 ShellCrash + singboxr：

- **`core/`**：基于上游 `SagerNet/sing-box v1.14.8` 深度裁剪的 `linux/arm64` 内核：
  - 协议精简：仅保留 **Trojan / VLESS (Reality + Multiplex) / Hysteria2 (Salamander)** 出站（含 `ws / grpc / httpupgrade` 传输层）及 **REDIRECT / TPROXY / Direct DNS / Mixed (7890)** 入站，彻底移除 TUN、WireGuard、Tailscale、VMess、SS、OpenVPN、OpenConnect、Cloudflared、ACME 等膨胀组件及 50+ 冗余 CLI。
  - **内置持久化流量统计（`experimental/trafficstats`）**：支持实时开关、零拷贝复用 `trafficcontrol` 计数器，按天分桶记录 **每个节点流量**、**被代理域名/IP 流量**、**局域网设备流量**；有界内存上限 + 5 分钟脏刷盘 + 退出优雅落盘保护 NAND 闪存。
  - 支持 `SIGHUP` 配置预检 + 热重载。
- **`webui/`**：自研一体化 Web 面板（Preact + Vite，纯静态、无外部 CDN，压缩后约 55 KB），由内核直接挂载在 `:9999/ui`。同一套界面适配电脑与手机、深色与浅色：
  - **概览**：实时流向图（左边是出口节点，右边是家里的设备，水流宽度随速率变化，光点方向就是数据方向），两分钟吞吐曲线，七天流量，更新订阅与热重载
  - **节点**：策略组切换、分组与单节点测速、按延迟排序
  - **连接**：虚拟列表，数千条连接也流畅；每条连接的实时速度；按设备、节点、规则搜索；一键转成规则
  - **规则**：在线编辑 `custom_rules.conf`，保存并热更新
  - **统计**：按目标、节点、设备查看今天 / 7 天 / 30 天 / 全部
  - **系统**：内核信息、不走代理的设备、实时日志（级别与配置里的 `log.level` 无关）
  - `Ctrl/⌘ K` 打开快速操作：跳转页面、切换模式、直接切节点、查设备
  - 页面切到后台时停止所有轮询与 WebSocket，不占路由器资源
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

# 开发面板：先起一个假内核，再起 Vite；MIBOX_CORE=http://路由器:9999 可以直连真内核
cd webui && npm run mock
cd webui && npm run dev

# 运行 Cloudflare Worker 单元测试（含 sing-box check 集成校验）
cd worker && npm test
```

### 内核瘦身

`core/build.sh` 默认运行 `core/slim.py`，去掉这台路由器用不到的部分：本机（cgroup）平面的 eBPF 对象、Hysteria2 realm 的 UPnP / NAT-PMP、pprof / expvar、D-Bus（systemd-resolved、NetworkManager 等）、面板在线下载；并对只在启动或打开面板时运行的包关闭内联。数据通路不受影响。需要完整版时用 `SLIM=0 ./core/build.sh`。

### eBPF 数据面的改动

`core/ebpf/` 里是对上游 packet-rewrite 数据面的修改，两种构建（`SLIM=1` / `SLIM=0`）都会打上：

- **外网连进来的连接**（端口转发、IPv6 直连）按原路返回，不再被代理截走。TCP 看 SYN；UDP 由出口程序记住直连过来的对端，内核刚启动的 3 秒内不记，免得把正在走代理的流误认成直连。不需要额外的内核选项。
- **BT / DHT** 这类一个 UDP 端口对大量目标的流量，每个会话最多占 1024 条流表，超出时淘汰最久没用的。用户态来不及认领的条目也会更快回收。
- **`proxy_port`**（`COMMON_PORTS`）：直连真实 IP 时只有列出的端口进代理，其余在 TC 入口直接放行，不查也不占流表，P2P / WebRTC 用的是系统自己的 NAT 映射。FakeIP 不受限制。只有 `packet_rewrite` 支持；`socket_assign` 由路由规则完成同样的过滤。
- 从局域网发来、源或目标是 `127.0.0.0/8` 的包一律丢弃。

改了 `sing-ebpf.patch` 里的 C 代码后，要用 `core/ebpf/generate.sh` 重新编译 `shared_network_bpfel.o`（需要 clang），否则构建会报错。

### 防套娃（手机在家开着自己的梯子）

手机自己的客户端连的往往就是路由器在用的那些节点。三层规则保证这种连接不会再被代理一次：

1. **端口**：不在 `COMMON_PORTS` 里的端口，直连真实 IP 一律放行。其他机场的非标端口节点也靠这一层。
2. **节点 IP**：内核里的 `core/overlay/common/antiloop` 用路由器自己的解析器解析所有节点域名（A 和 AAAA），每 10 分钟刷新，旧地址保留 30 分钟。命中就直连，排在 `clash_mode` 之前，Global 模式也有效，面板里显示为 `anti-double-tunnel`。80 / 443 / 8080 / 8443 上如果嗅探到域名，还要求域名属于该节点，免得放行同一个 CDN 地址上的普通网站。
3. **域名**：节点域名不走 FakeIP，并按域名直连。

`vpn_bypass.conf` 等直连规则里的完整域名也按第 2 层处理，最多 64 个。

### 裸 IPv6 与节点的 IPv6

- 常用端口上的海外 IPv6 地址走 `🌐 IPv6 节点`：名字里带 `[6]`、`IPv6`、`v6` 或「双栈」的节点，用只有 IPv6 的地址测速。没有这样的节点时用 `🚀 节点选择`。
- `NODE_PREFER_IPV6=1` 让路由器优先用 IPv6 连接节点。没有 AAAA 记录就照常走 IPv4；IPv6 不通时 trojan / vless 会自动退回 IPv4，Hysteria2 不会，所以宽带有可用的 IPv6 再开。用 `nslookup -type=AAAA 节点域名 223.5.5.5` 可以查节点有没有 AAAA。

### 测试数据面

数据面测试会在独立的网络命名空间里搭出局域网、路由器和外网，跑完整内核（需要 root 和 Linux 6.6 以上）：

```bash
cd core/.build && MIBOX_DATAPLANE_TEST=1 go test -tags with_quic,with_utls,with_clash_api,with_ebpf -ldflags=-checklinkname=0 -v -run TestDataPlane ./cmd/mi-singbox
```

### 面板接口

| 接口 | 用途 |
|---|---|
| `GET /api/stats/flows` | 设备与节点之间的累计字节数（单调递增，仅在内存中），两次轮询相减得到实时速率；`epoch` 变化表示计数器已归零 |
| `GET /api/stats/dashboard?range=&scope=&sort=&limit=&q=` | 一次返回汇总、节点、目标、设备，代替原来的四个请求 |
| `GET /api/system/devices` | 设备的地址、MAC 和名字：DHCPv4 租约、odhcpd 的 DHCPv6 主机名，再按 MAC 从邻居表补上 SLAAC 地址 |

面板依赖这些接口，请用 `install.sh` 同时更新内核和面板。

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
