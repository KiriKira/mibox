import { applyMultiplex, deduplicateTags, type CustomNodeInput, type MuxPolicy, type SingboxOutbound } from './parser.ts';
import { compileDirectBypassEntries, compileRuleLines, extractProxyNodeBypasses, isIPv4, isIPv6 } from './rules.ts';
import { BUILTIN_RULESETS, getRulesetByTag, type RulesetEntry } from './rulesets.ts';

export type ProxyMode = 'legacy' | 'nft' | 'ebpf';
export type EBPFDataPlane = 'packet_rewrite' | 'socket_assign';

export interface BuildConfigOptions {
  airportNodes: SingboxOutbound[];
  customNodes?: CustomNodeInput[];
  clashSecret?: string;
  rulesetBaseUrl?: string;
  rulesetMode?: 'local' | 'remote';
  clientSubnet?: string;
  muxPolicy?: MuxPolicy;
  /** Clash/ShellCrash/wildcard rule lines (e.g. `WILDCARD,*.plex.tv,DIRECT`) */
  customRuleLines?: string[];
  /** Raw sing-box JSON route rules (prepended ahead of customRuleLines) */
  extraRules?: Record<string, unknown>[];
  /** Extra VPN / proxy-server / homelab domains, wildcards, or IP/CIDRs to bypass FakeIP & route DIRECT */
  directBypassEntries?: string[];
  /** Disable built-in default ShellCrash migrated rules when caller provides full customRuleLines */
  includeDefaultRules?: boolean;
  statsEnabled?: boolean;
  proxyMode?: ProxyMode;
  ebpfDataPlane?: EBPFDataPlane;
  lanInterface?: string;
  bypassMacs?: string[];
  bypassIps?: string[];
  baseDir?: string;
  bypassDir?: string;
  ipv6Proxy?: boolean;
  /**
   * eBPF mode: ports of real (non-FakeIP) addresses to proxy, the rest goes DIRECT; `[]` = every port.
   * Omitted means a router that predates the option: the default list applies, but only as a route
   * rule, because its core may not know the inbound's `proxy_port` yet and would refuse the config.
   */
  commonPorts?: number[];
  /** Resolve proxy servers with `prefer_ipv6` (IPv4 stays the fallback) */
  nodePreferIPv6?: boolean;
}

export interface BuildConfigResult {
  config: Record<string, unknown>;
  warnings: string[];
  requiredRulesets: RulesetEntry[];
}

const REGION_DEFS: Array<{ tag: string; re: RegExp }> = [
  { tag: '🇭🇰 香港节点', re: /香港|HK|Hong\s*Kong|🇭🇰/i },
  { tag: '🇹🇼 台湾节点', re: /台湾|台灣|TW|Taiwan|Taipei|🇹🇼/i },
  { tag: '🇯🇵 日本节点', re: /日本|JP|Japan|Tokyo|Osaka|🇯🇵/i },
  { tag: '🇸🇬 新加坡节点', re: /新加坡|狮城|SG|Singapore|🇸🇬/i },
  { tag: '🇺🇸 美国节点', re: /美国|美國|US|United\s*States|Los\s*Angeles|San\s*Jose|Seattle|🇺🇸/i },
];

const IPV6_GROUP = '🌐 IPv6 节点';
/** Nodes that say they have an IPv6 exit: `[6]`, `[4][6]`, `IPv6`, `v6`, `双栈` */
const IPV6_NODE_RE = /\[6\]|ipv6|双栈|(?<![a-z0-9])v6(?![a-z0-9])/i;

/** Same list as COMMON_PORTS in router/scripts/common.sh */
export const DEFAULT_COMMON_PORTS = [22, 80, 143, 194, 443, 465, 587, 853, 993, 995, 5222, 8080, 8443, 7531];

/**
 * Anthropic / Claude matchers, ported from the Junction worker (`src/rules/anthropic.js`).
 *
 * Explicit rules instead of leaning on `ai.srs` alone: that third-party set drops the CDN/telemetry
 * hosts Claude needs and changes without notice. These matchers run ahead of it, so Claude traffic
 * stays on the AI policy group no matter how the upstream rule-set is edited.
 * Target group: 🧠 Anthropic — its own selector, so Claude can be pinned to one node independently of
 * every other service group.
 */
export const ANTHROPIC_HOSTS = [
  'servd-anthropic-website.b-cdn.net',
  'anthropic.com.cdn.cloudflare.net',
  'anthropic.auth0.com',
  'anthropic-com.ghost.io',
  'browser-intake-us5-datadoghq.com',
  'cdn.usefathom.com',
];
export const ANTHROPIC_SUFFIXES = [
  'anthropic.com',
  'claude.ai',
  'claude.com',
  'clau.de',
  'claude.dev',
  'claudemcpclient.com',
  'claudemcpcontent.com',
  'claudeusercontent.com',
  'sentry.io',
  'statsigapi.net',
  'intercom.io',
  'intercomcdn.com',
];
export const ANTHROPIC_KEYWORDS = ['datadog', 'sift'];
/** Anthropic-owned ARIN allocations; domains are never resolved merely to match these. */
export const ANTHROPIC_CIDRS = ['160.79.104.0/21', '2607:6bc0::/32'];
export const ANTHROPIC_OUTBOUND = '🧠 Anthropic';
/** Groups every service selector can offer, in addition to the region groups */
const SERVICE_BASE_GROUPS = ['🚀 节点选择', '👉 手动选择'];

/** Migrated from ShellCrash fake_ip_filter + fake_ip_filter.list (clean, without broken `*`) */
const BASE_FAKEIP_BYPASS_DOMAINS = [
  'time-ios.apple.com',
  'time1.cloud.tencent.com',
  'music.163.com',
  'musicapi.taihe.com',
  'music.taihe.com',
  'songsearch.kugou.com',
  'trackercdn.kugou.com',
  'api-jooxtt.sanook.com',
  'api.joox.com',
  'joox.com',
  'y.qq.com',
  'streamoc.music.tc.qq.com',
  'mobileoc.music.tc.qq.com',
  'isure.stream.qqmusic.qq.com',
  'dl.stream.qqmusic.qq.com',
  'aqqmusic.tc.qq.com',
  'amobile.music.tc.qq.com',
  'music.migu.cn',
  'localhost.ptlogin2.qq.com',
  'localhost.sec.qq.com',
  'xnotify.xboxlive.com',
  'proxy.golang.org',
  'heartbeat.belkin.com',
  'mesu.apple.com',
  'swscan.apple.com',
  'swquery.apple.com',
  'swdownload.apple.com',
  'swcdn.apple.com',
  'swdist.apple.com',
  'lens.l.google.com',
  'na.b.g-tun.com',
  'ff.dorado.sdo.com',
  'shark007.net',
  'adguardteam.github.io',
  'adrules.top',
  'anti-ad.net',
  'local.adguard.org',
  'static.adtidy.org',
  'ps.res.netease.com',
];

const BASE_FAKEIP_BYPASS_SUFFIXES = [
  'kiri.homes',
  'openkiri.zip',
  'lan',
  'localdomain',
  'example',
  'invalid',
  'localhost',
  'test',
  'local',
  'home.arpa',
  'direct',
  'miwifi.com',
  'time.edu.cn',
  'ntp.org.cn',
  'pool.ntp.org',
  'music.163.com',
  '126.net',
  'kuwo.cn',
  'y.qq.com',
  'xiami.com',
  'music.migu.cn',
  'msftconnecttest.com',
  'msftncsi.com',
  'kk-rays.com',
  'steamcontent.com',
  'srv.nintendo.net',
  'n.n.srv.nintendo.net',
  'cdn.nintendo.net',
  'battle.net',
  'battlenet.com.cn',
  'wotgame.cn',
  'wggames.cn',
  'wowsgame.cn',
  'wargaming.net',
  'linksys.com',
  'linksyssmartwifi.com',
  'router.asus.com',
  'square-enix.com',
  'finalfantasyxiv.com',
  'ffxiv.com',
  'ff14.sdo.com',
  'mcdn.bilivideo.cn',
  'media.dssott.com',
  'market.xiaomi.com',
  'cmbchina.com',
  'cmbimg.com',
  'sandai.net',
  'n0808.com',
  '3gppnetwork.org',
  'uu.163.com',
  'pub.3gppnetwork.org',
  'oray.com',
  'orayimg.com',
  'gcloudcs.com',
  'gcloudsdk.com',
  'dynv6.net',
];

const BASE_FAKEIP_BYPASS_REGEXES = [
  '^time[1-7]?\\..*\\.(com|gov|edu\\.cn|apple\\.com)$',
  '^ntp[1-7]?\\..*\\.com$',
  '^localhost\\..*\\.weixin\\.qq\\.com$',
  '^xbox\\..*\\.microsoft\\.com$',
  '^.*\\.xboxlive\\.com$',
  '^.+\\.stun\\..*$',
];

/** Default migrated rules from ShellCrash /data/other/ShellCrash/yamls/rules.yaml */
export const DEFAULT_SHELLCRASH_RULE_LINES: string[] = [
  'DOMAIN-SUFFIX,cmbchina.com,DIRECT',
  'DOMAIN-SUFFIX,cmbchina.cn,DIRECT',
  'DOMAIN-SUFFIX,cmbimg.com,DIRECT',
  'DOMAIN-SUFFIX,lianjia.com,DIRECT',
  'DOMAIN-SUFFIX,ziroom.com,DIRECT',
  'DOMAIN-SUFFIX,ke.com,DIRECT',
  'DOMAIN-SUFFIX,ljcdn.com,DIRECT',
  'DOMAIN-SUFFIX,95516.com,DIRECT',
  'DOMAIN-SUFFIX,ks-live.com,DIRECT',
  'DOMAIN-SUFFIX,aisee.tv,DIRECT',
  'DOMAIN-SUFFIX,gitv.tv,DIRECT',
  'DOMAIN-SUFFIX,agoda.com,DIRECT',
  'DOMAIN-SUFFIX,nuget.org,🚀 节点选择',
  'DOMAIN-SUFFIX,deepseek.com,DIRECT',
  'DOMAIN-KEYWORD,pikpak,DIRECT',
  'DOMAIN-SUFFIX,jpopsuki.eu,🚀 节点选择',
  'DOMAIN,assets.plex.tv,🚀 节点选择',
  'WILDCARD,*.plex.tv,DIRECT',
  'DOMAIN,plex.tv,DIRECT',
  'DOMAIN-SUFFIX,us-east-1.amazonaws.com,DIRECT',
  'DOMAIN-SUFFIX,synopsys.com,DIRECT',
  'DOMAIN-SUFFIX,githu.com,🚀 节点选择',
  'DOMAIN-SUFFIX,openrouter.ai,🤖 AI 平台',
  'DOMAIN-SUFFIX,javdb.com,🇭🇰 香港节点',
  'DOMAIN-SUFFIX,jdbstatic.com,🇭🇰 香港节点',
  'DOMAIN-SUFFIX,tarolink.top,🚀 节点选择',
  'DOMAIN-SUFFIX,notebooklm.google,🤖 AI 平台',
  'DOMAIN-SUFFIX,opencode.ai,🤖 AI 平台',
  'DOMAIN-SUFFIX,openkiri.zip,DIRECT',
  'DOMAIN-SUFFIX,nousresearch.com,🤖 AI 平台',
  'DOMAIN-KEYWORD,gov.hk,🇭🇰 香港节点',
  'DOMAIN-SUFFIX,mistral.ai,🚀 节点选择',
  'IP-CIDR,103.136.187.119/32,DIRECT',
  'IP-CIDR,43.167.28.186/32,DIRECT',
];

function stripCustomMeta(node: CustomNodeInput): SingboxOutbound {
  const { groups: _g, include_in_auto: _a, ...rest } = node;
  return rest;
}

function tuneOutboundDialer(node: SingboxOutbound): SingboxOutbound {
  // Note: Do NOT enable tcp_fast_open on China PPPoE WAN — middleboxes often drop SYN+DATA
  // causing a 200-300ms retransmit penalty. Keep TCP keep-alive warm instead.
  if (node.type === 'trojan' || node.type === 'vless') {
    return {
      tcp_keep_alive: '30s',
      tcp_keep_alive_interval: '10s',
      ...node,
    };
  }
  return node;
}

/** The node's server is a domain and nothing else decides how it is resolved. */
function preferIPv6(node: SingboxOutbound): SingboxOutbound {
  const server = typeof node.server === 'string' ? node.server.replace(/^\[|\]$/g, '') : '';
  if (!server || isIPv4(server) || isIPv6(server) || node.domain_resolver || node.detour) return node;
  return { ...node, domain_resolver: { server: 'dns_resolver', strategy: 'prefer_ipv6' } };
}

function uniqueStrings(lists: string[][]): string[] {
  const s = new Set<string>();
  for (const arr of lists) {
    for (const item of arr) {
      if (item) s.add(item);
    }
  }
  return [...s];
}

export function buildSingboxConfigWithMeta(opts: BuildConfigOptions): BuildConfigResult {
  const clientSubnet = opts.clientSubnet || '116.228.111.0/24';

  const customList = opts.customNodes || [];
  const airportWithMux = applyMultiplex(opts.airportNodes, opts.muxPolicy).map(tuneOutboundDialer);
  const customClean = applyMultiplex(customList.map(stripCustomMeta), opts.muxPolicy).map(tuneOutboundDialer);

  // Deduplicate tags across airport + custom nodes
  const dedupedNodes = deduplicateTags([...airportWithMux, ...customClean]);
  const allLeafNodes = opts.nodePreferIPv6 ? dedupedNodes.map(preferIPv6) : dedupedNodes;
  const airportCount = airportWithMux.length;
  const airportTags = allLeafNodes.slice(0, airportCount).map((n) => n.tag);
  const customTags = allLeafNodes.slice(airportCount).map((n) => n.tag);

  // 1. Auto anti-double-tunneling: exempt ALL proxy node domains, shared airport parent suffixes, and IPs!
  const proxyBypass = extractProxyNodeBypasses(allLeafNodes);

  // 2. Compile user VPN / extra proxy / homelab bypass entries
  const userBypass = compileDirectBypassEntries(opts.directBypassEntries || []);

  // 3. Compile custom rules (user rules first, optionally followed by migrated ShellCrash defaults)
  const effectiveRuleLines = [
    ...(opts.customRuleLines || []),
    ...(opts.includeDefaultRules === false ? [] : DEFAULT_SHELLCRASH_RULE_LINES),
  ];
  const compiledRules = compileRuleLines(effectiveRuleLines);

  // Extra group attachment from custom nodes
  const extraGroupMembers = new Map<string, string[]>();
  const autoIncludedCustomTags: string[] = [];
  customList.forEach((cn, idx) => {
    const tag = customTags[idx];
    if (!tag) return;
    if (cn.include_in_auto) autoIncludedCustomTags.push(tag);
    const groups = cn.groups && cn.groups.length > 0 ? cn.groups : ['👉 手动选择'];
    for (const g of groups) {
      const arr = extraGroupMembers.get(g) || [];
      arr.push(tag);
      extraGroupMembers.set(g, arr);
    }
  });

  const autoCandidates = [...airportTags, ...autoIncludedCustomTags];
  const manualCandidates = [...new Set([...customTags, ...airportTags])];
  const fallbackMember = manualCandidates.length > 0 ? manualCandidates : ['DIRECT'];
  const autoMembers = autoCandidates.length > 0 ? autoCandidates : fallbackMember;

  // Build region urltest groups
  const regionOutbounds: Record<string, unknown>[] = [];
  const activeRegionTags: string[] = [];
  for (const reg of REGION_DEFS) {
    const matched = autoCandidates.filter((t) => reg.re.test(t));
    const extras = extraGroupMembers.get(reg.tag) || [];
    const members = [...new Set([...extras, ...matched])];
    if (members.length > 0) {
      activeRegionTags.push(reg.tag);
      regionOutbounds.push({
        type: 'urltest',
        tag: reg.tag,
        outbounds: members,
        url: 'https://www.gstatic.com/generate_204',
        interval: '3m',
        tolerance: 30,
      });
    } else {
      regionOutbounds.push({
        type: 'selector',
        tag: reg.tag,
        outbounds: ['🚀 节点选择', ...fallbackMember.slice(0, 5)],
        default: '🚀 节点选择',
      });
    }
  }

  // Nodes with an IPv6 exit, for connections to raw IPv6 addresses. The test URL has no IPv4 address,
  // so a node that only claims IPv6 fails the test. Always present: custom rules may name the group.
  const ipv6Members = uniqueStrings([
    extraGroupMembers.get(IPV6_GROUP) || [],
    allLeafNodes.map((n) => n.tag).filter((t) => IPV6_NODE_RE.test(t)),
  ]);
  const ipv6Outbound: Record<string, unknown> =
    ipv6Members.length > 0
      ? {
          type: 'urltest',
          tag: IPV6_GROUP,
          outbounds: ipv6Members,
          url: 'https://ipv6.google.com/generate_204',
          interval: '3m',
          tolerance: 30,
        }
      : { type: 'selector', tag: IPV6_GROUP, outbounds: ['🚀 节点选择'], default: '🚀 节点选择' };

  const serviceSelector = (tag: string, defaults: string[]): Record<string, unknown> => {
    const extras = extraGroupMembers.get(tag) || [];
    const list = [...new Set([...defaults, ...extras, ...activeRegionTags, '👉 手动选择', 'DIRECT'])];
    return {
      type: 'selector',
      tag,
      outbounds: list,
      default: list[0],
      interrupt_exist_connections: true,
    };
  };

  const mainChoices = [...new Set(['♻️ 自动选择', '👉 手动选择', ...activeRegionTags, 'DIRECT'])];

  // 🧠 Anthropic: dedicated Claude exit. Members = nodes that declared this group in sources.conf first,
  // then every self-built node (selectable regardless of the groups it declares), then the defaults a
  // normal service group offers: the active region groups plus 🚀 节点选择 → 👉 手动选择 → DIRECT.
  const isRegionTag = (t: string) => REGION_DEFS.some((d) => d.tag === t);
  const anthropicMembers = [...new Set([
    ...(extraGroupMembers.get(ANTHROPIC_OUTBOUND) || []),
    ...customTags,
    ...REGION_DEFS.map((d) => d.tag),
    ...SERVICE_BASE_GROUPS,
    'DIRECT',
  ])].filter((m) => !isRegionTag(m) || activeRegionTags.includes(m));
  const anthropicGroup: Record<string, unknown> = {
    type: 'selector',
    tag: ANTHROPIC_OUTBOUND,
    outbounds: anthropicMembers.length > 0 ? anthropicMembers : ['DIRECT'],
    default: anthropicMembers[0] ?? 'DIRECT',
    interrupt_exist_connections: true,
  };

  const outbounds: Record<string, unknown>[] = [
    {
      type: 'selector',
      tag: '🚀 节点选择',
      outbounds: mainChoices,
      default: '♻️ 自动选择',
      interrupt_exist_connections: true,
    },
    {
      type: 'selector',
      tag: '👉 手动选择',
      outbounds: [...new Set([...(extraGroupMembers.get('👉 手动选择') || []), ...manualCandidates, 'DIRECT'])],
      interrupt_exist_connections: true,
    },
    {
      type: 'urltest',
      tag: '♻️ 自动选择',
      outbounds: autoMembers,
      url: 'https://www.gstatic.com/generate_204',
      interval: '3m',
      tolerance: 30,
    },
    serviceSelector('🤖 AI 平台', ['🇺🇸 美国节点', '🇯🇵 日本节点', '🇸🇬 新加坡节点', '🚀 节点选择']),
    anthropicGroup,
    serviceSelector('📹 油管视频', ['🚀 节点选择', '🇭🇰 香港节点', '🇯🇵 日本节点', '🇺🇸 美国节点']),
    serviceSelector('🎥 奈飞视频', ['🚀 节点选择', '🇸🇬 新加坡节点', '🇯🇵 日本节点', '🇺🇸 美国节点']),
    serviceSelector('📲 电报消息', ['🚀 节点选择', '🇸🇬 新加坡节点', '🇭🇰 香港节点']),
    serviceSelector('🇬 谷歌服务', ['🚀 节点选择', '🇺🇸 美国节点', '🇯🇵 日本节点']),
    serviceSelector('🍎 苹果服务', ['DIRECT', '🚀 节点选择']),
    serviceSelector('🪟 微软服务', ['DIRECT', '🚀 节点选择']),
    serviceSelector('🕹️ 游戏平台', ['DIRECT', '🚀 节点选择']),
    serviceSelector('🌍 国外媒体', ['🚀 节点选择']),
    serviceSelector('🐟 漏网之鱼', ['🚀 节点选择', 'DIRECT']),
    {
      type: 'selector',
      tag: '🎯 全球直连',
      outbounds: ['DIRECT', '🚀 节点选择'],
      default: 'DIRECT',
    },
    {
      type: 'selector',
      tag: 'GLOBAL',
      outbounds: ['🚀 节点选择', '👉 手动选择', 'DIRECT'],
      default: '🚀 节点选择',
    },
    ...regionOutbounds,
    ipv6Outbound,
    { type: 'direct', tag: 'DIRECT' },
    { type: 'block', tag: 'REJECT' },
    ...allLeafNodes,
  ];

  // Build anti-double-tunnel & VPN direct rules (highest priority after clash_mode & private IP!)
  const bypassRouteRules: Record<string, unknown>[] = [];
  const allDirectBypassDomains = uniqueStrings([proxyBypass.domains, userBypass.domains]);
  const allDirectBypassSuffixes = uniqueStrings([proxyBypass.suffixes, userBypass.suffixes]);
  const allDirectBypassRegexes = uniqueStrings([userBypass.regexes]);
  const allDirectBypassCidrs = uniqueStrings([proxyBypass.cidrs, userBypass.cidrs]);

  if (allDirectBypassDomains.length > 0) {
    bypassRouteRules.push({ domain: allDirectBypassDomains, outbound: 'DIRECT' });
  }
  if (allDirectBypassSuffixes.length > 0) {
    bypassRouteRules.push({ domain_suffix: allDirectBypassSuffixes, outbound: 'DIRECT' });
  }
  if (allDirectBypassRegexes.length > 0) {
    bypassRouteRules.push({ domain_regex: allDirectBypassRegexes, outbound: 'DIRECT' });
  }
  if (allDirectBypassCidrs.length > 0) {
    bypassRouteRules.push({ ip_cidr: allDirectBypassCidrs, outbound: 'DIRECT' });
  }

  // Custom proxy domain DNS rules (placed ahead of broad direct suffixes, e.g. assets.plex.tv vs *.plex.tv;
  // still never override anti-double-tunnel proxy servers or explicit directBypassEntries)
  const directBypassDomainSet = new Set(allDirectBypassDomains);
  const directBypassSuffixSet = new Set(allDirectBypassSuffixes);
  const proxyDnsDomains = compiledRules.proxyDnsDomains.filter(
    (d) =>
      !directBypassDomainSet.has(d) &&
      !allDirectBypassSuffixes.some((s) => d === s || d.endsWith(`.${s}`))
  );
  const proxyDnsSuffixes = compiledRules.proxyDnsSuffixes.filter(
    (s) =>
      !directBypassSuffixSet.has(s) &&
      !allDirectBypassSuffixes.some((b) => s === b || s.endsWith(`.${b}`))
  );
  const proxyDnsRegexes = compiledRules.proxyDnsRegexes;
  const customProxyDnsMatcher: Record<string, unknown> = {
    ...(proxyDnsDomains.length > 0 ? { domain: proxyDnsDomains } : {}),
    ...(proxyDnsSuffixes.length > 0 ? { domain_suffix: proxyDnsSuffixes } : {}),
    ...(proxyDnsRegexes.length > 0 ? { domain_regex: proxyDnsRegexes } : {}),
  };
  const customProxyDnsRules: Record<string, unknown>[] =
    Object.keys(customProxyDnsMatcher).length > 0
      ? [
          { ...customProxyDnsMatcher, query_type: ['A'], action: 'route', server: 'dns_fakeip', rewrite_ttl: 1 },
          { ...customProxyDnsMatcher, query_type: ['AAAA'], action: 'predefined', rcode: 'NOERROR' },
        ]
      : [];

  // Merge DNS FakeIP bypass lists: base + proxy nodes + VPN/direct bypasses + DIRECT custom rules
  const dnsDirectDomains = uniqueStrings([
    BASE_FAKEIP_BYPASS_DOMAINS,
    proxyBypass.domains,
    userBypass.domains,
    compiledRules.directDnsDomains,
  ]);
  const dnsDirectSuffixes = uniqueStrings([
    BASE_FAKEIP_BYPASS_SUFFIXES,
    proxyBypass.suffixes,
    userBypass.suffixes,
    compiledRules.directDnsSuffixes,
  ]);
  const dnsDirectRegexes = uniqueStrings([
    BASE_FAKEIP_BYPASS_REGEXES,
    userBypass.regexes,
    compiledRules.directDnsRegexes,
  ]);
  // Double-check only domain-kind rule-sets ever enter dns.rules
  const dnsDirectRuleSets = compiledRules.directDnsRuleSets.filter(
    (tag) => getRulesetByTag(tag)?.kind === 'domain'
  );

  // Assemble local rule_set list: 16 built-in sets (order preserved) + any on-demand custom rule-sets
  const requiredRulesets: RulesetEntry[] = [];
  const includedTags = new Set<string>();
  for (const rs of BUILTIN_RULESETS) {
    includedTags.add(rs.tag);
    requiredRulesets.push(rs);
  }
  for (const tag of compiledRules.referencedRuleSets) {
    if (includedTags.has(tag)) continue;
    const entry = getRulesetByTag(tag);
    if (!entry) continue;
    includedTags.add(entry.tag);
    requiredRulesets.push(entry);
  }

  const isEbpfMode = opts.proxyMode === 'ebpf';
  const baseDir = (opts.baseDir || '/data/other/mi-singbox').replace(/\/+$/, '');
  const bypassDir = (opts.bypassDir || `${baseDir}/etc`).replace(/\/+$/, '');
  const dnsHostsPaths = baseDir.startsWith('/mnt/other_vol')
    ? ['/etc/hosts']
    : ['/data/etc/custom_hosts', '/etc/hosts'];

  const ebpfExcludeMacs = (opts.bypassMacs || [])
    .map((m) => m.trim().toLowerCase())
    .filter((m) => /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(m));
  const ebpfExcludeCidrs = (opts.bypassIps || [])
    .map((ip) => ip.trim())
    .filter(Boolean)
    .map((ip) => (ip.includes('/') ? ip : ip.includes(':') ? `${ip}/128` : `${ip}/32`));

  const commonPorts = [...new Set(opts.commonPorts ?? DEFAULT_COMMON_PORTS)].filter(
    (p) => Number.isInteger(p) && p >= 1 && p <= 65535
  );
  const ebpfDataPlane = opts.ebpfDataPlane === 'socket_assign' ? 'socket_assign' : 'packet_rewrite';
  // The kernel lets the other ports pass before they cost a flow entry or lose their NAT mapping.
  // Only packet_rewrite can; the route rule below says the same for whatever still gets here.
  const kernelPorts = opts.commonPorts && ebpfDataPlane === 'packet_rewrite' ? commonPorts : [];

  const routeRules: Record<string, unknown>[] = [
    ...(isEbpfMode ? [{ inbound: ['ebpf-in'], port: 53, action: 'hijack-dns' }] : []),
    // FakeIP connections already have Destination rewritten to FQDN (ip_version == 0) before route.rules,
    // so requiring ip_version 4|6 restricts sniff to real-IP connections on common web/QUIC ports
    // (avoids stalling non-standard server-first ports & skips redundant sniff on FakeIP/domain traffic).
    {
      type: 'logical',
      mode: 'and',
      rules: [
        {
          type: 'logical',
          mode: 'or',
          rules: [
            { ip_version: 4 },
            { ip_version: 6 },
          ],
        },
        { port: [80, 443, 8080, 8443] },
        {
          domain_suffix: ['push.apple.com'],
          domain: ['Mijia Cloud'],
          invert: true,
        },
      ],
      action: 'sniff',
      timeout: '150ms',
    },
    { inbound: ['dns-in'], action: 'hijack-dns' },
    { clash_mode: 'Direct', outbound: 'DIRECT' },
    { clash_mode: 'Global', outbound: 'GLOBAL' },
    { ip_is_private: true, outbound: 'DIRECT' },
    // Standard VPN (WireGuard/IPsec/OpenVPN/Tailscale/ZeroTier), STUN/TURN (UU), & Cloudflare Tunnel ports always DIRECT
    { port: [500, 1194, 1701, 1723, 3478, 4500, 5349, 7844, 9993, 41641, 51820], outbound: 'DIRECT' },
    { source_port: [9993, 41641], outbound: 'DIRECT' },
    // Cloudflare Tunnel & NetEase UU control domains always DIRECT
    { domain_suffix: ['argotunnel.com', 'cftunnel.com', 'cfargotunnel.com', 'uu.163.com'], outbound: 'DIRECT' },
    // Proxy servers (anti-double-tunnel) & VPN gateways always DIRECT
    ...bypassRouteRules,
    // Anthropic / Claude: the highest-priority *domain* rules in the config. They sit ahead of user
    // custom rules, extra raw rules and every rule-set (ai.srs included), so nothing else can pull Claude
    // elsewhere. Outranking them are only the structural rules above: DNS hijack / sniff, clash_mode,
    // private IPs, VPN & Cloudflare Tunnel ports/domains, and the anti-double-tunnel DIRECT entries.
    {
      domain: ANTHROPIC_HOSTS,
      domain_suffix: ANTHROPIC_SUFFIXES,
      domain_keyword: ANTHROPIC_KEYWORDS,
      outbound: ANTHROPIC_OUTBOUND,
    },
    { ip_cidr: ANTHROPIC_CIDRS, outbound: ANTHROPIC_OUTBOUND },
    // User extra JSON rules & ordered custom rules (exact / wildcard / suffix / keyword / ip_cidr)
    ...(opts.extraRules || []),
    ...compiledRules.routeRules,
    // Binary .srs rule-sets
    { rule_set: ['private'], outbound: 'DIRECT' },
    // Real addresses on uncommon ports (P2P, WebRTC, other proxies) go DIRECT. FakeIP connections have
    // no ip_version here, their destination is a domain again, so they stay proxied on every port.
    ...(isEbpfMode && commonPorts.length > 0
      ? [
          {
            type: 'logical',
            mode: 'and',
            rules: [
              { inbound: ['ebpf-in'] },
              { type: 'logical', mode: 'or', rules: [{ ip_version: 4 }, { ip_version: 6 }] },
              { port: commonPorts, invert: true },
            ],
            outbound: 'DIRECT',
          },
        ]
      : []),
    // Under eBPF dual-stack (ipv6_proxy=true), IPv6 DNS (port 53) is hijacked and returns empty AAAA + IPv4 FakeIP
    // for proxied domains, while CN/direct/VPN/homelab IPv6 stays native DIRECT. The remaining overseas raw IPv6
    // (e.g. Android DoH bypassing port 53) needs a node with an IPv6 exit: an IPv4-only ([4]) one would hang.
    ...(isEbpfMode && opts.ipv6Proxy
      ? [
          { rule_set: ['cn', 'cnip'], ip_version: 6, outbound: '🎯 全球直连' },
          { inbound: ['ebpf-in'], ip_version: 6, outbound: IPV6_GROUP },
        ]
      : []),
    { rule_set: ['ai'], outbound: '🤖 AI 平台' },
    { rule_set: ['youtube'], outbound: '📹 油管视频' },
    { rule_set: ['netflix', 'netflixip'], outbound: '🎥 奈飞视频' },
    { domain_suffix: ['telegram.org', 't.me', 'telegra.ph', 'tdesktop.com'], outbound: '📲 电报消息' },
    { rule_set: ['telegramip'], outbound: '📲 电报消息' },
    { rule_set: ['media', 'mediaip'], outbound: '🌍 国外媒体' },
    { rule_set: ['google-cn'], outbound: '🇬 谷歌服务' },
    { rule_set: ['apple-cn'], outbound: '🍎 苹果服务' },
    { rule_set: ['microsoft-cn'], outbound: '🪟 微软服务' },
    { rule_set: ['games-cn'], outbound: '🎯 全球直连' },
    { rule_set: ['games'], outbound: '🕹️ 游戏平台' },
    { rule_set: ['cn', 'cnip'], outbound: '🎯 全球直连' },
    { rule_set: ['proxy'], outbound: '🚀 节点选择' },
  ];

  const inbounds: Record<string, unknown>[] = isEbpfMode
    ? [
        {
          type: 'mixed',
          tag: 'mixed-in',
          listen: '::',
          listen_port: 7890,
        },
        {
          type: 'ebpf',
          tag: 'ebpf-in',
          network: ['tcp', 'udp'],
          udp_timeout: '5m',
          tc_priority: 1,
          fakeip_icmp: 'reply',
          local: {
            enabled: false,
          },
          shared: {
            enabled: true,
            data_plane: ebpfDataPlane,
            dns_mode: 'respect_policy',
            interface: [opts.lanInterface || 'br-lan'],
            ipv6: Boolean(opts.ipv6Proxy),
            bypass_private_address: true,
            bypass_rule_set: ['cnip'],
            bypass_port: [500, 1194, 1701, 1723, 3478, 4500, 5349, 7844, 9993, 41641, 51820],
            ...(kernelPorts.length > 0 ? { proxy_port: kernelPorts } : {}),
            ...(ebpfExcludeMacs.length > 0 ? { exclude_mac_address: ebpfExcludeMacs } : {}),
            ...(ebpfExcludeCidrs.length > 0 ? { exclude_source_cidr: ebpfExcludeCidrs } : {}),
          },
        },
      ]
    : [
        {
          type: 'mixed',
          tag: 'mixed-in',
          listen: '::',
          listen_port: 7890,
        },
        {
          type: 'direct',
          tag: 'dns-in',
          listen: '::',
          listen_port: 1053,
        },
        {
          type: 'redirect',
          tag: 'redirect-in',
          listen: '::',
          listen_port: 7892,
        },
        {
          type: 'tproxy',
          tag: 'tproxy-in',
          listen: '::',
          listen_port: 7893,
          network: 'udp',
        },
      ];

  const config: Record<string, unknown> = {
    log: {
      // 每条连接的 info 日志会经 procd 写进 syslog；面板「日志」页不受此级别限制，可随时看到 debug
      level: 'warn',
      timestamp: true,
    },
    inbounds,
    dns: {
      servers: [
        {
          type: 'hosts',
          tag: 'dns_hosts',
          path: dnsHostsPaths,
          predefined: {
            localhost: ['127.0.0.1', '::1'],
            'time.android.com': '203.107.6.88',
            'time.facebook.com': '203.107.6.88',
          },
        },
        {
          type: 'udp',
          tag: 'dns_resolver',
          server: '223.5.5.5',
          server_port: 53,
          routing_mark: 7894,
        },
        {
          type: 'udp',
          tag: 'dns_direct',
          server: '223.5.5.5',
          server_port: 53,
          routing_mark: 7894,
        },
        {
          type: 'https',
          tag: 'dns_proxy',
          server: 'cloudflare-dns.com',
          server_port: 443,
          routing_mark: 7894,
          detour: '🚀 节点选择',
          domain_resolver: 'dns_resolver',
        },
        {
          type: 'fakeip',
          tag: 'dns_fakeip',
          inet4_range: '198.18.0.0/15',
          inet6_range: 'fc00::/16',
        },
      ],
      rules: [
        { preferred_by: 'dns_hosts', action: 'route', server: 'dns_hosts' },
        { clash_mode: 'Direct', action: 'route', server: 'dns_direct' },
        // Cloudflare Tunnel (IPv6 NAS cloudflared): MUST resolve real SRV + real IPv6 AAAA via DoH (AliDNS drops AAAA!)
        { domain_suffix: ['argotunnel.com', 'cftunnel.com', 'cfargotunnel.com'], action: 'route', server: 'dns_proxy' },
        { domain_suffix: ['services.googleapis.cn'], query_type: ['A'], action: 'route', server: 'dns_fakeip', rewrite_ttl: 1 },
        // Custom proxy domains take precedence over broad direct suffixes (e.g. assets.plex.tv vs *.plex.tv)
        ...customProxyDnsRules,
        { domain: dnsDirectDomains, action: 'route', server: 'dns_direct' },
        { domain_suffix: dnsDirectSuffixes, action: 'route', server: 'dns_direct' },
        ...(dnsDirectRegexes.length > 0 ? [{ domain_regex: dnsDirectRegexes, action: 'route', server: 'dns_direct' }] : []),
        ...(dnsDirectRuleSets.length > 0 ? [{ rule_set: dnsDirectRuleSets, action: 'route', server: 'dns_direct' }] : []),
        { clash_mode: 'Global', query_type: ['A'], action: 'route', server: 'dns_fakeip', rewrite_ttl: 1 },
        { clash_mode: 'Global', query_type: ['AAAA'], action: 'predefined', rcode: 'NOERROR' },
        { rule_set: ['private'], action: 'route', server: 'dns_direct' },
        // Block AAAA for CN domains (force IPv4 while preserving native IPv6 for argotunnel, private/LAN & homelab domains)
        { rule_set: ['cn'], query_type: ['AAAA'], action: 'predefined', rcode: 'NOERROR' },
        { rule_set: ['cn'], action: 'route', server: 'dns_direct' },
        // Anthropic / Claude: FakeIP immediately, so the route matchers above see the domain
        // (otherwise these hosts fall into the 1500ms long-tail evaluate and may resolve to a real IP).
        {
          domain: ANTHROPIC_HOSTS,
          domain_suffix: ANTHROPIC_SUFFIXES,
          domain_keyword: ANTHROPIC_KEYWORDS,
          query_type: ['A'],
          action: 'route',
          server: 'dns_fakeip',
          rewrite_ttl: 1,
        },
        // Known proxy rule-sets: immediate FakeIP (0ms, zero DNS leak, outbound receives FQDN)
        {
          rule_set: ['ai', 'youtube', 'netflix', 'media', 'games', 'proxy'],
          query_type: ['A'],
          action: 'route',
          server: 'dns_fakeip',
          rewrite_ttl: 1,
        },
        // Long-tail domains: evaluate on dns_direct; return real IP if it resolves to CN IP, else fall back to FakeIP
        { query_type: ['A'], action: 'evaluate', server: 'dns_direct', timeout: '1500ms' },
        { query_type: ['A'], match_response: true, rule_set: ['cnip'], action: 'respond' },
        { query_type: ['A'], action: 'route', server: 'dns_fakeip', rewrite_ttl: 1 },
        // Clean empty AAAA for non-direct domains (prevents IPv6 leak/blackhole while preserving native IPv6 for direct & Cloudflare Tunnel!)
        { query_type: ['AAAA'], action: 'predefined', rcode: 'NOERROR' },
      ],
      final: 'dns_proxy',
      client_subnet: clientSubnet,
      reverse_mapping: true,
    },
    outbounds,
    route: {
      default_domain_resolver: 'dns_resolver',
      default_mark: 7894,
      auto_detect_interface: false,
      final: '🐟 漏网之鱼',
      rules: routeRules,
      // Always use local binary rule_sets (pre-downloaded by update.sh); never type:"remote"
      rule_set: requiredRulesets.map((rs) => ({
        tag: rs.tag,
        type: 'local',
        format: 'binary',
        path: `./ruleset/${rs.localFile}`,
      })),
    },
    experimental: {
      clash_api: {
        external_controller: '0.0.0.0:9999',
        external_ui: 'ui',
        secret: opts.clashSecret || '',
        default_mode: 'Rule',
      },
      cache_file: {
        enabled: true,
        path: './data/cache.db',
        store_fakeip: true,
        store_dns: true,
      },
      traffic_stats: {
        enabled: opts.statsEnabled ?? true,
        path: './data/traffic_stats.json.gz',
        flush_interval: '5m',
        retention_days: 30,
        max_targets_per_day: 3000,
        update_script: `${baseDir}/scripts/update.sh`,
        bypass_dir: bypassDir,
        config_path: `${baseDir}/etc/config.json`,
      },
    },
  };

  return {
    config,
    warnings: compiledRules.warnings,
    requiredRulesets,
  };
}

export function buildSingboxConfig(opts: BuildConfigOptions): Record<string, unknown> {
  return buildSingboxConfigWithMeta(opts).config;
}
