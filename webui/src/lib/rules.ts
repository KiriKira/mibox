// Reading, writing and searching custom_rules.conf lines. No DOM, no network.
import type { ParsedRuleLine, RuleInputType, RulesetCatalogItem } from '../api';

export const DEFAULT_PROXY = '🚀 节点选择';
export const DEFAULT_DIRECT = '🎯 全球直连';

const KNOWN_RULE_TYPES = new Set([
  'RULE-SET',
  'GEOSITE',
  'GEOIP',
  'DOMAIN',
  'DOMAIN-SUFFIX',
  'DOMAIN-KEYWORD',
  'DOMAIN-REGEX',
  'DOMAIN-WILDCARD',
  'WILDCARD',
  'IP-CIDR',
  'IP-CIDR6',
  'IP',
]);

export const RULE_TYPES: Array<{ value: RuleInputType; label: string; placeholder: string }> = [
  { value: 'RULE-SET', label: '规则集', placeholder: '搜索规则集，例如 ai、广告、cnip' },
  { value: 'DOMAIN-SUFFIX', label: '域名及子域名', placeholder: '例如 cmbchina.com' },
  { value: 'DOMAIN', label: '完整域名', placeholder: '例如 assets.plex.tv' },
  { value: 'DOMAIN-KEYWORD', label: '域名关键词', placeholder: '例如 gov.hk' },
  { value: 'WILDCARD', label: '通配符', placeholder: '例如 *.plex.tv 或 vpn-*.corp.com' },
  { value: 'IP-CIDR', label: 'IP 或网段', placeholder: '例如 103.136.187.119/32' },
];

type FallbackTuple = [
  tag: string,
  label: string,
  category: string,
  kind: 'domain' | 'ip',
  builtin: boolean,
  aliases?: string[],
];

const FALLBACK_TUPLES: FallbackTuple[] = [
  ['private', '私有与局域网域名', '基础分流', 'domain', true, ['lan', 'local']],
  ['cn', '中国大陆域名', '基础分流', 'domain', true, ['china', 'geolocation-cn']],
  ['cnip', '中国大陆 IP 段', 'IP 规则集', 'ip', true, ['cn', 'china', 'geoip-cn']],
  ['ai', 'AI 平台 (OpenAI / Claude 等)', 'AI 与服务', 'domain', true, ['category-ai-!cn', 'openai']],
  ['youtube', 'YouTube 视频', '流媒体', 'domain', true, ['ytb']],
  ['netflix', 'Netflix 域名', '流媒体', 'domain', true, ['nf']],
  ['netflixip', 'Netflix IP 段', 'IP 规则集', 'ip', true, ['netflix', 'nf']],
  ['telegramip', 'Telegram IP 段', 'IP 规则集', 'ip', true, ['telegram', 'tg']],
  ['media', '国外流媒体域名', '流媒体', 'domain', true, ['streaming']],
  ['mediaip', '国外流媒体 IP 段', 'IP 规则集', 'ip', true, ['media', 'streaming']],
  ['google-cn', '谷歌中国直连', '科技与大厂', 'domain', true, ['google@cn']],
  ['apple-cn', '苹果国内直连', '科技与大厂', 'domain', true, ['apple@cn']],
  ['microsoft-cn', '微软国内直连', '科技与大厂', 'domain', true, ['microsoft@cn', 'ms-cn']],
  ['games-cn', '国内游戏直连', '游戏', 'domain', true, ['category-games@cn']],
  ['games', '海外游戏平台', '游戏', 'domain', true, ['category-games']],
  ['proxy', '代理域名列表', '基础分流', 'domain', true, ['geolocation-!cn', 'proxy-domain']],
  ['ads', '广告与追踪拦截', '拦截过滤', 'domain', false, ['category-ads-all', 'category-ads', 'reject']],
  ['appletv', 'Apple TV+', '流媒体', 'domain', false, ['apple-tv', 'appletv+']],
  ['applications', '常见直连客户端应用', '工具与网络', 'domain', false, ['apps', 'direct-apps']],
  ['bilibili', '哔哩哔哩 (Bilibili)', '流媒体', 'domain', false, ['bili']],
  ['cn-lite', '中国大陆域名 (精简)', '基础分流', 'domain', false, ['china-lite']],
  ['disney', 'Disney+', '流媒体', 'domain', false, ['disney+', 'disneyplus']],
  ['fakeip-filter-lite', 'FakeIP 过滤列表 (精简)', '工具与网络', 'domain', false, ['fakeip-lite']],
  ['fakeip-filter', 'FakeIP 过滤列表', '工具与网络', 'domain', false, ['fakeip']],
  ['gfw', 'GFW 代理列表', '基础分流', 'domain', false, ['gfwlist']],
  ['max', 'Max (HBO)', '流媒体', 'domain', false, ['hbo', 'hbomax']],
  ['networktest', '网络测速 (Speedtest 等)', '工具与网络', 'domain', false, ['speedtest']],
  ['primevideo', 'Amazon Prime Video', '流媒体', 'domain', false, ['prime-video', 'amazon-video']],
  ['privateip', '私有与局域网 IP 段', 'IP 规则集', 'ip', false, ['private', 'lan', 'geoip-private']],
  ['spotify', 'Spotify 音乐', '流媒体', 'domain', false, []],
  ['tiktok', 'TikTok', '流媒体', 'domain', false, ['bytedance-overseas']],
  ['tld-proxy', '代理顶级域名 (TLD)', '基础分流', 'domain', false, ['tld-!cn']],
  ['trackerslist', 'BT Trackers 列表', '工具与网络', 'domain', false, ['trackers', 'bt-trackers']],
];

export const FALLBACK_RULESETS: RulesetCatalogItem[] = FALLBACK_TUPLES.map(
  ([tag, label, category, kind, builtin, aliases]) => ({
    tag,
    aliases: aliases || [],
    source: 'dustinwin',
    path: `${tag}.srs`,
    localFile: `${tag}.srs`,
    kind,
    category,
    label,
    builtin,
  })
);

export function parseRuleLine(lineNo: number, raw: string): ParsedRuleLine {
  const res: ParsedRuleLine = { lineNo, raw, enabled: false, type: '', value: '', outbound: '' };
  const trimmed = raw.trim();
  if (!trimmed) return res;

  let commented = false;
  let body = trimmed;
  if (body.startsWith('#')) {
    commented = true;
    body = body.slice(1).trim();
  } else {
    const hashIdx = body.indexOf('#');
    if (hashIdx >= 0) {
      body = body.slice(0, hashIdx).trim();
    }
  }
  if (body.startsWith('- ')) {
    body = body.slice(2).trim();
  }
  if (!body) return res;

  const parts = body.split(',');
  if (parts.length < 3) return res;

  const rType = parts[0].trim().toUpperCase();
  const rVal = parts[1].trim();
  const rOut = parts[2].trim();
  if (!rType || !rVal || !rOut) return res;

  if (commented) {
    if (!KNOWN_RULE_TYPES.has(rType)) return res;
    res.enabled = false;
  } else {
    res.enabled = true;
  }
  res.type = rType;
  res.value = rVal;
  res.outbound = rOut;
  return res;
}

function isSubsequence(needle: string, haystack: string): boolean {
  let i = 0;
  for (let j = 0; j < haystack.length && i < needle.length; j++) {
    if (haystack[j] === needle[i]) i++;
  }
  return i === needle.length;
}

function scoreRulesetMatch(item: RulesetCatalogItem, q: string, tokens: string[]): number {
  const tag = item.tag.toLowerCase();
  const aliases = (item.aliases || []).map((a) => a.toLowerCase());
  const label = (item.label || '').toLowerCase();
  const category = (item.category || '').toLowerCase();

  if (tag === q) return 100;
  if (tag.startsWith(q)) return 85;
  if (tag.includes(q)) return 70;
  if (aliases.some((a) => a === q)) return 65;
  if (aliases.some((a) => a.startsWith(q))) return 60;
  if (aliases.some((a) => a.includes(q))) return 55;
  if (label.includes(q) || category.includes(q)) return 45;

  if (tokens.length > 1) {
    const combined = `${tag} ${aliases.join(' ')} ${label} ${category}`;
    if (tokens.every((t) => combined.includes(t))) return 35;
  }

  if (q.length >= 2 && tokens.length === 1 && isSubsequence(q, tag)) {
    return 20;
  }
  return 0;
}

function isValidIpOrCidr(val: string): boolean {
  const ipv4 = /^\d{1,3}(\.\d{1,3}){3}(\/\d{1,2})?$/;
  const ipv6 = /^[0-9a-fA-F:]+(\/\d{1,3})?$/;
  return ipv4.test(val) || (val.includes(':') && ipv6.test(val));
}

export function searchRulesets(catalog: RulesetCatalogItem[], query: string): RulesetCatalogItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return catalog;
  const tokens = q.split(/\s+/).filter(Boolean);
  const scored = catalog
    .map((item, idx) => ({ item, idx, score: scoreRulesetMatch(item, q, tokens) }))
    .filter((s) => s.score > 0);
  // Loose subsequence hits only matter when nothing better matched.
  const strong = scored.filter((s) => s.score >= 35);
  return (strong.length ? strong : scored).sort((a, b) => b.score - a.score || a.idx - b.idx).map((s) => s.item);
}

export function findRuleset(catalog: RulesetCatalogItem[], input: string): RulesetCatalogItem | undefined {
  const key = input.trim().toLowerCase().replace(/\.srs$/, '');
  if (!key) return undefined;
  return (
    catalog.find((item) => item.tag.toLowerCase() === key) ||
    catalog.find((item) => (item.aliases || []).some((a) => a.toLowerCase() === key))
  );
}

/** Builds the line for custom_rules.conf, or explains what is wrong with the input. */
export function composeRule(
  type: RuleInputType,
  input: string,
  outbound: string,
  catalog: RulesetCatalogItem[]
): { line: string } | { error: string } {
  const raw = input.trim();
  if (!raw) return { error: type === 'RULE-SET' ? '先搜索并选择一个规则集。' : '先填写要匹配的内容。' };
  if (/[\r\n,]/.test(raw)) return { error: '匹配内容不能包含逗号或换行。' };
  const target = outbound.trim();
  if (!target) return { error: '先选择目标策略。' };
  const lower = raw.toLowerCase().replace(/\.$/, '');

  switch (type) {
    case 'RULE-SET': {
      const found = findRuleset(catalog, raw);
      if (!found) return { error: `目录里没有名为“${raw}”的规则集，请从列表中选择。` };
      return { line: `RULE-SET,${found.tag},${target}` };
    }
    case 'DOMAIN-SUFFIX': {
      const value = raw.toLowerCase().replace(/^(\*\.|\+\.|\.)/, '').replace(/\.$/, '');
      return value ? { line: `DOMAIN-SUFFIX,${value},${target}` } : { error: '填写有效的域名，例如 cmbchina.com。' };
    }
    case 'DOMAIN':
      return { line: `DOMAIN,${lower},${target}` };
    case 'WILDCARD': {
      const value = !lower.includes('*') && !lower.startsWith('+.') ? `*.${lower.replace(/^\./, '')}` : lower;
      return { line: `WILDCARD,${value},${target}` };
    }
    case 'IP-CIDR': {
      if (!isValidIpOrCidr(raw)) return { error: '填写有效的 IP 或网段，例如 103.136.187.119/32 或 240e::/32。' };
      const v6 = raw.includes(':');
      return { line: `${v6 ? 'IP-CIDR6' : 'IP-CIDR'},${raw.includes('/') ? raw : `${raw}/${v6 ? 128 : 32}`},${target}` };
    }
    default:
      return { line: `${type},${raw},${target}` };
  }
}

/** Comments a rule out, or brings it back. */
export function toggleRule(raw: string): string {
  return parseRuleLine(0, raw).enabled ? `# ${raw.trimStart()}` : raw.replace(/^(\s*)#\s?/, '$1');
}

export function isDomainHost(raw?: string): boolean {
  const h = (raw || '').trim();
  return h !== '' && !h.includes(':') && !/^\d{1,3}(\.\d{1,3}){3}$/.test(h);
}

/** The outermost group of a connection's chain: what a new rule should point to. */
export function pickTargetOutbound(chains: string[]): string {
  for (let i = chains.length - 1; i >= 0; i--) {
    const name = (chains[i] || '').trim();
    if (name && name !== 'GLOBAL' && name !== 'DIRECT') return name;
  }
  return DEFAULT_PROXY;
}
