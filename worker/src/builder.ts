import { applyMultiplex, deduplicateTags, type CustomNodeInput, type MuxPolicy, type SingboxOutbound } from './parser.ts';

export interface BuildConfigOptions {
  airportNodes: SingboxOutbound[];
  customNodes?: CustomNodeInput[];
  clashSecret?: string;
  rulesetBaseUrl?: string;
  rulesetMode?: 'local' | 'remote';
  clientSubnet?: string;
  muxPolicy?: MuxPolicy;
  extraRules?: Record<string, unknown>[];
  statsEnabled?: boolean;
}

const REGION_DEFS: Array<{ tag: string; re: RegExp }> = [
  { tag: '🇭🇰 香港节点', re: /香港|HK|Hong\s*Kong|🇭🇰/i },
  { tag: '🇹🇼 台湾节点', re: /台湾|台灣|TW|Taiwan|🇹🇼/i },
  { tag: '🇯🇵 日本节点', re: /日本|JP|Japan|Tokyo|Osaka|🇯🇵/i },
  { tag: '🇸🇬 新加坡节点', re: /新加坡|狮城|SG|Singapore|🇸🇬/i },
  { tag: '🇺🇸 美国节点', re: /美国|美國|US|United\s*States|Los\s*Angeles|San\s*Jose|Seattle|🇺🇸/i },
];

const RULESET_LIST: Array<{ tag: string; file: string; detour: string }> = [
  { tag: 'private', file: 'private.srs', detour: 'DIRECT' },
  { tag: 'cn', file: 'cn.srs', detour: 'DIRECT' },
  { tag: 'cnip', file: 'cnip.srs', detour: 'DIRECT' },
  { tag: 'ai', file: 'ai.srs', detour: '🚀 节点选择' },
  { tag: 'youtube', file: 'youtube.srs', detour: '🚀 节点选择' },
  { tag: 'netflix', file: 'netflix.srs', detour: '🚀 节点选择' },
  { tag: 'netflixip', file: 'netflixip.srs', detour: '🚀 节点选择' },
  { tag: 'telegramip', file: 'telegramip.srs', detour: '🚀 节点选择' },
  { tag: 'media', file: 'media.srs', detour: '🚀 节点选择' },
  { tag: 'mediaip', file: 'mediaip.srs', detour: '🚀 节点选择' },
  { tag: 'google-cn', file: 'google-cn.srs', detour: 'DIRECT' },
  { tag: 'apple-cn', file: 'apple-cn.srs', detour: 'DIRECT' },
  { tag: 'microsoft-cn', file: 'microsoft-cn.srs', detour: 'DIRECT' },
  { tag: 'games-cn', file: 'games-cn.srs', detour: 'DIRECT' },
  { tag: 'games', file: 'games.srs', detour: '🚀 节点选择' },
  { tag: 'proxy', file: 'proxy.srs', detour: '🚀 节点选择' },
];

const FAKEIP_BYPASS_DOMAINS = [
  'time-ios.apple.com',
  'time1.cloud.tencent.com',
  'music.163.com',
  'y.qq.com',
  'localhost.ptlogin2.qq.com',
  'localhost.sec.qq.com',
  'xnotify.xboxlive.com',
  'proxy.golang.org',
  'mesu.apple.com',
  'swscan.apple.com',
  'swquery.apple.com',
  'swdownload.apple.com',
  'swcdn.apple.com',
  'swdist.apple.com',
  'lens.l.google.com',
  'na.b.g-tun.com',
];

const FAKEIP_BYPASS_SUFFIXES = [
  'kiri.homes',
  'openkiri.zip',
  'lan',
  'localdomain',
  'localhost',
  'local',
  'home.arpa',
  'miwifi.com',
  'time.edu.cn',
  'ntp.org.cn',
  'pool.ntp.org',
  'msftconnecttest.com',
  'msftncsi.com',
  'steamcontent.com',
  'srv.nintendo.net',
  'n.n.srv.nintendo.net',
  'cdn.nintendo.net',
  'battle.net',
  'battlenet.com.cn',
  'mcdn.bilivideo.cn',
  'market.xiaomi.com',
  'cmbchina.com',
  'cmbimg.com',
  'oray.com',
  'orayimg.com',
];

const DEFAULT_CUSTOM_RULES: Record<string, unknown>[] = [
  {
    domain_suffix: [
      'cmbchina.com',
      'cmbchina.cn',
      'cmbimg.com',
      'lianjia.com',
      'ziroom.com',
      'ke.com',
      'ljcdn.com',
      '95516.com',
      'ks-live.com',
      'aisee.tv',
      'gitv.tv',
      'agoda.com',
      'deepseek.com',
      'us-east-1.amazonaws.com',
      'synopsys.com',
      'openkiri.zip',
      'kiri.homes',
    ],
    outbound: 'DIRECT',
  },
  { domain_keyword: ['pikpak'], outbound: 'DIRECT' },
  { domain: ['assets.plex.tv'], outbound: '🚀 节点选择' },
  { domain_suffix: ['plex.tv'], outbound: 'DIRECT' },
  {
    domain_suffix: ['openrouter.ai', 'notebooklm.google', 'opencode.ai', 'nousresearch.com'],
    outbound: '🤖 AI 平台',
  },
  { domain_suffix: ['javdb.com', 'jdbstatic.com'], outbound: '🇭🇰 香港节点' },
  { domain_keyword: ['gov.hk'], outbound: '🇭🇰 香港节点' },
  {
    domain_suffix: ['nuget.org', 'jpopsuki.eu', 'tarolink.top', 'mistral.ai'],
    outbound: '🚀 节点选择',
  },
];

function stripCustomMeta(node: CustomNodeInput): SingboxOutbound {
  const { groups: _g, include_in_auto: _a, ...rest } = node;
  return rest;
}

function tuneOutboundDialer(node: SingboxOutbound): SingboxOutbound {
  // Note: Do NOT blindly enable tcp_fast_open on China PPPoE WAN — middleboxes often drop SYN+DATA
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

export function buildSingboxConfig(opts: BuildConfigOptions): Record<string, unknown> {
  const rulesetBase = (opts.rulesetBaseUrl || 'https://testingcf.jsdelivr.net/gh/DustinWin/ruleset_geodata@sing-box-ruleset').replace(/\/+$/, '');
  const clientSubnet = opts.clientSubnet || '116.228.111.0/24';

  const customList = opts.customNodes || [];
  const airportWithMux = applyMultiplex(opts.airportNodes, opts.muxPolicy).map(tuneOutboundDialer);
  const customClean = applyMultiplex(customList.map(stripCustomMeta), opts.muxPolicy).map(tuneOutboundDialer);

  // Deduplicate tags across airport + custom nodes
  const allLeafNodes = deduplicateTags([...airportWithMux, ...customClean]);
  const airportCount = airportWithMux.length;
  const airportTags = allLeafNodes.slice(0, airportCount).map((n) => n.tag);
  const customTags = allLeafNodes.slice(airportCount).map((n) => n.tag);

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

  // Build region urltest groups (only include non-empty regions, fallback to autoMembers so rules never reference missing tags)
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
      // Keep selector pointing to main selector so rules referencing region tag never break config check
      regionOutbounds.push({
        type: 'selector',
        tag: reg.tag,
        outbounds: ['🚀 节点选择', ...fallbackMember.slice(0, 5)],
        default: '🚀 节点选择',
      });
    }
  }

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

  // Collect custom node server IPs so router never loops back into proxy
  const customDirectIPs: string[] = [];
  for (const n of customClean) {
    if (typeof n.server === 'string' && /^\d{1,3}(\.\d{1,3}){3}$/.test(n.server)) {
      customDirectIPs.push(`${n.server}/32`);
    }
  }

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
    { type: 'direct', tag: 'DIRECT' },
    { type: 'block', tag: 'REJECT' },
    ...allLeafNodes,
  ];

  const routeRules: Record<string, unknown>[] = [
    // FakeIP (198.18.0.0/15) already provides exact domain via reverse_mapping —
    // only sniff non-FakeIP connections (saves TLS peek/parse on ~95% of LAN traffic)
    {
      ip_cidr: ['198.18.0.0/15'],
      domain_suffix: ['push.apple.com'],
      domain: ['Mijia Cloud'],
      invert: true,
      action: 'sniff',
      timeout: '300ms',
    },
    { inbound: ['dns-in'], action: 'hijack-dns' },
    { clash_mode: 'Direct', outbound: 'DIRECT' },
    { clash_mode: 'Global', outbound: 'GLOBAL' },
    { ip_is_private: true, outbound: 'DIRECT' },
    ...(customDirectIPs.length > 0 ? [{ ip_cidr: customDirectIPs, outbound: 'DIRECT' }] : []),
    ...(opts.extraRules || []),
    ...DEFAULT_CUSTOM_RULES,
    { rule_set: ['private'], outbound: 'DIRECT' },
    { rule_set: ['ai'], outbound: '🤖 AI 平台' },
    { rule_set: ['youtube'], outbound: '📹 油管视频' },
    { rule_set: ['netflix', 'netflixip'], outbound: '🎥 奈飞视频' },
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

  return {
    log: {
      level: 'info',
      timestamp: true,
    },
    inbounds: [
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
    ],
    dns: {
      servers: [
        {
          type: 'hosts',
          tag: 'dns_hosts',
          path: ['/data/etc/custom_hosts', '/etc/hosts'],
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
        { domain_suffix: ['services.googleapis.cn'], query_type: ['A', 'AAAA'], action: 'route', server: 'dns_fakeip', rewrite_ttl: 1 },
        { domain: FAKEIP_BYPASS_DOMAINS, action: 'route', server: 'dns_direct' },
        { domain_suffix: FAKEIP_BYPASS_SUFFIXES, action: 'route', server: 'dns_direct' },
        { clash_mode: 'Global', query_type: ['A', 'AAAA'], action: 'route', server: 'dns_fakeip', rewrite_ttl: 1 },
        { rule_set: ['cn', 'private'], action: 'route', server: 'dns_direct' },
        { query_type: ['A', 'AAAA'], action: 'route', server: 'dns_fakeip', rewrite_ttl: 1 },
      ],
      final: 'dns_proxy',
      strategy: 'ipv4_only',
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
      rule_set: RULESET_LIST.map((rs) =>
        (opts.rulesetMode || 'local') === 'remote'
          ? {
              tag: rs.tag,
              type: 'remote',
              format: 'binary',
              url: `${rulesetBase}/${rs.file}`,
              download_detour: rs.detour,
              update_interval: '24h',
            }
          : {
              tag: rs.tag,
              type: 'local',
              format: 'binary',
              path: `./ruleset/${rs.file}`,
            }
      ),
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
        update_script: '/data/other/mi-singbox/scripts/update.sh',
        bypass_dir: '/data/other/mi-singbox/etc',
        config_path: '/data/other/mi-singbox/etc/config.json',
      },
    },
  };
}
