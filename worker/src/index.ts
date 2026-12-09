import { buildSingboxConfig } from './builder.ts';
import { parseSubscription, type CustomNodeInput, type MuxPolicy, type SingboxOutbound } from './parser.ts';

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

async function fetchUpstreamNodes(urlsRaw: string): Promise<{ nodes: SingboxOutbound[]; errors: string[] }> {
  const urls = urlsRaw
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter((s) => s.startsWith('http://') || s.startsWith('https://'));

  const nodes: SingboxOutbound[] = [];
  const errors: string[] = [];

  await Promise.all(
    urls.map(async (u) => {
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

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/health') {
      return Response.json({ ok: true, service: 'mi-singbox-sub' });
    }

    if (!checkAuth(request, env)) {
      return Response.json({ error: 'unauthorized' }, { status: 401 });
    }

    if (url.pathname === '/cn_ip') {
      const cnIpUrl =
        env.CN_IP_URL ||
        'https://testingcf.jsdelivr.net/gh/DustinWin/ruleset_geodata@sing-box-ruleset/cnip.txt';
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

    if (url.pathname === '/' || url.pathname === '/config' || url.pathname === '/config.json') {
      const { nodes: airportNodes, errors } = await fetchUpstreamNodes(env.SUB_URLS || '');
      const customNodes = safeJsonParse<CustomNodeInput[]>(env.CUSTOM_NODES_JSON, []);
      const muxPolicy = safeJsonParse<MuxPolicy | undefined>(env.MUX_CONFIG_JSON, undefined);
      const extraRules = safeJsonParse<Record<string, unknown>[]>(env.EXTRA_RULES_JSON, []);

      if (airportNodes.length === 0 && customNodes.length === 0) {
        return Response.json(
          { error: 'no valid nodes parsed from SUB_URLS or CUSTOM_NODES_JSON', upstream_errors: errors },
          { status: 502 }
        );
      }

      // Optional query override: ?mux=1 or ?mux=0
      const muxQuery = url.searchParams.get('mux');
      const effectiveMux: MuxPolicy | undefined =
        muxQuery === '1'
          ? { protocol: 'h2mux', max_connections: 4, padding: true, apply_to: ['trojan', 'vless'], ...muxPolicy, enabled: true }
          : muxQuery === '0'
          ? { ...muxPolicy, enabled: false }
          : muxPolicy;

      const rulesParam = url.searchParams.get('rules');
      const rulesetMode = rulesParam === 'remote' ? 'remote' : 'local';

      const config = buildSingboxConfig({
        airportNodes,
        customNodes,
        clashSecret: env.CLASH_SECRET || '',
        rulesetBaseUrl: env.RULESET_BASE_URL,
        rulesetMode,
        clientSubnet: env.CLIENT_SUBNET,
        muxPolicy: effectiveMux,
        extraRules,
      });

      return new Response(JSON.stringify(config, null, 2), {
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Nodes-Airport': String(airportNodes.length),
          'X-Nodes-Custom': String(customNodes.length),
          ...(errors.length ? { 'X-Upstream-Warnings': errors.join('; ') } : {}),
        },
      });
    }

    return Response.json({ error: 'not found' }, { status: 404 });
  },
};
