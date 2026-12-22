import type { SingboxOutbound } from './parser.ts';
import { resolveRuleset } from './rulesets.ts';

export interface CompiledRuleResult {
  routeRules: Record<string, unknown>[];
  directDnsDomains: string[];
  directDnsSuffixes: string[];
  directDnsRegexes: string[];
  /** Custom domain-kind rule-sets routed to DIRECT / 🎯 全球直连 (safe to sync into dns.rules) */
  directDnsRuleSets: string[];
  proxyDnsDomains: string[];
  proxyDnsSuffixes: string[];
  proxyDnsRegexes: string[];
  directIps: string[];
  /** Canonical tags of all whitelisted rule-sets referenced by custom rules (in order of first appearance) */
  referencedRuleSets: string[];
  /** Non-fatal parser warnings (e.g., unknown RULE-SET/GEOSITE/GEOIP tags skipped) */
  warnings: string[];
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Convert a wildcard pattern like `*.plex.tv`, `+.kiri.homes`, `time.*.com`, `vpn-*.corp.com`
 * into the most efficient sing-box matcher:
 *   - `*.example.com` or `+.example.com` -> domain_suffix: "example.com" (fast trie lookup!)
 *   - complex wildcards like `time.*.com` -> domain_regex: "^time\\.[^.]+\\.com$"
 *   - plain domain `example.com` -> domain: "example.com"
 */
export function classifyDomainPattern(raw: string): {
  kind: 'domain' | 'domain_suffix' | 'domain_regex';
  value: string;
} | null {
  const s = raw.trim().toLowerCase().replace(/\.$/, '');
  if (!s || s === '*') return null;

  // Leading `*.` or `+.` with no other wildcard -> fast domain_suffix!
  if ((s.startsWith('*.') || s.startsWith('+.')) && !s.slice(2).includes('*')) {
    const suffix = s.slice(2);
    if (!suffix) return null;
    return { kind: 'domain_suffix', value: suffix };
  }

  // Wildcard elsewhere (e.g. `time.*.com`, `*.stun.*.*`, `vpn-*.synopsys.com`) -> regex
  if (s.includes('*')) {
    const parts = s.split('*').map(escapeRegex);
    return { kind: 'domain_regex', value: `^${parts.join('.*')}$` };
  }

  return { kind: 'domain', value: s };
}

export function isIPv4(s: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}(\/\d{1,2})?$/.test(s);
}

export function isIPv6(s: string): boolean {
  return s.includes(':') && /^[0-9a-fA-F:]+(\/\d{1,3})?$/.test(s);
}

function normalizeCidr(raw: string): string {
  const s = raw.trim();
  if (s.includes('/')) return s;
  if (s.includes(':')) return `${s}/128`;
  return `${s}/32`;
}

/** Normalize legacy ShellCrash group names to current policy groups */
function normalizeTargetOutbound(target: string): string {
  const t = target.trim();
  if (t === '🤖 人工智能') return '🤖 AI 平台';
  return t;
}

function isCoveredBySuffix(value: string, suffixes: Set<string>): boolean {
  for (const s of suffixes) {
    if (value === s || value.endsWith(`.${s}`)) return true;
  }
  return false;
}

/**
 * Parse Clash / ShellCrash / wildcard / RULE-SET rule lines into ordered sing-box route rules
 * AND automatically extract DIRECT / proxy domain rules for FakeIP DNS routing!
 *
 * Supported formats (one per line, leading `- ` optional, optional 4th segment like `no-resolve` ignored):
 *   DOMAIN,assets.plex.tv,🚀 节点选择
 *   DOMAIN,*.plex.tv,DIRECT               (auto-upgrades wildcard!)
 *   WILDCARD,vpn-*.synopsys.com,DIRECT
 *   DOMAIN-SUFFIX,cmbchina.com,DIRECT
 *   DOMAIN-KEYWORD,gov.hk,🇭🇰 香港节点
 *   DOMAIN-REGEX,^time\..*\.com$,DIRECT
 *   IP-CIDR,103.136.187.119/32,DIRECT[,no-resolve]
 *   IP-CIDR6,240e::/32,DIRECT[,no-resolve]
 *   RULE-SET,microsoft-cn,DIRECT[,no-resolve]
 *   GEOSITE,bilibili,DIRECT[,no-resolve]
 *   GEOIP,cn,DIRECT[,no-resolve]
 */
export function compileRuleLines(lines: string[]): CompiledRuleResult {
  const routeRules: Record<string, unknown>[] = [];
  const directDnsDomains = new Set<string>();
  const directDnsSuffixes = new Set<string>();
  const directDnsRegexes = new Set<string>();
  const directDnsRuleSets = new Set<string>();
  const proxyDnsDomains = new Set<string>();
  const proxyDnsSuffixes = new Set<string>();
  const proxyDnsRegexes = new Set<string>();
  const directIps = new Set<string>();
  const referencedRuleSets = new Set<string>();
  const warnings: string[] = [];
  const seen = new Set<string>();
  // First-match-wins polarity tracking per (kind, value) so earlier overrides are not shadowed in DNS rules
  const claimedDnsKeys = new Set<string>();
  const claimedRuleSetDnsTags = new Set<string>();

  const recordDnsRule = (
    kind: 'domain' | 'domain_suffix' | 'domain_regex',
    val: string,
    isDirect: boolean
  ) => {
    const key = `${kind}|${val}`;
    if (claimedDnsKeys.has(key)) return;
    if (isDirect) {
      if (kind !== 'domain_regex' && isCoveredBySuffix(val, proxyDnsSuffixes)) return;
      claimedDnsKeys.add(key);
      if (kind === 'domain') directDnsDomains.add(val);
      else if (kind === 'domain_suffix') directDnsSuffixes.add(val);
      else directDnsRegexes.add(val);
    } else {
      if (kind !== 'domain_regex' && isCoveredBySuffix(val, directDnsSuffixes)) return;
      claimedDnsKeys.add(key);
      if (kind === 'domain') proxyDnsDomains.add(val);
      else if (kind === 'domain_suffix') proxyDnsSuffixes.add(val);
      else proxyDnsRegexes.add(val);
    }
  };

  for (let idx = 0; idx < lines.length; idx++) {
    const rawLine = lines[idx];
    const line = rawLine.replace(/#.*$/, '').trim().replace(/^-\s*/, '').trim();
    if (!line) continue;

    const parts = line.split(',').map((p) => p.trim());
    if (parts.length < 3) continue;

    const type = parts[0].toUpperCase();
    const value = parts[1];
    const outbound = normalizeTargetOutbound(parts[2]);
    // Optional 4th segment (e.g., `no-resolve`) is accepted and ignored.
    if (!value || !outbound) continue;

    const isDirect = outbound === 'DIRECT' || outbound === '🎯 全球直连';

    if (type === 'RULE-SET' || type === 'GEOSITE' || type === 'GEOIP') {
      const kindFilter = type === 'GEOSITE' ? 'domain' : type === 'GEOIP' ? 'ip' : undefined;
      const entry = resolveRuleset(value, kindFilter);
      if (!entry) {
        warnings.push(`unknown ${type} "${value}" skipped`);
        continue;
      }
      const dedupeKey = `RULE-SET|${entry.tag}|${outbound}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);

      referencedRuleSets.add(entry.tag);
      routeRules.push({ rule_set: [entry.tag], outbound });

      // Only domain-kind rule-sets may enter dns.rules; IP-kind sets are strictly forbidden in dns.rules.
      if (entry.kind === 'domain' && !claimedRuleSetDnsTags.has(entry.tag)) {
        claimedRuleSetDnsTags.add(entry.tag);
        if (isDirect) {
          directDnsRuleSets.add(entry.tag);
        }
      }
      continue;
    }

    const dedupeKey = `${type}|${value.toLowerCase()}|${outbound}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    if (type === 'DOMAIN' || type === 'WILDCARD' || type === 'DOMAIN-WILDCARD') {
      const classified = classifyDomainPattern(value);
      if (!classified) continue;
      routeRules.push({ [classified.kind]: [classified.value], outbound });
      recordDnsRule(classified.kind, classified.value, isDirect);
      continue;
    }

    if (type === 'DOMAIN-SUFFIX') {
      const clean = value.toLowerCase().replace(/^(\*\.|\+\.|\.)/, '').replace(/\.$/, '');
      if (!clean) continue;
      routeRules.push({ domain_suffix: [clean], outbound });
      recordDnsRule('domain_suffix', clean, isDirect);
      continue;
    }

    if (type === 'DOMAIN-KEYWORD') {
      const clean = value.toLowerCase();
      if (!clean) continue;
      routeRules.push({ domain_keyword: [clean], outbound });
      continue;
    }

    if (type === 'DOMAIN-REGEX') {
      routeRules.push({ domain_regex: [value], outbound });
      recordDnsRule('domain_regex', value, isDirect);
      continue;
    }

    if (type === 'IP-CIDR' || type === 'IP-CIDR6' || type === 'IP') {
      if (!isIPv4(value) && !isIPv6(value)) continue;
      const cidr = normalizeCidr(value);
      routeRules.push({ ip_cidr: [cidr], outbound });
      if (isDirect) directIps.add(cidr);
      continue;
    }
  }

  return {
    routeRules,
    directDnsDomains: [...directDnsDomains],
    directDnsSuffixes: [...directDnsSuffixes],
    directDnsRegexes: [...directDnsRegexes],
    directDnsRuleSets: [...directDnsRuleSets],
    proxyDnsDomains: [...proxyDnsDomains],
    proxyDnsSuffixes: [...proxyDnsSuffixes],
    proxyDnsRegexes: [...proxyDnsRegexes],
    directIps: [...directIps],
    referencedRuleSets: [...referencedRuleSets],
    warnings,
  };
}

/**
 * Compile bypass entries (VPN gateways like GlobalProtect/GlobalConnect, WireGuard endpoints,
 * extra proxy domains/IPs, homelab wildcards) into DNS direct + Route DIRECT matchers.
 *
 * Accepts bare domains (`synopsys.com`), wildcards (`*.kiri.homes`, `vpn-*.corp.com`),
 * or IP/CIDRs (`103.136.187.119`, `10.0.0.0/8`).
 */
export function compileDirectBypassEntries(entries: string[]): {
  domains: string[];
  suffixes: string[];
  regexes: string[];
  cidrs: string[];
} {
  const domains = new Set<string>();
  const suffixes = new Set<string>();
  const regexes = new Set<string>();
  const cidrs = new Set<string>();

  for (const raw of entries) {
    const clean = raw.replace(/#.*$/, '').trim();
    if (!clean) continue;

    if (isIPv4(clean) || isIPv6(clean)) {
      cidrs.add(normalizeCidr(clean));
      continue;
    }
    const c = classifyDomainPattern(clean);
    if (!c) continue;
    if (c.kind === 'domain') domains.add(c.value);
    else if (c.kind === 'domain_suffix') suffixes.add(c.value);
    else regexes.add(c.value);
  }

  return {
    domains: [...domains],
    suffixes: [...suffixes],
    regexes: [...regexes],
    cidrs: [...cidrs],
  };
}

/**
 * Extract all proxy server domains, shared relay parent suffixes, and server IPs
 * from configured outbounds to prevent double-tunneling (e.g. when a phone runs
 * its own proxy client to the same airport or self-hosted VPS).
 */
export function extractProxyNodeBypasses(outbounds: SingboxOutbound[]): {
  domains: string[];
  suffixes: string[];
  cidrs: string[];
} {
  const domains = new Set<string>();
  const cidrs = new Set<string>();
  const parentCounts = new Map<string, number>();

  for (const ob of outbounds) {
    const srv = typeof ob.server === 'string' ? ob.server.trim().toLowerCase() : '';
    if (!srv) continue;
    if (isIPv4(srv) || isIPv6(srv)) {
      cidrs.add(normalizeCidr(srv));
      continue;
    }
    domains.add(srv);

    // Track shared parent domains (e.g. `foo.direct.137872.xyz` -> `137872.xyz`)
    // Only auto-promote a parent suffix when >= 2 proxy nodes share it AND it's not a huge public cloud/CDN suffix
    const labels = srv.split('.').filter(Boolean);
    if (labels.length >= 3) {
      const root2 = labels.slice(-2).join('.');
      const publicShared = new Set([
        'cloudflare.com', 'cloudfront.net', 'amazonaws.com', 'googleapis.com',
        'azure.com', 'microsoft.com', 'github.io', 'pages.dev', 'workers.dev',
        'com.cn', 'net.cn', 'org.cn', 'co.jp', 'co.uk',
      ]);
      if (!publicShared.has(root2)) {
        parentCounts.set(root2, (parentCounts.get(root2) || 0) + 1);
      }
    }
  }

  const suffixes = new Set<string>();
  for (const [parent, count] of parentCounts.entries()) {
    if (count >= 2) {
      suffixes.add(parent);
    }
  }

  // Remove exact domains already covered by an auto-promoted suffix
  const filteredDomains = [...domains].filter((d) => {
    for (const s of suffixes) {
      if (d === s || d.endsWith(`.${s}`)) return false;
    }
    return true;
  });

  return {
    domains: filteredDomains,
    suffixes: [...suffixes],
    cidrs: [...cidrs],
  };
}
