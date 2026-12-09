import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { buildSingboxConfig } from '../src/builder.ts';
import worker from '../src/index.ts';
import { applyMultiplex, parseNodeUriEntry, parseSubscription } from '../src/parser.ts';
import { compileRuleLines, extractProxyNodeBypasses } from '../src/rules.ts';

test('parseSubscription parses Clash YAML (flow + block) and filters unsupported types', () => {
  const clashYaml = `
port: 7890
proxies:
  - { name: "🇭🇰 HK-Trojan-1", type: trojan, server: hk1.direct.137872.xyz, port: 443, password: "pw1", sni: hk1.direct.137872.xyz, skip-cert-verify: false }
  - name: "🇯🇵 JP-VLESS-WS"
    type: vless
    server: jp1.relay.137872.xyz
    port: 443
    uuid: 11111111-1111-1111-1111-111111111111
    tls: true
    servername: jp1.relay.137872.xyz
    network: ws
    ws-opts:
      path: /ws
      headers:
        Host: jp1.relay.137872.xyz
  - name: "🇺🇸 US-HY2"
    type: hysteria2
    server: us1.example.com
    port: 20000
    password: "hy2pw"
    sni: us1.example.com
    obfs: salamander
    obfs-password: "obfspw"
    up: "30 Mbps"
    down: "100 Mbps"
  - { name: "Unsupported-SS", type: ss, server: ss.example.com, port: 8388, cipher: aes-128-gcm, password: "x" }
`;

  const nodes = parseSubscription(clashYaml);
  assert.equal(nodes.length, 3);
  assert.equal(nodes[0].type, 'trojan');
  assert.equal(nodes[1].type, 'vless');
  assert.deepEqual(nodes[1].transport, { type: 'ws', path: '/ws', headers: { Host: 'jp1.relay.137872.xyz' } });
  assert.equal(nodes[2].type, 'hysteria2');
  assert.deepEqual(nodes[2].obfs, { type: 'salamander', password: 'obfspw' });
});

test('parseSubscription parses airport block-style YAML where each item starts with a bare `-`', () => {
  const yaml = `
proxies:
  -
    name: "🇭🇰 HK-1"
    type: trojan
    server: hk1.direct.137872.xyz
    port: 443
    password: pw1
    sni: hk1.direct.137872.xyz
    ws-opts:
      path: /x
  -
    name: "🇯🇵 JP-2"
    type: trojan
    server: jp2.direct.137872.xyz
    port: 443
    password: pw2
proxy-groups:
  - name: PROXY
`;
  const nodes = parseSubscription(yaml);
  assert.equal(nodes.length, 2);
  assert.equal(nodes[0].tag, '🇭🇰 HK-1');
  assert.equal(nodes[1].tag, '🇯🇵 JP-2');
  assert.equal(nodes[1].server, 'jp2.direct.137872.xyz');
});

test('parseNodeUriEntry parses VLESS Reality (type=tcp, encoded alpn) and Hysteria2 (trailing slash) with groups', () => {
  const vless = parseNodeUriEntry(
    'vless://11111111-1111-1111-1111-111111111111@tkproxy.example.zip:28443?encryption=none&flow=xtls-rprx-vision&security=reality&sni=www.microsoft.com&alpn=h2%2Chttp%2F1.1&fp=chrome&pbk=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA&sid=56ec1a59073ca1ae&type=tcp#tencent-tokyo | 👉 手动选择,🤖 AI 平台'
  );
  assert.ok(vless);
  assert.equal(vless.tag, 'tencent-tokyo');
  assert.equal(vless.server, 'tkproxy.example.zip');
  assert.equal(vless.server_port, 28443);
  assert.equal(vless.flow, 'xtls-rprx-vision');
  assert.equal(vless.transport, undefined);
  assert.deepEqual((vless.tls as any).alpn, ['h2', 'http/1.1']);
  assert.equal((vless.tls as any).reality.short_id, '56ec1a59073ca1ae');
  assert.deepEqual(vless.groups, ['👉 手动选择', '🤖 AI 平台']);

  const hy2 = parseNodeUriEntry(
    'hysteria2://secretpw@proxy.example.zip:20000/?sni=proxy.example.zip&obfs=salamander&obfs-password=obfspw#litemoe-hy2'
  );
  assert.ok(hy2);
  assert.equal(hy2.type, 'hysteria2');
  assert.equal(hy2.tag, 'litemoe-hy2');
  assert.equal(hy2.server, 'proxy.example.zip');
  assert.equal(hy2.server_port, 20000);
  assert.deepEqual(hy2.obfs, { type: 'salamander', password: 'obfspw' });
});

test('compileRuleLines handles wildcards, ShellCrash aliases, IP-CIDR, and DIRECT DNS bypass', () => {
  const compiled = compileRuleLines([
    '- DOMAIN,assets.plex.tv,🚀 节点选择',
    '- DOMAIN,*.plex.tv,DIRECT',
    'WILDCARD,vpn-*.corp.example.com,DIRECT',
    'DOMAIN-SUFFIX,openrouter.ai,🤖 人工智能',
    'IP-CIDR,103.136.187.119,DIRECT,no-resolve',
  ]);
  assert.deepEqual(compiled.routeRules[0], { domain: ['assets.plex.tv'], outbound: '🚀 节点选择' });
  assert.deepEqual(compiled.routeRules[1], { domain_suffix: ['plex.tv'], outbound: 'DIRECT' });
  assert.deepEqual(compiled.routeRules[2], { domain_regex: ['^vpn-.*\\.corp\\.example\\.com$'], outbound: 'DIRECT' });
  assert.deepEqual(compiled.routeRules[3], { domain_suffix: ['openrouter.ai'], outbound: '🤖 AI 平台' });
  assert.deepEqual(compiled.routeRules[4], { ip_cidr: ['103.136.187.119/32'], outbound: 'DIRECT' });
  assert.ok(compiled.directDnsSuffixes.includes('plex.tv'));
  assert.ok(compiled.directDnsRegexes.includes('^vpn-.*\\.corp\\.example\\.com$'));
  assert.ok(!compiled.directDnsDomains.includes('assets.plex.tv'));
});

test('extractProxyNodeBypasses auto-exempts proxy domains, shared airport parent domains, and IPs', () => {
  const nodes = parseSubscription([
    'trojan://pw@a.direct.137872.xyz:443#N1',
    'trojan://pw@b.relay.137872.xyz:443#N2',
    'vless://11111111-1111-1111-1111-111111111111@tkproxy.example.zip:28443?security=reality&pbk=abc#N3',
    'hy2://pw@proxy.example.zip:20000#N4',
    'hy2://pw@103.136.187.119:20000#N5',
  ].join('\n'));
  const bypass = extractProxyNodeBypasses(nodes);
  assert.ok(bypass.suffixes.includes('137872.xyz'), 'shared airport parent domain must be auto-exempted');
  assert.ok(bypass.suffixes.includes('example.zip'), 'shared self-hosted parent domain must be auto-exempted');
  assert.ok(bypass.cidrs.includes('103.136.187.119/32'));
});

test('applyMultiplex enables mux on trojan & plain vless, skips hy2 and vless vision', () => {
  const nodes = parseSubscription([
    'trojan://pw@a.com:443#T1',
    'vless://11111111-1111-1111-1111-111111111111@b.com:443?security=tls&type=ws&path=/v#V-WS',
    'vless://11111111-1111-1111-1111-111111111111@c.com:443?security=reality&flow=xtls-rprx-vision&pbk=abc#V-Vision',
    'hy2://pw@d.com:443#H1',
  ].join('\n'));
  const res = applyMultiplex(nodes, { enabled: true, protocol: 'h2mux', max_connections: 4, padding: true });
  assert.ok(res[0].multiplex);
  assert.ok(res[1].multiplex);
  assert.equal(res[2].multiplex, undefined);
  assert.equal(res[3].multiplex, undefined);
});

test('POST /convert merges dynamic node URIs + wildcard rules + VPN bypass and passes custom sing-box check', async () => {
  const req = new Request('https://sub.example.workers.dev/convert?token=secret123', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      nodes: [
        'vless://11111111-1111-1111-1111-111111111111@tkproxy.example.zip:28443?encryption=none&flow=xtls-rprx-vision&security=reality&sni=www.microsoft.com&alpn=h2%2Chttp%2F1.1&fp=chrome&pbk=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA&sid=56ec1a59073ca1ae&type=tcp#tencent-tokyo | 👉 手动选择,🤖 AI 平台',
        'hysteria2://secretpw@proxy.example.zip:20000/?sni=proxy.example.zip&obfs=salamander&obfs-password=obfspw#litemoe-hy2',
        'trojan://pw@hk1.direct.137872.xyz:443?sni=hk1.direct.137872.xyz#🇭🇰%20HK-1',
        'trojan://pw@sg1.relay.137872.xyz:443?sni=sg1.relay.137872.xyz#🇸🇬%20SG-1',
      ],
      custom_rules: [
        'WILDCARD,*.mycompany-vpn.com,DIRECT',
        'WILDCARD,gp-*.synopsys.com,DIRECT',
        'DOMAIN-SUFFIX,claude.ai,🤖 AI 平台',
      ],
      bypass_direct: ['*.globalprotect.com', '198.51.100.10'],
      ruleset_mode: 'remote',
      clash_secret: 'test-secret',
    }),
  });

  const res = await worker.fetch(req, { ACCESS_TOKEN: 'secret123' });
  assert.equal(res.status, 200);
  const jsonStr = await res.text();
  const cfg = JSON.parse(jsonStr);

  // Verify anti-double-tunnel, VPN, UU TURN, & Cloudflare Tunnel IPv6 rules
  const routeRules = cfg.route.rules as Array<Record<string, unknown>>;
  assert.ok(routeRules.some((r) => Array.isArray(r.port) && r.port.includes(51820) && r.port.includes(3478) && r.port.includes(7844) && r.outbound === 'DIRECT'));
  assert.ok(routeRules.some((r) => Array.isArray(r.domain_suffix) && r.domain_suffix.includes('137872.xyz') && r.outbound === 'DIRECT'));
  assert.ok(routeRules.some((r) => Array.isArray(r.domain_suffix) && r.domain_suffix.includes('globalprotect.com') && r.outbound === 'DIRECT'));
  assert.equal(cfg.dns.strategy, undefined, 'global ipv4_only must NOT be set so IPv6 Cloudflare Tunnel AAAA works');
  const dnsRules = cfg.dns.rules as Array<Record<string, unknown>>;
  assert.ok(dnsRules.some((r) => Array.isArray(r.domain_suffix) && r.domain_suffix.includes('argotunnel.com') && r.server === 'dns_proxy'));
  assert.ok(dnsRules.some((r) => Array.isArray(r.query_type) && r.query_type.includes('AAAA') && r.action === 'predefined' && r.rcode === 'NOERROR'));

  const hostBin = path.resolve(import.meta.dirname, '../../core/dist/sing-box-linux-amd64');
  if (fs.existsSync(hostBin)) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mi-sb-test-'));
    const cfgPath = path.join(tmpDir, 'config.json');
    fs.writeFileSync(cfgPath, jsonStr);
    try {
      execFileSync(hostBin, ['check', '-D', tmpDir, '-c', cfgPath], { stdio: 'pipe' });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});
