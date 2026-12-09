export interface SingboxOutbound {
  type: string;
  tag: string;
  server?: string;
  server_port?: number;
  [key: string]: unknown;
}

export interface CustomNodeInput extends SingboxOutbound {
  /** Optional policy groups to attach this custom node to, e.g. ["👉 手动选择", "🤖 AI 平台"] */
  groups?: string[];
  /** If true, include in auto urltest / region groups; default false (manual-only unless specified) */
  include_in_auto?: boolean;
}

export interface MuxPolicy {
  enabled: boolean;
  protocol?: 'h2mux' | 'smux' | 'yamux';
  max_connections?: number;
  min_streams?: number;
  max_streams?: number;
  padding?: boolean;
  apply_to?: string[]; // e.g. ["trojan", "vless"]
}

const SUPPORTED_PROTOCOLS = new Set(['trojan', 'vless', 'hysteria2']);

function decodeBase64Safe(input: string): string {
  const cleaned = input.trim().replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  if (!/^[A-Za-z0-9+/=]+$/.test(cleaned)) return input;
  try {
    const pad = cleaned.length % 4 === 0 ? cleaned : cleaned + '='.repeat(4 - (cleaned.length % 4));
    const bin = atob(pad);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  } catch {
    return input;
  }
}

function unquote(v: string): string {
  const s = v.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

function parseBool(v: unknown): boolean {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  if (typeof v === 'string') return ['true', '1', 'yes', 'on'].includes(v.trim().toLowerCase());
  return false;
}

function parseIntSafe(v: unknown, fallback = 0): number {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === 'string') {
    const m = v.match(/\d+/);
    if (m) return parseInt(m[0], 10);
  }
  return fallback;
}

/** Parse a Clash flow-style mapping `{ name: "foo", type: trojan, ... }` into a JS object */
function parseFlowMap(raw: string): Record<string, unknown> | null {
  const s = raw.trim();
  if (!s.startsWith('{') || !s.endsWith('}')) return null;
  const inner = s.slice(1, -1);
  const obj: Record<string, unknown> = {};

  let i = 0;
  const len = inner.length;

  const skipWS = () => {
    while (i < len && (inner[i] === ' ' || inner[i] === '\t' || inner[i] === ',')) i++;
  };

  const readToken = (stopChars: string): string => {
    skipWS();
    if (i >= len) return '';
    const ch = inner[i];
    if (ch === '"' || ch === "'") {
      const q = ch;
      i++;
      let out = '';
      while (i < len) {
        if (inner[i] === '\\' && q === '"' && i + 1 < len) {
          out += inner[i + 1];
          i += 2;
          continue;
        }
        if (inner[i] === q) {
          i++;
          break;
        }
        out += inner[i++];
      }
      return out;
    }
    if (ch === '{' || ch === '[') {
      const open = ch;
      const close = ch === '{' ? '}' : ']';
      let depth = 0;
      const start = i;
      let inQ: string | null = null;
      while (i < len) {
        const c = inner[i];
        if (inQ) {
          if (c === '\\' && inQ === '"') i++;
          else if (c === inQ) inQ = null;
        } else if (c === '"' || c === "'") {
          inQ = c;
        } else if (c === open) {
          depth++;
        } else if (c === close) {
          depth--;
          if (depth === 0) {
            i++;
            break;
          }
        }
        i++;
      }
      return inner.slice(start, i);
    }
    const start = i;
    while (i < len && !stopChars.includes(inner[i])) i++;
    return inner.slice(start, i).trim();
  };

  while (i < len) {
    skipWS();
    if (i >= len) break;
    const key = readToken(':');
    if (!key) break;
    while (i < len && inner[i] !== ':') i++;
    if (i < len && inner[i] === ':') i++;
    const rawVal = readToken(',');
    if (rawVal.startsWith('{') && rawVal.endsWith('}')) {
      obj[key] = parseFlowMap(rawVal) ?? rawVal;
    } else if (rawVal.startsWith('[') && rawVal.endsWith(']')) {
      obj[key] = rawVal
        .slice(1, -1)
        .split(',')
        .map((x) => unquote(x))
        .filter(Boolean);
    } else if (rawVal === 'true') {
      obj[key] = true;
    } else if (rawVal === 'false') {
      obj[key] = false;
    } else if (/^-?\d+$/.test(rawVal)) {
      obj[key] = parseInt(rawVal, 10);
    } else {
      obj[key] = rawVal;
    }
  }
  return obj;
}

/** Parse Clash YAML `proxies:` section (handles both flow-style and multi-level block-style entries) */
function parseClashProxies(yamlText: string): Record<string, unknown>[] {
  const lines = yamlText.replace(/\r\n/g, '\n').split('\n');
  const items: Record<string, unknown>[] = [];
  let inProxies = false;
  let current: Record<string, unknown> | null = null;
  let stack: Array<{ indent: number; key: string; target: Record<string, unknown> }> = [];

  const flush = () => {
    if (current && Object.keys(current).length > 0) {
      items.push(current);
    }
    current = null;
    stack = [];
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    if (!rawLine.startsWith(' ') && !rawLine.startsWith('\t')) {
      if (trimmed === 'proxies:' || trimmed.startsWith('proxies:')) {
        inProxies = true;
        continue;
      }
      if (inProxies) {
        flush();
        inProxies = false;
      }
      continue;
    }

    if (!inProxies) continue;

    const indent = rawLine.search(/\S/);
    // Flow item: `- { name: ..., type: ... }`
    if (trimmed.startsWith('- {') && trimmed.endsWith('}')) {
      flush();
      const parsed = parseFlowMap(trimmed.slice(2));
      if (parsed) items.push(parsed);
      continue;
    }

    // Block-style item whose first line is a bare `-`, followed by indented `key: value` lines:
    //   proxies:
    //     -
    //       name: HK-1
    //       type: trojan
    if (trimmed === '-') {
      while (stack.length > 0 && indent <= stack[stack.length - 1].indent) {
        stack.pop();
      }
      if (stack.length === 0) {
        flush();
        current = {};
      }
      continue;
    }

    // Check if this `- ` is a list item under a nested key or a new proxy item
    if (trimmed.startsWith('- ')) {
      while (stack.length > 0 && indent <= stack[stack.length - 1].indent) {
        stack.pop();
      }
      if (stack.length > 0 && current) {
        const top = stack[stack.length - 1];
        const val = unquote(trimmed.slice(2));
        const existing = top.target[top.key];
        if (Array.isArray(existing)) {
          existing.push(val);
        } else {
          top.target[top.key] = [val];
        }
        continue;
      }
      flush();
      current = {};
      const rest = trimmed.slice(2).trim();
      const colon = rest.indexOf(':');
      if (colon > 0) {
        const k = rest.slice(0, colon).trim();
        const v = unquote(rest.slice(colon + 1));
        current[k] = v;
      }
      continue;
    }

    if (!current) continue;

    while (stack.length > 0 && indent <= stack[stack.length - 1].indent) {
      stack.pop();
    }

    const parent = stack.length > 0 ? (stack[stack.length - 1].target[stack[stack.length - 1].key] as Record<string, unknown>) : current;

    const colon = trimmed.indexOf(':');
    if (colon <= 0) continue;
    const k = trimmed.slice(0, colon).trim();
    const rawV = trimmed.slice(colon + 1).trim();

    if (!rawV) {
      const child: Record<string, unknown> = {};
      parent[k] = child;
      stack.push({ indent, key: k, target: parent });
      continue;
    }

    let val: unknown;
    if (rawV.startsWith('{') && rawV.endsWith('}')) {
      val = parseFlowMap(rawV) ?? rawV;
    } else if (rawV.startsWith('[') && rawV.endsWith(']')) {
      val = rawV
        .slice(1, -1)
        .split(',')
        .map((x) => unquote(x))
        .filter(Boolean);
    } else if (rawV === 'true') {
      val = true;
    } else if (rawV === 'false') {
      val = false;
    } else if (/^-?\d+$/.test(rawV)) {
      val = parseInt(rawV, 10);
    } else {
      val = unquote(rawV);
    }

    parent[k] = val;
  }
  flush();
  return items;
}

function buildTransportFromClash(p: Record<string, unknown>): Record<string, unknown> | undefined {
  const net = String(p.network || '').toLowerCase();
  if (net === 'ws') {
    const opts = (p['ws-opts'] as Record<string, unknown>) || {};
    const headers = (opts.headers as Record<string, unknown>) || {};
    const t: Record<string, unknown> = { type: 'ws' };
    if (opts.path) t.path = String(opts.path);
    if (Object.keys(headers).length > 0) t.headers = headers;
    if (opts['max-early-data']) t.max_early_data = parseIntSafe(opts['max-early-data']);
    if (opts['early-data-header-name']) t.early_data_header_name = String(opts['early-data-header-name']);
    return t;
  }
  if (net === 'grpc') {
    const opts = (p['grpc-opts'] as Record<string, unknown>) || {};
    const t: Record<string, unknown> = { type: 'grpc' };
    if (opts['grpc-service-name']) t.service_name = String(opts['grpc-service-name']);
    return t;
  }
  if (net === 'httpupgrade') {
    const opts = (p['httpupgrade-opts'] as Record<string, unknown>) || {};
    const t: Record<string, unknown> = { type: 'httpupgrade' };
    if (opts.path) t.path = String(opts.path);
    if (opts.host) t.host = String(opts.host);
    return t;
  }
  return undefined;
}

function clashProxyToSingbox(p: Record<string, unknown>): SingboxOutbound | null {
  const rawType = String(p.type || '').toLowerCase();
  const type = rawType === 'hy2' ? 'hysteria2' : rawType;
  if (!SUPPORTED_PROTOCOLS.has(type)) return null;

  const tag = String(p.name || '').trim();
  const server = String(p.server || '').trim();
  const port = parseIntSafe(p.port);
  if (!tag || !server || !port) return null;

  if (type === 'trojan') {
    const out: SingboxOutbound = {
      type: 'trojan',
      tag,
      server,
      server_port: port,
      password: String(p.password || ''),
      tls: {
        enabled: true,
        server_name: String(p.sni || p.servername || server),
        insecure: parseBool(p['skip-cert-verify']),
        ...(Array.isArray(p.alpn) && p.alpn.length ? { alpn: p.alpn } : {}),
        ...(p['client-fingerprint']
          ? { utls: { enabled: true, fingerprint: String(p['client-fingerprint']) } }
          : {}),
      },
    };
    const transport = buildTransportFromClash(p);
    if (transport) out.transport = transport;
    return out;
  }

  if (type === 'vless') {
    const tlsEnabled = p.tls === undefined ? true : parseBool(p.tls);
    const realityOpts = p['reality-opts'] as Record<string, unknown> | undefined;
    const tlsObj: Record<string, unknown> = {
      enabled: tlsEnabled,
      server_name: String(p.servername || p.sni || server),
      insecure: parseBool(p['skip-cert-verify']),
    };
    if (Array.isArray(p.alpn) && p.alpn.length) tlsObj.alpn = p.alpn;
    if (p['client-fingerprint'] || realityOpts) {
      tlsObj.utls = { enabled: true, fingerprint: String(p['client-fingerprint'] || 'chrome') };
    }
    if (realityOpts && realityOpts['public-key']) {
      tlsObj.enabled = true;
      tlsObj.reality = {
        enabled: true,
        public_key: String(realityOpts['public-key']),
        short_id: String(realityOpts['short-id'] || ''),
      };
    }
    const out: SingboxOutbound = {
      type: 'vless',
      tag,
      server,
      server_port: port,
      uuid: String(p.uuid || ''),
      ...(p.flow ? { flow: String(p.flow) } : {}),
      ...(tlsObj.enabled ? { tls: tlsObj } : {}),
    };
    const transport = buildTransportFromClash(p);
    if (transport) out.transport = transport;
    return out;
  }

  if (type === 'hysteria2') {
    const out: SingboxOutbound = {
      type: 'hysteria2',
      tag,
      server,
      server_port: port,
      password: String(p.password || ''),
      tls: {
        enabled: true,
        server_name: String(p.sni || server),
        insecure: parseBool(p['skip-cert-verify']),
        alpn: Array.isArray(p.alpn) && p.alpn.length ? p.alpn : ['h3'],
      },
    };
    const up = parseIntSafe(p.up);
    const down = parseIntSafe(p.down);
    if (up > 0) out.up_mbps = up;
    if (down > 0) out.down_mbps = down;
    if (p.obfs && String(p.obfs).toLowerCase() === 'salamander' && p['obfs-password']) {
      out.obfs = {
        type: 'salamander',
        password: String(p['obfs-password']),
      };
    }
    return out;
  }

  return null;
}

function parseUriLine(line: string): SingboxOutbound | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('#')) return null;

  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return null;
  }

  const scheme = u.protocol.replace(/:$/, '').toLowerCase();
  const tag = decodeURIComponent(u.hash.replace(/^#/, '') || `${u.hostname}:${u.port}`).trim();
  const server = u.hostname.replace(/^\[|\]$/g, '');
  const port = parseInt(u.port || '443', 10);
  const q = u.searchParams;

  if (scheme === 'trojan') {
    const out: SingboxOutbound = {
      type: 'trojan',
      tag,
      server,
      server_port: port,
      password: decodeURIComponent(u.username),
      tls: {
        enabled: true,
        server_name: q.get('sni') || q.get('peer') || server,
        insecure: parseBool(q.get('allowInsecure') || q.get('insecure')),
        ...(q.get('alpn') ? { alpn: q.get('alpn')!.split(',').filter(Boolean) } : {}),
        ...(q.get('fp') ? { utls: { enabled: true, fingerprint: q.get('fp')! } } : {}),
      },
    };
    const tType = (q.get('type') || '').toLowerCase();
    if (tType === 'ws') {
      out.transport = {
        type: 'ws',
        path: q.get('path') || '/',
        ...(q.get('host') ? { headers: { Host: q.get('host')! } } : {}),
      };
    } else if (tType === 'grpc') {
      out.transport = { type: 'grpc', service_name: q.get('serviceName') || '' };
    } else if (tType === 'httpupgrade') {
      out.transport = {
        type: 'httpupgrade',
        path: q.get('path') || '/',
        ...(q.get('host') ? { host: q.get('host')! } : {}),
      };
    }
    return out;
  }

  if (scheme === 'vless') {
    const sec = (q.get('security') || 'tls').toLowerCase();
    const out: SingboxOutbound = {
      type: 'vless',
      tag,
      server,
      server_port: port,
      uuid: decodeURIComponent(u.username),
      ...(q.get('flow') ? { flow: q.get('flow')! } : {}),
    };
    if (sec === 'tls' || sec === 'reality') {
      const tlsObj: Record<string, unknown> = {
        enabled: true,
        server_name: q.get('sni') || server,
        insecure: parseBool(q.get('allowInsecure') || q.get('insecure')),
      };
      if (q.get('alpn')) tlsObj.alpn = q.get('alpn')!.split(',').filter(Boolean);
      if (q.get('fp') || sec === 'reality') {
        tlsObj.utls = { enabled: true, fingerprint: q.get('fp') || 'chrome' };
      }
      if (sec === 'reality' && q.get('pbk')) {
        tlsObj.reality = {
          enabled: true,
          public_key: q.get('pbk')!,
          short_id: q.get('sid') || '',
        };
      }
      out.tls = tlsObj;
    }
    const tType = (q.get('type') || '').toLowerCase();
    if (tType === 'ws') {
      out.transport = {
        type: 'ws',
        path: q.get('path') || '/',
        ...(q.get('host') ? { headers: { Host: q.get('host')! } } : {}),
      };
    } else if (tType === 'grpc') {
      out.transport = { type: 'grpc', service_name: q.get('serviceName') || '' };
    } else if (tType === 'httpupgrade') {
      out.transport = {
        type: 'httpupgrade',
        path: q.get('path') || '/',
        ...(q.get('host') ? { host: q.get('host')! } : {}),
      };
    }
    return out;
  }

  if (scheme === 'hysteria2' || scheme === 'hy2') {
    const out: SingboxOutbound = {
      type: 'hysteria2',
      tag,
      server,
      server_port: port,
      password: decodeURIComponent(u.username),
      tls: {
        enabled: true,
        server_name: q.get('sni') || server,
        insecure: parseBool(q.get('insecure')),
        alpn: q.get('alpn') ? q.get('alpn')!.split(',').filter(Boolean) : ['h3'],
      },
    };
    if (q.get('obfs') === 'salamander' && q.get('obfs-password')) {
      out.obfs = { type: 'salamander', password: q.get('obfs-password')! };
    }
    const up = parseIntSafe(q.get('upmbps') || q.get('up'));
    const down = parseIntSafe(q.get('downmbps') || q.get('down'));
    if (up > 0) out.up_mbps = up;
    if (down > 0) out.down_mbps = down;
    return out;
  }

  return null;
}

/**
 * Parse a single node URI line (`vless://...`, `hysteria2://...`, `hy2://...`, `trojan://...`)
 * with optional trailing group hints: `<uri> | 👉 手动选择,🤖 AI 平台`
 */
export function parseNodeUriEntry(rawLine: string): CustomNodeInput | null {
  const trimmed = rawLine.trim();
  if (!trimmed || trimmed.startsWith('#')) return null;

  let uriPart = trimmed;
  let groups: string[] | undefined;
  const pipeIdx = trimmed.indexOf(' | ');
  if (pipeIdx > 0) {
    uriPart = trimmed.slice(0, pipeIdx).trim();
    groups = trimmed
      .slice(pipeIdx + 3)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }

  const parsed = parseUriLine(uriPart);
  if (!parsed) return null;
  return {
    ...parsed,
    groups: groups && groups.length > 0 ? groups : ['👉 手动选择'],
    include_in_auto: false,
  };
}

/** Parse either Clash YAML or Base64 / plain URI subscription text into sing-box outbounds */
export function parseSubscription(rawText: string): SingboxOutbound[] {
  const trimmed = rawText.trim();
  if (!trimmed) return [];

  // Clash YAML detection
  if (/^proxies\s*:/m.test(trimmed)) {
    const proxies = parseClashProxies(trimmed);
    const out: SingboxOutbound[] = [];
    for (const p of proxies) {
      const converted = clashProxyToSingbox(p);
      if (converted) out.push(converted);
    }
    return out;
  }

  // Raw URI list or Base64-encoded URI list
  const text = /^(trojan|vless|hysteria2|hy2):\/\//m.test(trimmed) ? trimmed : decodeBase64Safe(trimmed);
  const out: SingboxOutbound[] = [];
  for (const line of text.split(/\r?\n/)) {
    const parsed = parseUriLine(line);
    if (parsed) out.push(parsed);
  }
  return out;
}

/** Apply multiplex policy where supported by sing-box (skips hy2 and vless xtls-rprx-vision) */
export function applyMultiplex(outbounds: SingboxOutbound[], policy?: MuxPolicy): SingboxOutbound[] {
  if (!policy || !policy.enabled) return outbounds;
  const allowed = new Set((policy.apply_to || ['trojan', 'vless']).map((s) => s.toLowerCase()));
  return outbounds.map((o) => {
    if (!allowed.has(o.type)) return o;
    if (o.type === 'hysteria2') return o;
    if (o.type === 'vless' && o.flow) return o; // sing-box forbids mux with xtls-rprx-vision
    if (o.multiplex) return o; // keep node's explicit multiplex setting
    const mux: Record<string, unknown> = {
      enabled: true,
      protocol: policy.protocol || 'h2mux',
      max_connections: policy.max_connections || 4,
      padding: policy.padding ?? true,
    };
    if (policy.min_streams) mux.min_streams = policy.min_streams;
    if (policy.max_streams) mux.max_streams = policy.max_streams;
    return { ...o, multiplex: mux };
  });
}

export function deduplicateTags(outbounds: SingboxOutbound[]): SingboxOutbound[] {
  const seen = new Map<string, number>();
  return outbounds.map((o) => {
    const count = seen.get(o.tag) || 0;
    seen.set(o.tag, count + 1);
    if (count === 0) return o;
    return { ...o, tag: `${o.tag} #${count + 1}` };
  });
}
