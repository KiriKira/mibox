import { buildSingboxConfigWithMeta, type EBPFDataPlane, type ProxyMode } from './builder.ts';
import {
  parseNodeUriEntry,
  parseSubscription,
  type CustomNodeInput,
  type MuxPolicy,
  type SingboxOutbound,
} from './parser.ts';
import {
  BUILTIN_RULESETS,
  RULESET_CATALOG,
  RULESET_SOURCES,
  getRulesetByFile,
  getRulesetByTag,
  resolveRulesetUrls,
  type RulesetEntry,
} from './rulesets.ts';

export interface Env {
  ACCESS_TOKEN: string;
  SUB_URLS?: string;
  CUSTOM_NODES_JSON?: string;
  CLASH_SECRET?: string;
  MUX_CONFIG_JSON?: string;
  EXTRA_RULES_JSON?: string;
  RULESET_BASE_URL?: string;
  CLIENT_SUBNET?: string;
  CN_IP_URL?: string;
}

interface ConvertRequestBody {
  /** One or more subscription URLs (Clash YAML or Base64 URI) */
  subscriptions?: string[];
  /** Self-hosted node URIs (`vless://...`, `hysteria2://...`, `trojan://...`, with optional ` | Group1,Group2`) or JSON outbound objects */
  nodes?: Array<string | CustomNodeInput>;
  /** Optional map of node tag -> policy groups */
  node_groups?: Record<string, string[]>;
  /** Clash / ShellCrash / wildcard rule lines (`WILDCARD,*.plex.tv,DIRECT`, `IP-CIDR,...`) */
  custom_rules?: string[];
  /** Extra VPN gateways, proxy server domains/IPs, or homelab wildcards to bypass FakeIP & route DIRECT */
  bypass_direct?: string[];
  /** If false, only use custom_rules without built-in default rules */
  include_default_rules?: boolean;
  clash_secret?: string;
  ruleset_mode?: 'local' | 'remote';
  mux?: MuxPolicy;
  stats_enabled?: boolean;
  proxy_mode?: ProxyMode;
  ebpf_data_plane?: EBPFDataPlane;
  lan_interface?: string;
  bypass_macs?: string[];
  bypass_ips?: string[];
  base_dir?: string;
  bypass_dir?: string;
  ipv6_proxy?: boolean;
  /** eBPF mode: ports of real (non-FakeIP) addresses to proxy; `[]` = every port, omitted = the default list */
  common_ports?: number[];
  /** Reach proxy servers that have AAAA records over IPv6 first */
  node_prefer_ipv6?: boolean;
}

function checkAuth(request: Request, env: Env): boolean {
  if (!env.ACCESS_TOKEN) return true;
  const url = new URL(request.url);
  const qToken = url.searchParams.get('token');
  if (qToken && qToken === env.ACCESS_TOKEN) return true;
  const auth = request.headers.get('Authorization') || '';
  if (auth === `Bearer ${env.ACCESS_TOKEN}`) return true;
  return false;
}

function safeJsonParse<T>(raw: string | undefined, fallback: T): T {
  if (!raw || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function splitMulti(values: string[]): string[] {
  const out: string[] = [];
  for (const v of values) {
    for (const part of v.split(/[\n|]/)) {
      const s = part.trim();
      if (s) out.push(s);
    }
  }
  return out;
}

async function fetchUpstreamNodes(urls: string[]): Promise<{ nodes: SingboxOutbound[]; errors: string[] }> {
  const validUrls = urls
    .map((s) => s.trim())
    .filter((s) => s.startsWith('http://') || s.startsWith('https://'));

  const nodes: SingboxOutbound[] = [];
  const errors: string[] = [];

  await Promise.all(
    validUrls.map(async (u) => {
      try {
        const res = await fetch(u, {
          headers: {
            'User-Agent': 'clash-verge/v2.0.0',
            Accept: 'text/plain, application/yaml, */*',
          },
          cf: { cacheTtl: 60 },
        });
        if (!res.ok) {
          errors.push(`${u}: HTTP ${res.status}`);
          return;
        }
        const text = await res.text();
        nodes.push(...parseSubscription(text));
      } catch (e) {
        errors.push(`${u}: ${e instanceof Error ? e.message : String(e)}`);
      }
    })
  );

  return { nodes, errors };
}

function parseCustomNodeList(
  entries: Array<string | CustomNodeInput>,
  nodeGroups?: Record<string, string[]>
): CustomNodeInput[] {
  const result: CustomNodeInput[] = [];
  for (const item of entries) {
    if (typeof item === 'string') {
      const parsed = parseNodeUriEntry(item);
      if (parsed) {
        if (nodeGroups && nodeGroups[parsed.tag]) {
          parsed.groups = nodeGroups[parsed.tag];
        }
        result.push(parsed);
      }
    } else if (item && typeof item === 'object' && item.type && item.tag) {
      const merged: CustomNodeInput = { ...item };
      if (nodeGroups && nodeGroups[merged.tag]) {
        merged.groups = nodeGroups[merged.tag];
      }
      result.push(merged);
    }
  }
  return result;
}

function toAsciiHeaderJson(items: string[]): string {
  return JSON.stringify(items).replace(/[^\x20-\x7E]/g, (ch) =>
    `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`
  );
}

function hasSrsMagic(buf: ArrayBuffer): boolean {
  if (buf.byteLength < 4) return false;
  const b = new Uint8Array(buf, 0, 3);
  return b[0] === 0x53 && b[1] === 0x52 && b[2] === 0x53; // "SRS"
}

async function fetchSrsWithFallback(
  entry: RulesetEntry,
  baseUrlOverride?: string
): Promise<{ body: ArrayBuffer; via: 'primary' | 'fallback' } | { error: string }> {
  const { primaryUrl, fallbackUrl } = resolveRulesetUrls(entry, baseUrlOverride);
  const candidates: Array<{ url: string; via: 'primary' | 'fallback' }> = [{ url: primaryUrl, via: 'primary' }];
  if (fallbackUrl && fallbackUrl !== primaryUrl) {
    candidates.push({ url: fallbackUrl, via: 'fallback' });
  }

  const errs: string[] = [];
  for (const c of candidates) {
    try {
      const res = await fetch(c.url, { cf: { cacheTtl: 3600 } });
      if (!res.ok) {
        errs.push(`${c.via}: HTTP ${res.status}`);
        continue;
      }
      const buf = await res.arrayBuffer();
      if (!hasSrsMagic(buf)) {
        errs.push(`${c.via}: invalid SRS magic (${buf.byteLength} bytes)`);
        continue;
      }
      return { body: buf, via: c.via };
    } catch (e) {
      errs.push(`${c.via}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { error: errs.join('; ') };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/health') {
      return Response.json({
        ok: true,
        service: 'mi-singbox-sub',
        supports: ['GET /', 'POST /convert', 'GET /cn_ip', 'GET /sets', 'GET /ruleset/:tag.srs'],
      });
    }

    if (!checkAuth(request, env)) {
      return Response.json({ error: 'unauthorized' }, { status: 401 });
    }

    if (url.pathname === '/sets') {
      const tagsParam = url.searchParams.get('tags');
      const scope = url.searchParams.get('scope');
      let downloadEntries: RulesetEntry[];
      if (tagsParam) {
        const seen = new Set<string>();
        downloadEntries = [];
        for (const raw of tagsParam.split(',')) {
          const entry = getRulesetByTag(raw);
          if (entry && !seen.has(entry.tag)) {
            seen.add(entry.tag);
            downloadEntries.push(entry);
          }
        }
      } else if (scope === 'all') {
        downloadEntries = [...RULESET_CATALOG];
      } else {
        downloadEntries = [...BUILTIN_RULESETS];
      }

      return Response.json(
        {
          sources: RULESET_SOURCES,
          sets: RULESET_CATALOG.map((rs) => ({
            tag: rs.tag,
            aliases: rs.aliases || [],
            source: rs.source,
            path: rs.path,
            localFile: rs.localFile,
            kind: rs.kind,
            category: rs.category,
            label: rs.label,
            builtin: Boolean(rs.builtin),
          })),
          downloads: downloadEntries.map((rs) => {
            const urls = resolveRulesetUrls(rs, env.RULESET_BASE_URL);
            return {
              tag: rs.tag,
              localFile: rs.localFile,
              source: rs.source,
              path: rs.path,
              kind: rs.kind,
              builtin: Boolean(rs.builtin),
              proxyPath: `/ruleset/${rs.tag}.srs`,
              primaryUrl: urls.primaryUrl,
              fallbackUrl: urls.fallbackUrl || null,
            };
          }),
        },
        {
          headers: {
            'Cache-Control': 'public, max-age=300',
          },
        }
      );
    }

    const rulesetMatch = /^\/ruleset\/([A-Za-z0-9._-]+)\.srs$/i.exec(url.pathname);
    if (rulesetMatch) {
      const rawName = rulesetMatch[1];
      const entry = getRulesetByTag(rawName) || getRulesetByFile(`${rawName}.srs`);
      if (!entry) {
        return Response.json({ error: `unknown ruleset: ${rawName}` }, { status: 404 });
      }
      const fetched = await fetchSrsWithFallback(entry, env.RULESET_BASE_URL);
      if ('error' in fetched) {
        return Response.json({ error: `upstream ruleset fetch failed: ${fetched.error}` }, { status: 502 });
      }
      return new Response(fetched.body, {
        headers: {
          'Content-Type': 'application/octet-stream',
          'Cache-Control': 'public, max-age=3600',
          'X-Ruleset-Tag': entry.tag,
          'X-Ruleset-Source': fetched.via,
        },
      });
    }

    if (url.pathname === '/cn_ip') {
      const cnIpUrl =
        env.CN_IP_URL ||
        // DustinWin/ruleset_geodata does not publish cnip.txt (404); use china-operator-ip (~4k CIDRs)
        'https://raw.githubusercontent.com/gaoyifan/china-operator-ip/ip-lists/china.txt';
      const res = await fetch(cnIpUrl, { cf: { cacheTtl: 3600 } });
      if (!res.ok) {
        return new Response(`upstream error: ${res.status}`, { status: 502 });
      }
      const text = await res.text();
      return new Response(text, {
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'public, max-age=3600',
        },
      });
    }

    if (url.pathname === '/' || url.pathname === '/convert' || url.pathname === '/config' || url.pathname === '/config.json') {
      let reqBody: ConvertRequestBody = {};
      if (request.method === 'POST') {
        try {
          reqBody = (await request.json()) as ConvertRequestBody;
        } catch {
          return Response.json({ error: 'invalid JSON body' }, { status: 400 });
        }
      }

      // Collect subscription URLs: POST body -> GET ?url= (repeatable or |-separated) -> env.SUB_URLS fallback
      const queryUrls = splitMulti(url.searchParams.getAll('url'));
      const envUrls = (env.SUB_URLS || '')
        .split(/[\n,]/)
        .map((s) => s.trim())
        .filter(Boolean);

      const subUrls =
        reqBody.subscriptions && reqBody.subscriptions.length > 0
          ? reqBody.subscriptions
          : queryUrls.length > 0
          ? queryUrls
          : envUrls;

      // Collect self-hosted node URIs / objects: POST body -> GET ?node= / ?nodes_b64= -> env.CUSTOM_NODES_JSON fallback
      const queryNodes: string[] = [...url.searchParams.getAll('node')];
      const nodesB64 = url.searchParams.get('nodes_b64');
      if (nodesB64) {
        try {
          const decoded = atob(nodesB64.replace(/-/g, '+').replace(/_/g, '/'));
          queryNodes.push(...decoded.split(/\r?\n/).map((s) => s.trim()).filter(Boolean));
        } catch {
          // ignore malformed base64
        }
      }
      const envCustomNodes = safeJsonParse<CustomNodeInput[]>(env.CUSTOM_NODES_JSON, []);
      const rawCustomEntries: Array<string | CustomNodeInput> =
        reqBody.nodes && reqBody.nodes.length > 0
          ? reqBody.nodes
          : queryNodes.length > 0
          ? queryNodes
          : envCustomNodes;

      // Some callers may pass node URIs inside `subscriptions` or `url` — separate http(s) vs proxy URIs gracefully!
      const httpSubUrls: string[] = [];
      const mixedNodeEntries: Array<string | CustomNodeInput> = [...rawCustomEntries];
      for (const s of subUrls) {
        const t = s.trim();
        if (/^(vless|trojan|hysteria2|hy2):\/\//i.test(t)) {
          mixedNodeEntries.push(t);
        } else if (t.startsWith('http://') || t.startsWith('https://')) {
          httpSubUrls.push(t);
        }
      }

      const { nodes: airportNodes, errors } = await fetchUpstreamNodes(httpSubUrls);
      const customNodes = parseCustomNodeList(mixedNodeEntries, reqBody.node_groups);

      if (airportNodes.length === 0 && customNodes.length === 0) {
        return Response.json(
          { error: 'no valid nodes parsed from subscriptions or nodes', upstream_errors: errors },
          { status: 502 }
        );
      }

      const defaultMux = safeJsonParse<MuxPolicy | undefined>(env.MUX_CONFIG_JSON, undefined);
      const muxQuery = url.searchParams.get('mux');
      const effectiveMux: MuxPolicy | undefined = reqBody.mux
        ? reqBody.mux
        : muxQuery === '1'
        ? { protocol: 'h2mux', max_connections: 4, padding: true, apply_to: ['trojan', 'vless'], ...defaultMux, enabled: true }
        : muxQuery === '0'
        ? { ...defaultMux, enabled: false }
        : defaultMux;

      const extraRules = safeJsonParse<Record<string, unknown>[]>(env.EXTRA_RULES_JSON, []);
      const customRuleLines = [
        ...(reqBody.custom_rules || []),
        ...url.searchParams.getAll('rule'),
      ];
      const directBypassEntries = [
        ...(reqBody.bypass_direct || []),
        ...url.searchParams.getAll('bypass'),
      ];

      const rawProxyMode = reqBody.proxy_mode ?? (url.searchParams.get('proxy_mode') as ProxyMode | null) ?? undefined;
      const proxyMode: ProxyMode | undefined =
        rawProxyMode === 'ebpf' || rawProxyMode === 'nft' || rawProxyMode === 'legacy' ? rawProxyMode : undefined;
      const rawDataPlane =
        reqBody.ebpf_data_plane ?? (url.searchParams.get('ebpf_data_plane') as EBPFDataPlane | null) ?? undefined;
      const ebpfDataPlane: EBPFDataPlane | undefined =
        rawDataPlane === 'socket_assign' || rawDataPlane === 'packet_rewrite' ? rawDataPlane : undefined;

      const { config, warnings, requiredRulesets } = buildSingboxConfigWithMeta({
        airportNodes,
        customNodes,
        clashSecret: reqBody.clash_secret ?? env.CLASH_SECRET ?? '',
        rulesetBaseUrl: env.RULESET_BASE_URL,
        rulesetMode: 'local',
        clientSubnet: env.CLIENT_SUBNET,
        muxPolicy: effectiveMux,
        customRuleLines,
        extraRules,
        directBypassEntries,
        includeDefaultRules: reqBody.include_default_rules,
        statsEnabled: reqBody.stats_enabled,
        proxyMode,
        ebpfDataPlane,
        lanInterface: reqBody.lan_interface,
        bypassMacs: reqBody.bypass_macs,
        bypassIps: reqBody.bypass_ips,
        baseDir: reqBody.base_dir,
        bypassDir: reqBody.bypass_dir,
        ipv6Proxy: reqBody.ipv6_proxy,
        commonPorts: Array.isArray(reqBody.common_ports) ? reqBody.common_ports : undefined,
        nodePreferIPv6: reqBody.node_prefer_ipv6 === true,
      });

      return new Response(JSON.stringify(config, null, 2), {
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Nodes-Airport': String(airportNodes.length),
          'X-Nodes-Custom': String(customNodes.length),
          'X-Required-Rulesets': requiredRulesets.map((r) => r.tag).join(','),
          ...(warnings.length ? { 'X-Rule-Warnings': toAsciiHeaderJson(warnings) } : {}),
          ...(errors.length ? { 'X-Upstream-Warnings': errors.join('; ') } : {}),
        },
      });
    }

    return Response.json({ error: 'not found' }, { status: 404 });
  },
};
