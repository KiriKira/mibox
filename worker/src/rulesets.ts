export type RulesetKind = 'domain' | 'ip';

export interface RulesetSource {
  id: string;
  label: string;
  baseUrl: string;
  fallbackBaseUrl?: string;
}

export interface RulesetEntry {
  tag: string;
  aliases?: string[];
  source: string;
  /** Path relative to the source's baseUrl */
  path: string;
  /** Local filename under /data/other/mi-singbox/ruleset/ */
  localFile: string;
  kind: RulesetKind;
  category: string;
  label: string;
  /** Included in default route.rule_set even without explicit custom RULE-SET reference */
  builtin?: boolean;
  /** Default download detour metadata (kept for source/tool reference; runtime uses type=local) */
  detour?: string;
}

export const DEFAULT_RULESET_SOURCE = 'dustinwin';

/**
 * Pluggable ruleset upstream source table.
 * Swap or add sources here without hardcoding URLs in catalog entries.
 */
export const RULESET_SOURCES: Record<string, RulesetSource> = {
  dustinwin: {
    id: 'dustinwin',
    label: 'DustinWin ruleset_geodata (sing-box-ruleset)',
    baseUrl: 'https://testingcf.jsdelivr.net/gh/DustinWin/ruleset_geodata@sing-box-ruleset',
    fallbackBaseUrl: 'https://raw.githubusercontent.com/DustinWin/ruleset_geodata/sing-box-ruleset',
  },
};

/**
 * Single source of truth for all supported binary (.srs) rulesets.
 * The 16 `builtin: true` entries preserve exact original tags, filenames, and ordering.
 */
export const RULESET_CATALOG: readonly RulesetEntry[] = [
  // --- 16 existing built-in sets (order & filenames preserved for backward compatibility) ---
  {
    tag: 'private',
    aliases: ['lan', 'local'],
    source: 'dustinwin',
    path: 'private.srs',
    localFile: 'private.srs',
    kind: 'domain',
    category: '基础分流',
    label: '私有与局域网域名',
    builtin: true,
    detour: 'DIRECT',
  },
  {
    tag: 'cn',
    aliases: ['china', 'geolocation-cn'],
    source: 'dustinwin',
    path: 'cn.srs',
    localFile: 'cn.srs',
    kind: 'domain',
    category: '基础分流',
    label: '中国大陆域名',
    builtin: true,
    detour: 'DIRECT',
  },
  {
    tag: 'cnip',
    aliases: ['cn', 'china', 'geoip-cn'],
    source: 'dustinwin',
    path: 'cnip.srs',
    localFile: 'cnip.srs',
    kind: 'ip',
    category: 'IP 规则集',
    label: '中国大陆 IP 段',
    builtin: true,
    detour: 'DIRECT',
  },
  {
    tag: 'ai',
    aliases: ['category-ai-!cn', 'openai'],
    source: 'dustinwin',
    path: 'ai.srs',
    localFile: 'ai.srs',
    kind: 'domain',
    category: 'AI 与服务',
    label: 'AI 平台 (OpenAI / Claude 等)',
    builtin: true,
    detour: '🚀 节点选择',
  },
  {
    tag: 'youtube',
    aliases: ['ytb'],
    source: 'dustinwin',
    path: 'youtube.srs',
    localFile: 'youtube.srs',
    kind: 'domain',
    category: '流媒体',
    label: 'YouTube 视频',
    builtin: true,
    detour: '🚀 节点选择',
  },
  {
    tag: 'netflix',
    aliases: ['nf'],
    source: 'dustinwin',
    path: 'netflix.srs',
    localFile: 'netflix.srs',
    kind: 'domain',
    category: '流媒体',
    label: 'Netflix 域名',
    builtin: true,
    detour: '🚀 节点选择',
  },
  {
    tag: 'netflixip',
    aliases: ['netflix', 'nf'],
    source: 'dustinwin',
    path: 'netflixip.srs',
    localFile: 'netflixip.srs',
    kind: 'ip',
    category: 'IP 规则集',
    label: 'Netflix IP 段',
    builtin: true,
    detour: '🚀 节点选择',
  },
  {
    tag: 'telegramip',
    aliases: ['telegram', 'tg'],
    source: 'dustinwin',
    path: 'telegramip.srs',
    localFile: 'telegramip.srs',
    kind: 'ip',
    category: 'IP 规则集',
    label: 'Telegram IP 段',
    builtin: true,
    detour: '🚀 节点选择',
  },
  {
    tag: 'media',
    aliases: ['streaming'],
    source: 'dustinwin',
    path: 'media.srs',
    localFile: 'media.srs',
    kind: 'domain',
    category: '流媒体',
    label: '国外流媒体域名',
    builtin: true,
    detour: '🚀 节点选择',
  },
  {
    tag: 'mediaip',
    aliases: ['media', 'streaming'],
    source: 'dustinwin',
    path: 'mediaip.srs',
    localFile: 'mediaip.srs',
    kind: 'ip',
    category: 'IP 规则集',
    label: '国外流媒体 IP 段',
    builtin: true,
    detour: '🚀 节点选择',
  },
  {
    tag: 'google-cn',
    aliases: ['google@cn'],
    source: 'dustinwin',
    path: 'google-cn.srs',
    localFile: 'google-cn.srs',
    kind: 'domain',
    category: '科技与大厂',
    label: '谷歌中国直连',
    builtin: true,
    detour: 'DIRECT',
  },
  {
    tag: 'apple-cn',
    aliases: ['apple@cn'],
    source: 'dustinwin',
    path: 'apple-cn.srs',
    localFile: 'apple-cn.srs',
    kind: 'domain',
    category: '科技与大厂',
    label: '苹果国内直连',
    builtin: true,
    detour: 'DIRECT',
  },
  {
    tag: 'microsoft-cn',
    aliases: ['microsoft@cn', 'ms-cn'],
    source: 'dustinwin',
    path: 'microsoft-cn.srs',
    localFile: 'microsoft-cn.srs',
    kind: 'domain',
    category: '科技与大厂',
    label: '微软国内直连',
    builtin: true,
    detour: 'DIRECT',
  },
  {
    tag: 'games-cn',
    aliases: ['category-games@cn'],
    source: 'dustinwin',
    path: 'games-cn.srs',
    localFile: 'games-cn.srs',
    kind: 'domain',
    category: '游戏',
    label: '国内游戏直连',
    builtin: true,
    detour: 'DIRECT',
  },
  {
    tag: 'games',
    aliases: ['category-games'],
    source: 'dustinwin',
    path: 'games.srs',
    localFile: 'games.srs',
    kind: 'domain',
    category: '游戏',
    label: '海外游戏平台',
    builtin: true,
    detour: '🚀 节点选择',
  },
  {
    tag: 'proxy',
    aliases: ['geolocation-!cn', 'proxy-domain'],
    source: 'dustinwin',
    path: 'proxy.srs',
    localFile: 'proxy.srs',
    kind: 'domain',
    category: '基础分流',
    label: '代理域名列表',
    builtin: true,
    detour: '🚀 节点选择',
  },

  // --- Additional DustinWin catalog sets (available on-demand via RULE-SET / GEOSITE / GEOIP) ---
  {
    tag: 'ads',
    aliases: ['category-ads-all', 'category-ads', 'reject'],
    source: 'dustinwin',
    path: 'ads.srs',
    localFile: 'ads.srs',
    kind: 'domain',
    category: '拦截过滤',
    label: '广告与追踪拦截',
  },
  {
    tag: 'appletv',
    aliases: ['apple-tv', 'appletv+'],
    source: 'dustinwin',
    path: 'appletv.srs',
    localFile: 'appletv.srs',
    kind: 'domain',
    category: '流媒体',
    label: 'Apple TV+',
  },
  {
    tag: 'applications',
    aliases: ['apps', 'direct-apps'],
    source: 'dustinwin',
    path: 'applications.srs',
    localFile: 'applications.srs',
    kind: 'domain',
    category: '工具与网络',
    label: '常见直连客户端应用',
  },
  {
    tag: 'bilibili',
    aliases: ['bili'],
    source: 'dustinwin',
    path: 'bilibili.srs',
    localFile: 'bilibili.srs',
    kind: 'domain',
    category: '流媒体',
    label: '哔哩哔哩 (Bilibili)',
  },
  {
    tag: 'cn-lite',
    aliases: ['china-lite'],
    source: 'dustinwin',
    path: 'cn-lite.srs',
    localFile: 'cn-lite.srs',
    kind: 'domain',
    category: '基础分流',
    label: '中国大陆域名 (精简)',
  },
  {
    tag: 'disney',
    aliases: ['disney+', 'disneyplus'],
    source: 'dustinwin',
    path: 'disney.srs',
    localFile: 'disney.srs',
    kind: 'domain',
    category: '流媒体',
    label: 'Disney+',
  },
  {
    tag: 'fakeip-filter-lite',
    aliases: ['fakeip-lite'],
    source: 'dustinwin',
    path: 'fakeip-filter-lite.srs',
    localFile: 'fakeip-filter-lite.srs',
    kind: 'domain',
    category: '工具与网络',
    label: 'FakeIP 过滤列表 (精简)',
  },
  {
    tag: 'fakeip-filter',
    aliases: ['fakeip'],
    source: 'dustinwin',
    path: 'fakeip-filter.srs',
    localFile: 'fakeip-filter.srs',
    kind: 'domain',
    category: '工具与网络',
    label: 'FakeIP 过滤列表',
  },
  {
    tag: 'gfw',
    aliases: ['gfwlist'],
    source: 'dustinwin',
    path: 'gfw.srs',
    localFile: 'gfw.srs',
    kind: 'domain',
    category: '基础分流',
    label: 'GFW 代理列表',
  },
  {
    tag: 'max',
    aliases: ['hbo', 'hbomax'],
    source: 'dustinwin',
    path: 'max.srs',
    localFile: 'max.srs',
    kind: 'domain',
    category: '流媒体',
    label: 'Max (HBO)',
  },
  {
    tag: 'networktest',
    aliases: ['speedtest'],
    source: 'dustinwin',
    path: 'networktest.srs',
    localFile: 'networktest.srs',
    kind: 'domain',
    category: '工具与网络',
    label: '网络测速 (Speedtest 等)',
  },
  {
    tag: 'primevideo',
    aliases: ['prime-video', 'amazon-video'],
    source: 'dustinwin',
    path: 'primevideo.srs',
    localFile: 'primevideo.srs',
    kind: 'domain',
    category: '流媒体',
    label: 'Amazon Prime Video',
  },
  {
    tag: 'privateip',
    aliases: ['private', 'lan', 'geoip-private'],
    source: 'dustinwin',
    path: 'privateip.srs',
    localFile: 'privateip.srs',
    kind: 'ip',
    category: 'IP 规则集',
    label: '私有与局域网 IP 段',
  },
  {
    tag: 'spotify',
    source: 'dustinwin',
    path: 'spotify.srs',
    localFile: 'spotify.srs',
    kind: 'domain',
    category: '流媒体',
    label: 'Spotify 音乐',
  },
  {
    tag: 'tiktok',
    aliases: ['bytedance-overseas'],
    source: 'dustinwin',
    path: 'tiktok.srs',
    localFile: 'tiktok.srs',
    kind: 'domain',
    category: '流媒体',
    label: 'TikTok',
  },
  {
    tag: 'tld-proxy',
    aliases: ['tld-!cn'],
    source: 'dustinwin',
    path: 'tld-proxy.srs',
    localFile: 'tld-proxy.srs',
    kind: 'domain',
    category: '基础分流',
    label: '代理顶级域名 (TLD)',
  },
  {
    tag: 'trackerslist',
    aliases: ['trackers', 'bt-trackers'],
    source: 'dustinwin',
    path: 'trackerslist.srs',
    localFile: 'trackerslist.srs',
    kind: 'domain',
    category: '工具与网络',
    label: 'BT Trackers 列表',
  },
];

export const BUILTIN_RULESETS: readonly RulesetEntry[] = RULESET_CATALOG.filter((e) => e.builtin);

const BY_TAG = new Map<string, RulesetEntry>();
const BY_LOCAL_FILE = new Map<string, RulesetEntry>();
for (const entry of RULESET_CATALOG) {
  BY_TAG.set(entry.tag.toLowerCase(), entry);
  BY_LOCAL_FILE.set(entry.localFile.toLowerCase(), entry);
}

export function getRulesetByTag(tag: string): RulesetEntry | undefined {
  return BY_TAG.get(tag.trim().toLowerCase());
}

export function getRulesetByFile(file: string): RulesetEntry | undefined {
  return BY_LOCAL_FILE.get(file.trim().toLowerCase());
}

/**
 * Resolve a ruleset name (tag or alias) against the whitelist catalog.
 * - Exact canonical tag match always takes precedence over aliases.
 * - Optional `kindFilter` constrains lookup for GEOSITE ('domain') and GEOIP ('ip').
 * - Strips optional `geosite:` / `geosite-` / `geoip:` / `geoip-` prefix and `.srs` suffix.
 */
export function resolveRuleset(rawName: string, kindFilter?: RulesetKind): RulesetEntry | undefined {
  let key = rawName.trim().toLowerCase();
  if (!key) return undefined;
  if (key.endsWith('.srs')) {
    key = key.slice(0, -4);
  }
  const stripped =
    kindFilter === 'domain'
      ? key.replace(/^geosite[:\-]/, '')
      : kindFilter === 'ip'
      ? key.replace(/^geoip[:\-]/, '')
      : key;

  // 1. Exact canonical tag match
  const exact = BY_TAG.get(stripped) || BY_TAG.get(key);
  if (exact && (!kindFilter || exact.kind === kindFilter)) {
    return exact;
  }

  // 2. Alias match (respecting kindFilter if specified)
  for (const entry of RULESET_CATALOG) {
    if (kindFilter && entry.kind !== kindFilter) continue;
    if (!entry.aliases) continue;
    for (const alias of entry.aliases) {
      const a = alias.toLowerCase();
      if (a === stripped || a === key) {
        return entry;
      }
    }
  }

  return undefined;
}

export function resolveRulesetUrls(
  entry: RulesetEntry,
  baseUrlOverride?: string
): { primaryUrl: string; fallbackUrl?: string } {
  const src = RULESET_SOURCES[entry.source] || RULESET_SOURCES[DEFAULT_RULESET_SOURCE];
  const primaryBase = (
    entry.source === DEFAULT_RULESET_SOURCE && baseUrlOverride ? baseUrlOverride : src.baseUrl
  ).replace(/\/+$/, '');
  const cleanPath = entry.path.replace(/^\/+/, '');
  const primaryUrl = `${primaryBase}/${cleanPath}`;
  const fallbackUrl = src.fallbackBaseUrl
    ? `${src.fallbackBaseUrl.replace(/\/+$/, '')}/${cleanPath}`
    : undefined;
  return { primaryUrl, fallbackUrl };
}
