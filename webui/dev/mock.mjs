// Pretends to be the core, with an invented household. Serves dist/ at /ui/ and the API
// on the same port, or only the API for `npm run dev`.
//   node dev/mock.mjs [port] [connections] [--secret=x] [--quiet] [--no-flows]
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const [port = 9998, wanted = 140] = args.filter((a) => !a.startsWith('--')).map(Number);
const secret = args.find((a) => a.startsWith('--secret='))?.slice(9) ?? '';
const quiet = args.includes('--quiet');
const noFlows = args.includes('--no-flows');
const dist = fileURLToPath(new URL('../dist/', import.meta.url));
const MB = 1024 * 1024;

// A repeatable random source keeps screenshots comparable.
let seed = 42;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
const pick = (list) => list[Math.floor(rnd() * list.length)];

const devices = [
  ['192.168.31.12', 'iPhone'], ['192.168.31.18', 'MacBook-Pro'], ['192.168.31.23', 'Apple-TV'],
  ['192.168.31.31', 'PS5'], ['192.168.31.40', 'iPad'], ['192.168.31.52', 'NAS'],
  ['192.168.31.77', ''], ['192.168.31.104', 'Mi-TV'],
].map(([ip, name], i) => ({ ip, name, mac: `a4:5e:60:0${i}:1c:2${i}` }));
// Most devices also have an IPv6 address, which the core lists after the IPv4 leases.
const devices6 = devices.filter((_, i) => i % 3 !== 2).map((d, i) => ({ ...d, ip: `2001:db8:31::${(0xa1b2 + i * 977).toString(16)}` }));
const nodes = ['香港 01 IEPL', '香港 02 IEPL', '日本 03 专线', '美国 01 洛杉矶', '新加坡 02', '日本 05 大阪', '美国 07 圣何塞', '台湾 01', '韩国 02', '新加坡 04', '香港 03 BGP', '德国 01 法兰克福'];
const sites = [
  ['rr4---sn-npoe7ner.googlevideo.com', '📹 油管视频', 2], ['ipv4-c012-hkg001-ix.1.oca.nflxvideo.net', '🎥 奈飞视频', 0],
  ['api.anthropic.com', '🤖 AI 平台', 3], ['chatgpt.com', '🤖 AI 平台', 3], ['www.google.com', '🇬 谷歌服务', 0],
  ['github.com', '🚀 节点选择', 0], ['objects.githubusercontent.com', '🚀 节点选择', 0], ['x.com', '🚀 节点选择', 0],
  ['149.154.175.53', '📲 电报消息', 4], ['cdn.discordapp.com', '🚀 节点选择', 0], ['registry-1.docker.io', '🚀 节点选择', 2],
  ['gateway.icloud.com', '🍎 苹果服务', -1], ['steamcdn-a.akamaihd.net', '🕹️ 游戏平台', -1], ['gs2.ww.prod.dl.playstation.net', '🕹️ 游戏平台', -1],
  ['api.bilibili.com', '🎯 全球直连', -1], ['update.miui.com', '🎯 全球直连', -1],
];

const selected = {
  '🚀 节点选择': '♻️ 自动选择', '👉 手动选择': nodes[0], '♻️ 自动选择': nodes[0], '🤖 AI 平台': '🇺🇸 美国节点', '📹 油管视频': '🇯🇵 日本节点',
  '🎥 奈飞视频': '🚀 节点选择', '📲 电报消息': '🇸🇬 新加坡节点', '🇬 谷歌服务': '🚀 节点选择', '🍎 苹果服务': 'DIRECT', '🕹️ 游戏平台': 'DIRECT',
  '🐟 漏网之鱼': '🚀 节点选择', '🎯 全球直连': 'DIRECT', '🇭🇰 香港节点': nodes[0], '🇯🇵 日本节点': nodes[2], '🇺🇸 美国节点': nodes[3], '🇸🇬 新加坡节点': nodes[4],
};
const region = (word) => nodes.filter((n) => n.startsWith(word));
const members = {
  '🚀 节点选择': ['♻️ 自动选择', '👉 手动选择', '🇭🇰 香港节点', '🇯🇵 日本节点', '🇺🇸 美国节点', '🇸🇬 新加坡节点', 'DIRECT'], '👉 手动选择': nodes, '♻️ 自动选择': nodes,
  '🤖 AI 平台': ['🇺🇸 美国节点', '🇯🇵 日本节点', '🇸🇬 新加坡节点', '🚀 节点选择'], '📹 油管视频': ['🚀 节点选择', '🇭🇰 香港节点', '🇯🇵 日本节点', '🇺🇸 美国节点'],
  '🎥 奈飞视频': ['🚀 节点选择', '🇸🇬 新加坡节点', '🇯🇵 日本节点'], '📲 电报消息': ['🚀 节点选择', '🇸🇬 新加坡节点', '🇭🇰 香港节点'], '🇬 谷歌服务': ['🚀 节点选择', '🇺🇸 美国节点'],
  '🍎 苹果服务': ['DIRECT', '🚀 节点选择'], '🕹️ 游戏平台': ['DIRECT', '🚀 节点选择'], '🐟 漏网之鱼': ['🚀 节点选择', 'DIRECT'], '🎯 全球直连': ['DIRECT', '🚀 节点选择'],
  '🇭🇰 香港节点': region('香港'), '🇯🇵 日本节点': region('日本'), '🇺🇸 美国节点': region('美国'), '🇸🇬 新加坡节点': region('新加坡'),
};
const URLTEST = new Set(['♻️ 自动选择', '🇭🇰 香港节点', '🇯🇵 日本节点', '🇺🇸 美国节点', '🇸🇬 新加坡节点']);
const delays = Object.fromEntries(nodes.map((n, i) => [n, i === 7 ? 0 : Math.round(38 + rnd() * 120 + (i % 4) * 70)]));
delete delays[nodes[8]];
const leafOf = (tag) => (selected[tag] ? leafOf(selected[tag]) : tag);
const history = (tag) => (delays[leafOf(tag)] === undefined ? [] : [{ time: new Date().toISOString(), delay: delays[leafOf(tag)] }]);
const proxies = () => {
  const groups = Object.keys(members);
  const out = { DIRECT: { name: 'DIRECT', type: 'Direct', history: [] }, REJECT: { name: 'REJECT', type: 'Reject', history: [] } };
  for (const n of nodes) out[n] = { name: n, type: n.charCodeAt(4) % 2 ? 'Hysteria2' : 'Vless', udp: true, history: history(n) };
  for (const g of groups) out[g] = { name: g, type: URLTEST.has(g) ? 'URLTest' : 'Selector', now: selected[g], all: members[g], history: history(g) };
  out.GLOBAL = { name: 'GLOBAL', type: 'Fallback', now: groups[0], all: [...groups, ...nodes], history: [] };
  return out;
};

let conns = [];
const closed = new Map();
const totals = { up: 0, down: 0 };
let speed = { up: 0, down: 0 };
const spawn = (age = 0) => {
  const [host, group, node] = pick(sites);
  const device = host.includes('googlevideo') ? devices[rnd() < 0.6 ? 2 : 7] : host.includes('playstation') ? devices[3] : pick(devices);
  const leaf = node < 0 ? 'DIRECT' : nodes[node];
  const heavy = /video|playstation|docker/.test(host) && rnd() < 0.55;
  const domain = /[a-z]/.test(host);
  return {
    id: randomUUID(), start: new Date(Date.now() - age * 1000).toISOString(), upload: 0, download: 0, chains: [leaf, group],
    rule: `rule_set=${group.slice(-4)} => route(${group})`, life: heavy ? 60 + rnd() * 200 : 4 + rnd() * 90,
    pace: quiet ? 0 : heavy ? (0.3 + rnd() ** 2 * 5) * MB : rnd() ** 4 * 160 * 1024, beat: rnd() * 6,
    metadata: { network: rnd() < 0.24 ? 'udp' : 'tcp', type: 'ebpf', sourceIP: (rnd() < 0.4 && devices6.find((d) => d.mac === device.mac)?.ip) || device.ip, sourcePort: '51234', destinationIP: domain ? '198.18.0.21' : host, destinationPort: '443', host: domain ? host : '' },
  };
};
if (!quiet) for (let i = 0; i < wanted; i++) conns.push(spawn(rnd() * 900));
const retire = (c) => {
  const key = `${c.metadata.sourceIP}|${c.chains[0]}`;
  const e = closed.get(key) ?? { up: 0, down: 0 };
  closed.set(key, { up: e.up + c.upload, down: e.down + c.download });
};
setInterval(() => {
  speed = { up: 0, down: 0 };
  const t = Date.now() / 1000;
  conns = conns.filter((c) => {
    const down = Math.max(0, c.pace * (0.7 + 0.6 * Math.sin(t / 3 + c.beat)) * (0.8 + Math.random() * 0.4));
    const up = down * (c.chains[1].includes('AI') ? 0.8 : 0.035);
    c.download += Math.round(down);
    c.upload += Math.round(up);
    speed.down += down;
    speed.up += up;
    if ((c.life -= Math.random() < 0.5 ? 1 : 0) > 0) return true;
    retire(c);
    return false;
  });
  totals.up += speed.up;
  totals.down += speed.down;
  while (!quiet && conns.length < wanted) conns.push(spawn());
}, 1000);

const wire = ({ life, pace, beat, ...c }) => c;
const flows = () => {
  const map = new Map([...closed].map(([k, v]) => [k, { ...v, n: 0 }]));
  for (const c of conns) {
    const key = `${c.metadata.sourceIP}|${c.chains[0]}`;
    const e = map.get(key) ?? { up: 0, down: 0, n: 0 };
    map.set(key, { up: e.up + c.upload, down: e.down + c.download, n: e.n + 1 });
  }
  return {
    epoch: 1, time_ms: Date.now(), active_connections: conns.length,
    flows: [...map].map(([k, v]) => {
      const [client, node] = k.split('|');
      return { client, node, proxied: node !== 'DIRECT', upload: v.up, download: v.down, connections: v.n };
    }),
  };
};

let recording = true;
const day = (back) => {
  const d = new Date(Date.now() - back * 864e5);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const summary = (range) => {
  const days = { today: 1, '7d': 7, '30d': 30, all: 46 }[range] ?? 1;
  const daily = Array.from({ length: days }, (_, i) => {
    const back = days - 1 - i;
    const wave = 0.6 + 0.4 * Math.sin(back * 1.7) + (back % 7 === 2 ? 0.7 : 0);
    const p = quiet ? 0 : wave * 11 * 1024 * MB;
    const q = quiet ? 0 : (1.2 - 0.3 * wave) * 5 * 1024 * MB;
    return { date: day(back), proxied_upload: p * 0.05, proxied_download: p * 0.95, direct_upload: q * 0.09, direct_download: q * 0.91, upload: p * 0.05 + q * 0.09, download: p * 0.95 + q * 0.91, connections: Math.round(wave * 21000) };
  });
  const sum = (k) => daily.reduce((n, d) => n + d[k], 0);
  const keys = ['upload', 'download', 'proxied_upload', 'proxied_download', 'direct_upload', 'direct_download', 'connections'];
  return { enabled: recording, range, ...Object.fromEntries(keys.map((k) => [k, sum(k)])), active_connections: conns.length, node_count: 13, target_count: quiet ? 0 : 2841, proxied_targets: 1920, client_count: 8, daily };
};
const dashboard = (q) => {
  const s = summary(q.get('range'));
  const now = Math.floor(Date.now() / 1000);
  const total = s.upload + s.download;
  const row = (i, share) => ({ upload: total * share * 0.06, download: total * share * 0.94, connections: Math.round(9000 * share) + 3, last_seen: now - i * i * 17 });
  let targets = Array.from({ length: 420 }, (_, i) => {
    const [host, , node] = sites[i % sites.length];
    return { target: i < sites.length ? host : `cdn-${i}.${host}`, is_domain: true, proxied: node >= 0, last_node: node < 0 ? 'DIRECT' : nodes[node], ...row(i, 0.24 / (i + 1.4)) };
  }).filter((t) => (q.get('scope') === 'all' || t.proxied === (q.get('scope') === 'proxied')) && `${t.target} ${t.last_node}`.includes(q.get('q') || ''));
  const key = { total: (t) => t.upload + t.download, down: (t) => t.download, up: (t) => t.upload, conns: (t) => t.connections, last_seen: (t) => t.last_seen }[q.get('sort')];
  targets = targets.sort((a, b) => key(b) - key(a));
  return {
    summary: s, targets_total: targets.length, targets: quiet ? [] : targets.slice(0, Number(q.get('limit') || 100)),
    nodes: quiet ? [] : ['DIRECT', ...nodes].map((tag, i) => ({ tag, type: tag === 'DIRECT' ? 'direct' : 'vless', proxied: tag !== 'DIRECT', ...row(i, 0.32 / (i + 1)) })),
    clients: quiet ? [] : devices.map((d, i) => ({ ip: d.ip, ...row(i, 0.35 / (i + 1)), proxied_upload: (total * 0.02) / (i + 1), proxied_download: (total * (0.08 + 0.13 * rnd())) / (i + 1) })),
  };
};

let mode = 'Rule';
let rules = ['# 自定义规则，按顺序匹配', 'RULE-SET,ai,🤖 AI 平台', 'DOMAIN-SUFFIX,cmbchina.com,🎯 全球直连', 'DOMAIN,assets.plex.tv,DIRECT', '# DOMAIN-KEYWORD,gov.hk,🚀 节点选择', 'WILDCARD,vpn-*.corp.com,DIRECT', '', 'IP-CIDR,103.136.187.119/32,🇭🇰 香港节点', 'RULE-SET,ads,REJECT'];
const started = Date.now() - 1.23e8;
const status = () => ({
  version: '1.14.0-mi', variant: 'ebpf-openwrt618', go_version: 'go1.27.5', arch: 'linux/arm64', tags: 'with_quic,with_utls,with_clash_api,with_ebpf', uptime_seconds: (Date.now() - started) / 1000,
  memory_inuse: 31.4 * MB, memory_sys: 52 * MB, goroutines: 68 + conns.length * 2, active_connections: conns.length, mode, mode_list: ['Rule', 'Global', 'Direct'], stats_enabled: recording,
  stats_last_flush: '', config_mtime: Math.floor(started / 1000), update_available: true, bypass_macs: [devices[5].mac, '00:11:32:aa:bb:cc'], bypass_ips: ['192.168.31.200'],
});

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const body = async (req) => {
  let text = '';
  for await (const chunk of req) text += chunk;
  return text ? JSON.parse(text) : {};
};
async function api(req, url) {
  const path = decodeURIComponent(url.pathname);
  const at = `${req.method} ${path}`;
  switch (at) {
    case 'GET /api/system/status': return status();
    case 'GET /api/system/devices': return { devices: [...devices, ...devices6] };
    case 'GET /api/system/rules': return { path: '/data/mi-singbox/custom_rules.conf', lines: rules };
    case 'PUT /api/system/rules': rules = (await body(req)).lines; return { path: '/data/mi-singbox/custom_rules.conf', lines: rules };
    case 'POST /api/system/update': await wait(1400); return { ok: true, output: '已下载配置\n校验通过\n已热重载', duration_ms: 1384 };
    case 'POST /api/system/reload': return { ok: true };
    case 'GET /api/stats/flows': return noFlows ? null : flows();
    case 'GET /api/stats/summary': return summary(url.searchParams.get('range'));
    case 'GET /api/stats/dashboard': return dashboard(url.searchParams);
    case 'PUT /api/stats/config': recording = (await body(req)).enabled; return { enabled: recording };
    case 'POST /api/stats/flush': case 'POST /api/stats/reset': return { ok: true };
    case 'PATCH /configs': mode = (await body(req)).mode; return undefined;
    case 'GET /proxies': return { proxies: proxies() };
    case 'DELETE /connections': conns.forEach(retire); conns = []; return undefined;
  }
  let m;
  if (req.method === 'DELETE' && (m = path.match(/^\/connections\/(.+)$/))) {
    conns = conns.filter((c) => c.id !== m[1] || void retire(c));
    return undefined;
  }
  if (req.method === 'PUT' && (m = path.match(/^\/proxies\/(.+)$/))) {
    selected[m[1]] = (await body(req)).name;
    return undefined;
  }
  if ((m = path.match(/^\/group\/(.+)\/delay$/))) {
    await wait(900);
    const out = {};
    for (const n of members[m[1]]) if (leafOf(n) !== nodes[7]) out[n] = delays[leafOf(n)] = Math.round(40 + Math.random() * 420);
    return out;
  }
  if ((m = path.match(/^\/proxies\/(.+)\/delay$/))) {
    await wait(500);
    return { delay: (delays[leafOf(m[1])] = Math.round(40 + Math.random() * 420)) };
  }
  return null;
}

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.txt': 'text/plain' };
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://mock');
  if (url.pathname === '/' || url.pathname === '/ui') return res.writeHead(302, { location: '/ui/' }).end();
  if (url.pathname.startsWith('/ui/')) {
    const file = join(dist, normalize(url.pathname.slice(4)) || 'index.html');
    const path = url.pathname === '/ui/' ? join(dist, 'index.html') : file;
    if (!path.startsWith(dist) || !existsSync(path)) return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': MIME[extname(path)] ?? 'application/octet-stream' });
    return createReadStream(path).pipe(res);
  }
  const reply = (code, data) => res.writeHead(code, { 'content-type': 'application/json' }).end(data === undefined ? undefined : JSON.stringify(data));
  if (secret && req.headers.authorization !== `Bearer ${secret}`) return reply(401, { message: 'Unauthorized' });
  const data = await api(req, url);
  if (data === null) return res.writeHead(404, { 'content-type': 'text/plain' }).end('404 page not found');
  return data === undefined ? reply(204) : reply(200, data);
});

function frame(text) {
  const data = Buffer.from(text);
  const head = data.length < 126 ? Buffer.from([0x81, data.length]) : data.length < 65536 ? Buffer.alloc(4) : Buffer.alloc(10);
  if (head.length === 4) head.set([0x81, 126]), head.writeUInt16BE(data.length, 2);
  if (head.length === 10) head.set([0x81, 127]), head.writeBigUInt64BE(BigInt(data.length), 2);
  return Buffer.concat([head, data]);
}
const messages = {
  '/traffic': () => ({ up: Math.round(speed.up), down: Math.round(speed.down) }),
  '/connections': () => ({ downloadTotal: totals.down, uploadTotal: totals.up, memory: 31 * MB, connections: conns.map(wire) }),
};
const LEVELS = ['debug', 'info', 'warning', 'error'];
server.on('upgrade', (req, socket) => {
  const url = new URL(req.url, 'http://mock');
  if (secret && url.searchParams.get('token') !== secret) return socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n');
  const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  const log = () => {
    const level = LEVELS.indexOf(url.searchParams.get('level') || 'info');
    const c = conns.length ? pick(conns) : null;
    const type = pick(['debug', 'debug', 'debug', 'info', 'info', 'info', 'warning', 'error']);
    if (LEVELS.indexOf(type) < level) return null;
    const text = { debug: 'dns: cached response for ', info: 'inbound/ebpf[ebpf-in]: inbound connection to ', warning: 'dns: slow upstream while resolving ', error: 'connection: open outbound connection: i/o timeout to ' }[type];
    return { type, payload: `${text}${c?.metadata.host || c?.metadata.destinationIP || 'localhost'}:443` };
  };
  const send = () => {
    const data = url.pathname === '/logs' ? log() : messages[url.pathname]?.();
    if (data) socket.write(frame(JSON.stringify(data)));
  };
  send();
  const timer = setInterval(send, url.pathname === '/logs' ? 120 : 1000);
  const end = () => (clearInterval(timer), socket.destroy());
  // Clients only ever send a close frame.
  socket.on('data', end).on('close', () => clearInterval(timer)).on('error', end);
});
server.listen(port, () => console.log(`mock core on http://127.0.0.1:${port}/ui/`));
