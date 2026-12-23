import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';

import {
  ANTHROPIC_CIDRS,
  ANTHROPIC_KEYWORDS,
  ANTHROPIC_SUFFIXES,
  buildSingboxConfig,
  buildSingboxConfigWithMeta,
  DEFAULT_COMMON_PORTS,
} from '../src/builder.ts';
import worker from '../src/index.ts';
import { applyMultiplex, parseNodeUriEntry, parseSubscription } from '../src/parser.ts';
import { compileRuleLines, extractProxyNodeBypasses } from '../src/rules.ts';
import { BUILTIN_RULESETS, RULESET_CATALOG } from '../src/rulesets.ts';

function makeMinimalSrs(): Buffer {
  // Magic "SRS" + version 1 + zlib(uvarint 0 rules)
  return Buffer.concat([Buffer.from([0x53, 0x52, 0x53, 0x01]), zlib.deflateSync(Buffer.from([0x00]))]);
}

function runSingboxCheckWithLocalSrs(cfg: Record<string, unknown>, requireEbpf = false): void {
  const hostBin = path.resolve(import.meta.dirname, '../../core/dist/sing-box-linux-amd64');
  if (!fs.existsSync(hostBin)) return;
  if (requireEbpf) {
    const verOut = execFileSync(hostBin, ['version'], { encoding: 'utf8', stdio: 'pipe' });
    if (!verOut.includes('with_ebpf')) {
      if (process.env.REQUIRE_EBPF_BINARY === '1') {
        throw new Error(`Expected host sing-box binary built with with_ebpf, got:\n${verOut}`);
      }
      return;
    }
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mi-sb-test-'));
  const rsDir = path.join(tmpDir, 'ruleset');
  fs.mkdirSync(rsDir, { recursive: true });
  const srsBytes = makeMinimalSrs();
  const routeObj = cfg.route as { rule_set?: Array<{ path?: string }> };
  for (const rs of routeObj.rule_set || []) {
    if (rs.path) {
      const target = path.resolve(tmpDir, rs.path);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, srsBytes);
    }
  }
  const cfgPath = path.join(tmpDir, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
  try {
    execFileSync(hostBin, ['check', '-D', tmpDir, '-c', cfgPath], { stdio: 'pipe' });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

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

test('compileRuleLines handles wildcards, ShellCrash aliases, IP-CIDR, and DIRECT/proxy DNS extraction with priority', () => {
  const compiled = compileRuleLines([
    '- DOMAIN,assets.plex.tv,🚀 节点选择',
    '- DOMAIN,*.plex.tv,DIRECT',
    'WILDCARD,vpn-*.corp.example.com,DIRECT',
    'WILDCARD,api-*.proxy.example.com,🚀 节点选择',
    'DOMAIN-SUFFIX,openrouter.ai,🤖 人工智能',
    'DOMAIN-SUFFIX,openrouter.ai,DIRECT',
    'DOMAIN-SUFFIX,override-direct.example.com,DIRECT',
    'DOMAIN-SUFFIX,override-direct.example.com,🚀 节点选择',
    'DOMAIN,sub.override-direct.example.com,🚀 节点选择',
    'IP-CIDR,103.136.187.119,DIRECT,no-resolve',
  ]);
  assert.deepEqual(compiled.routeRules[0], { domain: ['assets.plex.tv'], outbound: '🚀 节点选择' });
  assert.deepEqual(compiled.routeRules[1], { domain_suffix: ['plex.tv'], outbound: 'DIRECT' });
  assert.deepEqual(compiled.routeRules[2], { domain_regex: ['^vpn-.*\\.corp\\.example\\.com$'], outbound: 'DIRECT' });
  assert.deepEqual(compiled.routeRules[3], { domain_regex: ['^api-.*\\.proxy\\.example\\.com$'], outbound: '🚀 节点选择' });
  assert.deepEqual(compiled.routeRules[4], { domain_suffix: ['openrouter.ai'], outbound: '🤖 AI 平台' });
  assert.deepEqual(compiled.routeRules[9], { ip_cidr: ['103.136.187.119/32'], outbound: 'DIRECT' });
  assert.ok(compiled.directDnsSuffixes.includes('plex.tv'));
  assert.ok(compiled.directDnsRegexes.includes('^vpn-.*\\.corp\\.example\\.com$'));
  assert.ok(!compiled.directDnsDomains.includes('assets.plex.tv'));

  // Proxy DNS matchers
  assert.ok(compiled.proxyDnsDomains.includes('assets.plex.tv'));
  assert.ok(compiled.proxyDnsSuffixes.includes('openrouter.ai'));
  assert.ok(compiled.proxyDnsRegexes.includes('^api-.*\\.proxy\\.example\\.com$'));

  // First-match-wins deduplication between proxyDns* and directDns*
  assert.ok(!compiled.directDnsSuffixes.includes('openrouter.ai'), 'earlier proxy rule must not be duplicated into directDnsSuffixes');
  assert.ok(compiled.directDnsSuffixes.includes('override-direct.example.com'));
  assert.ok(!compiled.proxyDnsSuffixes.includes('override-direct.example.com'), 'earlier DIRECT rule must not be overridden by later proxy rule');
  assert.ok(!compiled.proxyDnsDomains.includes('sub.override-direct.example.com'), 'later proxy domain covered by earlier DIRECT suffix must be skipped');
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
  assert.ok(!routeRules.some((r) => r.action === 'resolve'), 'route.rules must NOT contain action=resolve');

  // Verify fixed sniff rule (no 198.18.0.0/15, restricts to real-IP connections on common web/QUIC ports, 150ms timeout)
  const sniffRule = routeRules.find((r) => r.action === 'sniff');
  assert.ok(sniffRule, 'sniff rule must exist');
  if (!sniffRule) throw new Error('sniff rule missing');
  assert.equal(sniffRule.type, 'logical');
  assert.equal(sniffRule.mode, 'and');
  assert.equal(sniffRule.timeout, '150ms');
  assert.equal(sniffRule.ip_cidr, undefined);
  assert.ok(!JSON.stringify(sniffRule).includes('198.18.0.0/15'));
  const sniffSubRules = sniffRule.rules as Array<Record<string, unknown>>;
  assert.ok(sniffSubRules.some((r) => Array.isArray(r.port) && [80, 443, 8080, 8443].every((p) => (r.port as number[]).includes(p))));
  assert.ok(sniffSubRules.some((r) => r.invert === true && Array.isArray(r.domain_suffix) && r.domain_suffix.includes('push.apple.com')));

  // Verify Telegram domain suffixes routed to Telegram group
  assert.ok(
    routeRules.some(
      (r) =>
        Array.isArray(r.domain_suffix) &&
        ['telegram.org', 't.me', 'telegra.ph', 'tdesktop.com'].every((d) => (r.domain_suffix as string[]).includes(d)) &&
        r.outbound === '📲 电报消息'
    )
  );

  assert.equal(cfg.dns.strategy, undefined, 'global ipv4_only must NOT be set so IPv6 Cloudflare Tunnel AAAA works');
  const dnsRules = cfg.dns.rules as Array<Record<string, unknown>>;
  assert.ok(dnsRules.some((r) => Array.isArray(r.domain_suffix) && r.domain_suffix.includes('argotunnel.com') && r.server === 'dns_proxy'));
  assert.ok(dnsRules.some((r) => Array.isArray(r.query_type) && r.query_type.includes('AAAA') && r.action === 'predefined' && r.rcode === 'NOERROR'));

  // Verify C1 DNS decision chain ordering
  const customProxyFakeipIdx = dnsRules.findIndex(
    (r) =>
      Array.isArray(r.domain) &&
      r.domain.includes('assets.plex.tv') &&
      Array.isArray(r.domain_suffix) &&
      r.domain_suffix.includes('claude.ai') &&
      r.server === 'dns_fakeip'
  );
  const argotunnelIdx = dnsRules.findIndex(
    (r) => Array.isArray(r.domain_suffix) && r.domain_suffix.includes('argotunnel.com') && r.server === 'dns_proxy'
  );
  const directSuffixIdx = dnsRules.findIndex(
    (r) => Array.isArray(r.domain_suffix) && r.domain_suffix.includes('plex.tv') && r.server === 'dns_direct'
  );
  const homelabDirectIdx = dnsRules.findIndex(
    (r) =>
      Array.isArray(r.domain_suffix) &&
      r.domain_suffix.includes('kiri.homes') &&
      r.domain_suffix.includes('openkiri.zip') &&
      r.server === 'dns_direct'
  );
  const privateIdx = dnsRules.findIndex(
    (r) =>
      Array.isArray(r.rule_set) &&
      r.rule_set.includes('private') &&
      !r.rule_set.includes('cn') &&
      r.server === 'dns_direct' &&
      !r.query_type
  );
  const cnAaaaBlockIdx = dnsRules.findIndex(
    (r) =>
      Array.isArray(r.rule_set) &&
      r.rule_set.includes('cn') &&
      !r.rule_set.includes('private') &&
      Array.isArray(r.query_type) &&
      r.query_type.includes('AAAA') &&
      r.action === 'predefined' &&
      r.rcode === 'NOERROR'
  );
  const cnDirectIdx = dnsRules.findIndex(
    (r) =>
      Array.isArray(r.rule_set) &&
      r.rule_set.includes('cn') &&
      !r.rule_set.includes('private') &&
      r.server === 'dns_direct' &&
      !r.query_type
  );
  const knownProxyRulesetIdx = dnsRules.findIndex(
    (r) =>
      Array.isArray(r.rule_set) &&
      ['ai', 'youtube', 'netflix', 'media', 'games', 'proxy'].every((t) => (r.rule_set as string[]).includes(t)) &&
      Array.isArray(r.query_type) &&
      r.query_type.includes('A') &&
      r.server === 'dns_fakeip'
  );
  const evaluateIdx = dnsRules.findIndex(
    (r) =>
      r.action === 'evaluate' &&
      r.server === 'dns_direct' &&
      r.timeout === '1500ms' &&
      Array.isArray(r.query_type) &&
      r.query_type.includes('A')
  );
  const respondCnipIdx = dnsRules.findIndex(
    (r) =>
      r.action === 'respond' &&
      r.match_response === true &&
      Array.isArray(r.rule_set) &&
      r.rule_set.includes('cnip') &&
      Array.isArray(r.query_type) &&
      r.query_type.includes('A')
  );
  const fallbackFakeipIdx = dnsRules.findIndex(
    (r, idx) =>
      idx > respondCnipIdx &&
      r.action === 'route' &&
      r.server === 'dns_fakeip' &&
      r.rewrite_ttl === 1 &&
      Array.isArray(r.query_type) &&
      r.query_type.includes('A') &&
      !r.rule_set &&
      !r.clash_mode &&
      !r.domain &&
      !r.domain_suffix
  );
  const fallbackAaaaIdx = dnsRules.findIndex(
    (r, idx) =>
      idx > fallbackFakeipIdx &&
      r.action === 'predefined' &&
      r.rcode === 'NOERROR' &&
      Array.isArray(r.query_type) &&
      r.query_type.includes('AAAA') &&
      !r.clash_mode
  );

  assert.ok(customProxyFakeipIdx >= 0, 'custom proxy DNS rule (assets.plex.tv / claude.ai -> dns_fakeip) must exist');
  assert.ok(directSuffixIdx > customProxyFakeipIdx, 'custom proxy DNS rule must precede broad direct suffixes (*.plex.tv)');
  assert.ok(argotunnelIdx >= 0 && argotunnelIdx < cnAaaaBlockIdx, 'argotunnel.com must precede cn AAAA block');
  assert.ok(homelabDirectIdx >= 0 && homelabDirectIdx < cnAaaaBlockIdx, 'homelab direct domains must precede cn AAAA block');
  assert.ok(privateIdx > directSuffixIdx, 'private rule_set must follow direct allowlist');
  assert.ok(cnAaaaBlockIdx === privateIdx + 1, 'cn AAAA NOERROR block must immediately follow private rule_set');
  assert.ok(cnDirectIdx === cnAaaaBlockIdx + 1, 'cn dns_direct rule must immediately follow cn AAAA NOERROR block');
  assert.ok(knownProxyRulesetIdx > cnDirectIdx, 'known proxy rule_sets must follow cn dns_direct');
  assert.ok(evaluateIdx === knownProxyRulesetIdx + 1, 'evaluate dns_direct must follow known proxy rule_sets');
  assert.ok(respondCnipIdx === evaluateIdx + 1, 'match_response cnip respond must immediately follow evaluate');
  assert.ok(fallbackFakeipIdx === respondCnipIdx + 1, 'fallback FakeIP A rule must immediately follow cnip respond');
  assert.ok(fallbackAaaaIdx === fallbackFakeipIdx + 1, 'fallback AAAA NOERROR must follow fallback FakeIP A rule');

  // All rule_set entries must be local binary (never type: "remote")
  const ruleSets = cfg.route.rule_set as Array<Record<string, unknown>>;
  assert.equal(ruleSets.length, BUILTIN_RULESETS.length);
  assert.ok(ruleSets.every((rs) => rs.type === 'local' && rs.format === 'binary'));

  runSingboxCheckWithLocalSrs(cfg);
});

test('compileRuleLines supports RULE-SET / GEOSITE / GEOIP with whitelist, dedupe, order, and DNS sync rules', () => {
  const compiled = compileRuleLines([
    'DOMAIN,*.plex.tv,DIRECT',
    'RULE-SET,bilibili,DIRECT,no-resolve',
    'GEOSITE,bili,DIRECT', // alias dedupe with bilibili+DIRECT
    'GEOSITE,category-ads-all,REJECT',
    'GEOIP,private,DIRECT,no-resolve', // IP-kind: MUST NOT enter dns.rules
    'RULE-SET,privateip,DIRECT', // dedupe with GEOIP,private,DIRECT
    'RULE-SET,tiktok,🚀 节点选择', // non-DIRECT domain set: must not enter directDnsRuleSets
    'RULE-SET,tiktok,DIRECT', // later DIRECT after earlier proxy: first-match-wins keeps out of directDnsRuleSets
    'RULE-SET,microsoft,🪟 微软服务', // unknown tag -> skipped + warning
    'GEOSITE,cnip,DIRECT', // IP set used with GEOSITE -> kind mismatch -> skipped + warning
    'GEOIP,bilibili,DIRECT', // domain set used with GEOIP -> kind mismatch -> skipped + warning
    'RULE-SET,未知集,DIRECT', // unicode unknown tag -> warning
    'DOMAIN-SUFFIX,windows.com,🪟 微软服务',
  ]);

  // Preserve exact declaration order across wildcard, RULE-SET, and DOMAIN-SUFFIX
  assert.deepEqual(compiled.routeRules, [
    { domain_suffix: ['plex.tv'], outbound: 'DIRECT' },
    { rule_set: ['bilibili'], outbound: 'DIRECT' },
    { rule_set: ['ads'], outbound: 'REJECT' },
    { rule_set: ['privateip'], outbound: 'DIRECT' },
    { rule_set: ['tiktok'], outbound: '🚀 节点选择' },
    { rule_set: ['tiktok'], outbound: 'DIRECT' },
    { domain_suffix: ['windows.com'], outbound: '🪟 微软服务' },
  ]);

  assert.deepEqual(compiled.referencedRuleSets, ['bilibili', 'ads', 'privateip', 'tiktok']);
  assert.deepEqual(compiled.directDnsRuleSets, ['bilibili'], 'only domain+DIRECT first-match sets enter DNS direct');
  assert.ok(!compiled.directDnsRuleSets.includes('privateip'), 'IP rule-set must never enter DNS');
  assert.equal(compiled.warnings.length, 4);
  assert.ok(compiled.warnings.some((w) => w.includes('microsoft')));
  assert.ok(compiled.warnings.some((w) => w.includes('cnip')));
  assert.ok(compiled.warnings.some((w) => w.includes('bilibili')));
});

test('POST /convert injects custom RULE-SETs into local rule_set + DNS (domain+DIRECT only), emits warnings header, and passes sing-box check', async () => {
  const req = new Request('https://sub.example.workers.dev/convert?token=secret123', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      nodes: ['trojan://pw@hk1.example.com:443?sni=hk1.example.com#HK-1'],
      custom_rules: [
        'RULE-SET,bilibili,DIRECT',
        'RULE-SET,ads,REJECT',
        'GEOIP,private,DIRECT,no-resolve',
        'RULE-SET,nonexistent-set,DIRECT',
        'RULE-SET,微软全集,🪟 微软服务',
      ],
      include_default_rules: false,
    }),
  });

  const res = await worker.fetch(req, { ACCESS_TOKEN: 'secret123' });
  assert.equal(res.status, 200);

  const warningsHeader = res.headers.get('X-Rule-Warnings');
  assert.ok(warningsHeader, 'X-Rule-Warnings header must be set for unknown rule-set tags');
  const parsedWarnings = JSON.parse(warningsHeader!) as string[];
  assert.equal(parsedWarnings.length, 2);

  const reqSetsHeader = res.headers.get('X-Required-Rulesets') || '';
  const reqTags = reqSetsHeader.split(',');
  assert.ok(reqTags.includes('bilibili'));
  assert.ok(reqTags.includes('ads'));
  assert.ok(reqTags.includes('privateip'));
  assert.ok(!reqTags.includes('nonexistent-set'));

  const cfg = JSON.parse(await res.text());
  const ruleSets = cfg.route.rule_set as Array<{ tag: string; type: string; path: string }>;
  assert.ok(ruleSets.every((rs) => rs.type === 'local'));
  assert.ok(ruleSets.some((rs) => rs.tag === 'bilibili' && rs.path === './ruleset/bilibili.srs'));
  assert.ok(ruleSets.some((rs) => rs.tag === 'ads' && rs.path === './ruleset/ads.srs'));
  assert.ok(ruleSets.some((rs) => rs.tag === 'privateip' && rs.path === './ruleset/privateip.srs'));
  assert.ok(!ruleSets.some((rs) => rs.tag === 'nonexistent-set'));

  const dnsRules = cfg.dns.rules as Array<Record<string, unknown>>;
  assert.ok(
    dnsRules.some((r) => Array.isArray(r.rule_set) && r.rule_set.includes('bilibili') && r.server === 'dns_direct'),
    'domain+DIRECT custom rule-set must be synced to dns.rules'
  );
  assert.ok(
    !dnsRules.some((r) => Array.isArray(r.rule_set) && r.rule_set.includes('privateip')),
    'IP-kind rule-set must never be injected into dns.rules'
  );
  assert.ok(
    !dnsRules.some((r) => Array.isArray(r.rule_set) && r.rule_set.includes('ads')),
    'non-DIRECT rule-set must not be injected into dns_direct'
  );

  // Verify real sing-box check passes with local binary .srs files
  runSingboxCheckWithLocalSrs(cfg);
});

test('GET /sets and GET /ruleset/:tag.srs return catalog and proxy binary SRS with fallback', async () => {
  // 1. /sets catalog
  const setsRes = await worker.fetch(new Request('https://sub.example.workers.dev/sets?token=secret123'), {
    ACCESS_TOKEN: 'secret123',
  });
  assert.equal(setsRes.status, 200);
  const setsBody = (await setsRes.json()) as {
    sources: Record<string, unknown>;
    sets: Array<{ tag: string; kind: string; label: string }>;
    downloads: Array<{ tag: string; localFile: string; proxyPath: string }>;
  };
  assert.ok(setsBody.sources.dustinwin);
  assert.equal(setsBody.sets.length, RULESET_CATALOG.length);
  assert.equal(setsBody.downloads.length, BUILTIN_RULESETS.length);
  assert.ok(setsBody.sets.some((s) => s.tag === 'bilibili' && s.kind === 'domain'));
  assert.ok(setsBody.sets.some((s) => s.tag === 'privateip' && s.kind === 'ip'));

  // 2. /sets?tags=bilibili,privateip
  const filteredRes = await worker.fetch(
    new Request('https://sub.example.workers.dev/sets?token=secret123&tags=bilibili,privateip,unknown'),
    { ACCESS_TOKEN: 'secret123' }
  );
  const filteredBody = (await filteredRes.json()) as { downloads: Array<{ tag: string }> };
  assert.deepEqual(
    filteredBody.downloads.map((d) => d.tag),
    ['bilibili', 'privateip']
  );

  // 3. /ruleset/:tag.srs unknown -> 404
  const notFoundRes = await worker.fetch(
    new Request('https://sub.example.workers.dev/ruleset/does-not-exist.srs?token=secret123'),
    { ACCESS_TOKEN: 'secret123' }
  );
  assert.equal(notFoundRes.status, 404);

  // 4. /ruleset/bilibili.srs primary fails -> falls back to raw.githubusercontent.com
  const origFetch = globalThis.fetch;
  const seenUrls: string[] = [];
  const validSrs = makeMinimalSrs();
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    seenUrls.push(u);
    if (u.includes('jsdelivr')) {
      return new Response('upstream error', { status: 503 });
    }
    return new Response(new Uint8Array(validSrs), { status: 200 });
  }) as typeof fetch;

  try {
    const srsRes = await worker.fetch(
      new Request('https://sub.example.workers.dev/ruleset/bilibili.srs?token=secret123'),
      { ACCESS_TOKEN: 'secret123' }
    );
    assert.equal(srsRes.status, 200);
    assert.equal(srsRes.headers.get('Content-Type'), 'application/octet-stream');
    assert.equal(srsRes.headers.get('X-Ruleset-Source'), 'fallback');
    assert.equal(seenUrls.length, 2);
    assert.ok(seenUrls[1].includes('raw.githubusercontent.com'));
    const bytes = new Uint8Array(await srsRes.arrayBuffer());
    assert.equal(bytes[0], 0x53);
    assert.equal(bytes[1], 0x52);
    assert.equal(bytes[2], 0x53);
  } finally {
    globalThis.fetch = origFetch;
  }

  // Ensure buildSingboxConfigWithMeta stays aligned with buildSingboxConfig
  const meta = buildSingboxConfigWithMeta({
    airportNodes: [{ type: 'trojan', tag: 'T1', server: 't.example.com', server_port: 443, password: 'x' }],
    customRuleLines: ['RULE-SET,ads,REJECT'],
    includeDefaultRules: false,
  });
  assert.equal(meta.warnings.length, 0);
  assert.ok(meta.requiredRulesets.some((r) => r.tag === 'ads'));
  assert.deepEqual(
    meta.config,
    buildSingboxConfig({
      airportNodes: [{ type: 'trojan', tag: 'T1', server: 't.example.com', server_port: 443, password: 'x' }],
      customRuleLines: ['RULE-SET,ads,REJECT'],
      includeDefaultRules: false,
    })
  );
});

test('proxy_mode=ebpf generates clean eBPF shared inbound, pre-sniff DNS hijack, and parameterized 6.18 paths', async () => {
  const req = new Request('https://sub.example.workers.dev/convert?token=secret123', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      nodes: ['trojan://pw@hk1.example.com:443?sni=hk1.example.com#HK-1'],
      include_default_rules: false,
      proxy_mode: 'ebpf',
      ebpf_data_plane: 'packet_rewrite',
      lan_interface: 'br-lan',
      bypass_macs: ['AA:BB:CC:DD:EE:FF'],
      bypass_ips: ['192.168.31.217', '192.168.31.128/30'],
      base_dir: '/mnt/other_vol/openwrt/mi-singbox',
      ipv6_proxy: false,
    }),
  });

  const res = await worker.fetch(req, { ACCESS_TOKEN: 'secret123' });
  assert.equal(res.status, 200);
  const cfg = JSON.parse(await res.text());

  // 1. Inbounds must be mixed-in + ebpf-in only (no redirect-in / tproxy-in / dns-in)
  assert.equal(cfg.inbounds.length, 2);
  assert.equal(cfg.inbounds[0].type, 'mixed');
  const ebpfIn = cfg.inbounds[1];
  assert.equal(ebpfIn.type, 'ebpf');
  assert.equal(ebpfIn.tag, 'ebpf-in');
  assert.deepEqual(ebpfIn.local, { enabled: false });
  assert.equal(ebpfIn.shared.enabled, true);
  assert.equal(ebpfIn.shared.data_plane, 'packet_rewrite');
  assert.deepEqual(ebpfIn.shared.interface, ['br-lan']);
  assert.equal(ebpfIn.shared.ipv6, false);
  assert.deepEqual(ebpfIn.shared.bypass_rule_set, ['cnip']);
  assert.deepEqual(ebpfIn.shared.exclude_mac_address, ['aa:bb:cc:dd:ee:ff']);
  assert.deepEqual(ebpfIn.shared.exclude_source_cidr, ['192.168.31.217/32', '192.168.31.128/30']);
  assert.equal(ebpfIn.fakeip_icmp, 'reply');

  // 2. First route rule must be ebpf-in port 53 hijack-dns ahead of sniff
  assert.deepEqual(cfg.route.rules[0], { inbound: ['ebpf-in'], port: 53, action: 'hijack-dns' });
  assert.equal(cfg.route.rules[1].action, 'sniff');

  // 3. OpenWrt 6.18 isolated base_dir paths
  assert.equal(cfg.experimental.traffic_stats.update_script, '/mnt/other_vol/openwrt/mi-singbox/scripts/update.sh');
  assert.equal(cfg.experimental.traffic_stats.bypass_dir, '/mnt/other_vol/openwrt/mi-singbox/etc');
  assert.equal(cfg.experimental.traffic_stats.config_path, '/mnt/other_vol/openwrt/mi-singbox/etc/config.json');
  assert.deepEqual(cfg.dns.servers[0].path, ['/etc/hosts']);

  // Also test socket_assign variant & sing-box check (when host binary with_ebpf is available)
  const saCfg = buildSingboxConfig({
    airportNodes: [{ type: 'trojan', tag: 'T1', server: 't.example.com', server_port: 443, password: 'x' }],
    proxyMode: 'ebpf',
    ebpfDataPlane: 'socket_assign',
    includeDefaultRules: false,
  });
  assert.equal((saCfg.inbounds as Array<{ shared: { data_plane: string } }>)[1].shared.data_plane, 'socket_assign');

  runSingboxCheckWithLocalSrs(cfg, true);
  runSingboxCheckWithLocalSrs(saCfg, true);

  // Also test eBPF dual-stack (ipv6_proxy=true): ZeroTier/Tailscale bypass + raw overseas IPv6 to the IPv6 group
  const v6Cfg = buildSingboxConfig({
    airportNodes: [{ type: 'trojan', tag: 'T1', server: 't.example.com', server_port: 443, password: 'x' }],
    proxyMode: 'ebpf',
    ipv6Proxy: true,
    includeDefaultRules: false,
  });
  const v6Ebpf = (v6Cfg.inbounds as Array<{ shared: { ipv6: boolean; bypass_port: number[] } }>)[1];
  assert.equal(v6Ebpf.shared.ipv6, true);
  assert.ok(v6Ebpf.shared.bypass_port.includes(9993));
  const v6Rules = (v6Cfg.route as { rules: Array<Record<string, unknown>> }).rules;
  assert.ok(v6Rules.some((r) => Array.isArray(r.source_port) && r.source_port.includes(41641) && r.outbound === 'DIRECT'));
  assert.ok(!v6Rules.some((r) => r.action === 'reject'));
  assert.ok(v6Rules.some((r) => Array.isArray(r.inbound) && r.inbound.includes('ebpf-in') && r.ip_version === 6 && r.outbound === '🌐 IPv6 节点'));
  runSingboxCheckWithLocalSrs(v6Cfg, true);
});

type AnyConfig = {
  inbounds: Array<Record<string, any>>;
  outbounds: Array<Record<string, any>>;
  route: { rules: Array<Record<string, any>> };
};

async function convert(body: Record<string, unknown>): Promise<AnyConfig> {
  const res = await worker.fetch(
    new Request('https://sub.example.workers.dev/convert', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        nodes: ['trojan://pw@hk1.example.com:443?sni=hk1.example.com#HK-1'],
        include_default_rules: false,
        proxy_mode: 'ebpf',
        ipv6_proxy: true,
        ...body,
      }),
    }),
    {}
  );
  assert.equal(res.status, 200);
  return (await res.json()) as AnyConfig;
}

const isPortRule = (r: Record<string, any>) => r.type === 'logical' && r.rules.some((s: any) => s.port && s.invert);
const portRuleOf = (cfg: AnyConfig) => cfg.route.rules.find(isPortRule);

test('common_ports limits real addresses in the kernel and in route.rules, never FakeIP', async () => {
  const rule = (ports: number[]) => ({
    type: 'logical',
    mode: 'and',
    rules: [
      { inbound: ['ebpf-in'] },
      // A FakeIP connection has a domain as its destination by now and matches neither version
      { type: 'logical', mode: 'or', rules: [{ ip_version: 4 }, { ip_version: 6 }] },
      { port: ports, invert: true },
    ],
    outbound: 'DIRECT',
  });

  const custom = await convert({ common_ports: [443, 80, 443, 0, 70000, 1.5] });
  assert.deepEqual(custom.inbounds[1].shared.proxy_port, [443, 80]);
  assert.deepEqual(portRuleOf(custom), rule([443, 80]));
  runSingboxCheckWithLocalSrs(custom, true);

  // After private, ahead of the IPv6 rules and every rule-set that proxies
  const rules = custom.route.rules;
  const at = rules.findIndex(isPortRule);
  assert.deepEqual(rules[at - 1], { rule_set: ['private'], outbound: 'DIRECT' });
  assert.deepEqual(rules[at + 1], { rule_set: ['cn', 'cnip'], ip_version: 6, outbound: '🎯 全球直连' });
  assert.deepEqual(rules[at + 2], { inbound: ['ebpf-in'], ip_version: 6, outbound: '🌐 IPv6 节点' });
  assert.deepEqual(rules[at + 3], { rule_set: ['ai'], outbound: '🤖 AI 平台' });

  // Empty: every port
  const all = await convert({ common_ports: [] });
  assert.equal('proxy_port' in all.inbounds[1].shared, false);
  assert.equal(portRuleOf(all), undefined);
  runSingboxCheckWithLocalSrs(all, true);

  // Omitted by an older update.sh: the default list, without the inbound option its core may not know
  const old = await convert({});
  assert.equal('proxy_port' in old.inbounds[1].shared, false);
  assert.deepEqual(portRuleOf(old), rule(DEFAULT_COMMON_PORTS));
  runSingboxCheckWithLocalSrs(old, true);

  // socket_assign has no port list in the kernel
  const socketAssign = await convert({ common_ports: [443], ebpf_data_plane: 'socket_assign' });
  assert.equal('proxy_port' in socketAssign.inbounds[1].shared, false);
  assert.deepEqual(portRuleOf(socketAssign), rule([443]));
  runSingboxCheckWithLocalSrs(socketAssign, true);

  // The other modes filter in fw.sh
  assert.equal(portRuleOf(await convert({ common_ports: [443], proxy_mode: 'nft' })), undefined);
});

test('Anthropic matchers from the Junction config run ahead of ai.srs and resolve through FakeIP', async () => {
  const cfg = await convert({});
  const rules = cfg.route.rules;

  const anthropicAt = rules.findIndex(
    (r) => Array.isArray(r.domain) && r.domain.includes('anthropic.auth0.com') && r.outbound === '🧠 Anthropic'
  );
  assert.ok(anthropicAt >= 0, 'anthropic domain rule must exist');
  assert.deepEqual(rules[anthropicAt].domain_suffix, ANTHROPIC_SUFFIXES);
  assert.deepEqual(rules[anthropicAt].domain_keyword, ANTHROPIC_KEYWORDS);
  assert.deepEqual(rules[anthropicAt + 1], { ip_cidr: ANTHROPIC_CIDRS, outbound: '🧠 Anthropic' });

  const aiAt = rules.findIndex(
    (r) => Array.isArray(r.rule_set) && r.rule_set.length === 1 && r.rule_set[0] === 'ai'
  );
  assert.ok(aiAt > anthropicAt + 1, 'anthropic rules must come before the ai rule-set');

  // Nothing of the user's own can shadow it: an explicit custom rule for the same domain comes later
  const withCustom = await convert({ custom_rules: ['DOMAIN-SUFFIX,claude.ai,🤖 AI 平台'] });
  const customRules = withCustom.route.rules;
  const customAt = customRules.findIndex(
    (r) => Array.isArray(r.domain_suffix) && r.domain_suffix.length === 1 && r.domain_suffix[0] === 'claude.ai'
  );
  const anthropicWithCustom = customRules.findIndex((r) => Array.isArray(r.domain) && r.domain.includes('anthropic.auth0.com'));
  assert.ok(customAt > anthropicWithCustom, 'anthropic rules must precede user custom rules');
  assert.equal(customRules[anthropicWithCustom].outbound, '🧠 Anthropic');

  const dnsRules = (cfg as unknown as { dns: { rules: Array<Record<string, any>> } }).dns.rules;
  const dnsAt = dnsRules.findIndex((r) => Array.isArray(r.domain) && r.domain.includes('anthropic.auth0.com'));
  assert.ok(dnsAt >= 0, 'anthropic dns rule must exist');
  assert.equal(dnsRules[dnsAt].server, 'dns_fakeip');
  assert.deepEqual(dnsRules[dnsAt].query_type, ['A']);
  const knownProxyAt = dnsRules.findIndex((r) => Array.isArray(r.rule_set) && r.rule_set.includes('ai'));
  assert.ok(knownProxyAt > dnsAt, 'anthropic FakeIP rule must precede the rule-set FakeIP batch');

  runSingboxCheckWithLocalSrs(cfg, true);
});

test('🧠 Anthropic is its own selector: every self-built node plus the usual service-group defaults', () => {
  const node = (tag: string) => ({ type: 'trojan' as const, tag, server: `${tag.toLowerCase()}.example.com`, server_port: 443, password: 'x' });
  const cfg = buildSingboxConfig({
    airportNodes: [node('🇭🇰 HK-airport'), node('🇺🇸 US-airport')],
    customNodes: [
      { ...node('tencent-tokyo'), groups: [] },
      { ...node('litemoe-hy2'), groups: ['👉 手动选择'] },
    ],
    includeDefaultRules: false,
  }) as Record<string, any>;

  const group = (cfg.outbounds as Array<Record<string, any>>).find((o) => o.tag === '🧠 Anthropic');
  assert.ok(group, '🧠 Anthropic selector must exist');
  const members = group!.outbounds as string[];
  // self-built nodes first (so the first one is what Claude uses by default), then the defaults a normal
  // service group offers: active region groups, 🚀 节点选择 → 👉 手动选择 → DIRECT
  assert.deepEqual(members, [
    'tencent-tokyo',
    'litemoe-hy2',
    '🇭🇰 香港节点',
    '🇺🇸 美国节点',
    '🚀 节点选择',
    '👉 手动选择',
    'DIRECT',
  ]);
  assert.equal(group!.default, 'tencent-tokyo');
  assert.equal(group!.interrupt_exist_connections, true);
  assert.ok(!members.includes('🇯🇵 日本节点'), 'inactive region groups must not be referenced');

  // A node that declares the group in sources.conf is pulled to the head of the list
  const declared = buildSingboxConfig({
    airportNodes: [node('🇭🇰 HK-airport')],
    customNodes: [
      { ...node('some-other'), groups: [] },
      { ...node('anthropic-tokyo'), groups: ['🧠 Anthropic'] },
    ],
    includeDefaultRules: false,
  }) as Record<string, any>;
  const declaredGroup = (declared.outbounds as Array<Record<string, any>>).find((o) => o.tag === '🧠 Anthropic');
  assert.equal((declaredGroup!.outbounds as string[])[0], 'anthropic-tokyo');
  assert.equal(declaredGroup!.default, 'anthropic-tokyo');
});

test('the default COMMON_PORTS of the router scripts and the worker agree', () => {
  const common = fs.readFileSync(path.resolve(import.meta.dirname, '../../router/scripts/common.sh'), 'utf8');
  assert.equal(/COMMON_PORTS=([\d,]+)\}/.exec(common)?.[1], DEFAULT_COMMON_PORTS.join(','));
});

test('overseas raw IPv6 goes to the nodes with an IPv6 exit', () => {
  const node = (tag: string) => ({ type: 'trojan', tag, server: 't.example.com', server_port: 443, password: 'x' });
  const build = (airport: string[], custom: string[] = []) =>
    buildSingboxConfig({
      airportNodes: airport.map(node),
      customNodes: custom.map(node),
      proxyMode: 'ebpf',
      ipv6Proxy: true,
      includeDefaultRules: false,
    }) as unknown as AnyConfig;
  const groupOf = (cfg: AnyConfig) => cfg.outbounds.find((o) => o.tag === '🌐 IPv6 节点')!;

  const dual = build(
    ['[4][6]Hong Kong🇭🇰A🏠', '[4]Hong Kong🇭🇰B', '[6]Japan', 'US IPv6 01', 'SG-v6', 'HK 16', 'dev6x', 'IPv4 only'],
    ['自建 双栈']
  );
  assert.equal(groupOf(dual).type, 'urltest');
  assert.deepEqual(groupOf(dual).outbounds, ['[4][6]Hong Kong🇭🇰A🏠', '[6]Japan', 'US IPv6 01', 'SG-v6', '自建 双栈']);
  assert.ok(!dual.route.rules.some((r) => r.action === 'reject'));
  runSingboxCheckWithLocalSrs(dual as never, true);

  const none = build(['[4]Hong Kong']);
  assert.equal(groupOf(none).type, 'selector');
  assert.equal(groupOf(none).default, '🚀 节点选择');
  runSingboxCheckWithLocalSrs(none as never, true);
});

test('node_prefer_ipv6 changes how proxy servers with a domain are resolved, and nothing else', async () => {
  const nodes = [
    'trojan://pw@hk1.example.com:443?sni=hk1.example.com#Domain',
    'trojan://pw@192.0.2.1:443?sni=hk1.example.com#IPv4',
    'trojan://pw@[2001:db8::1]:443?sni=hk1.example.com#IPv6',
    'hysteria2://pw@hy.example.com:8443?sni=hy.example.com#Hy2',
    { type: 'trojan', tag: 'Own', server: 'own.example.com', server_port: 443, password: 'x', domain_resolver: 'dns_direct' },
  ];
  const on = await convert({ nodes, node_prefer_ipv6: true });
  const off = await convert({ nodes });
  const resolverOf = (cfg: AnyConfig, tag: string) => cfg.outbounds.find((o) => o.tag === tag)!.domain_resolver;
  const prefer = { server: 'dns_resolver', strategy: 'prefer_ipv6' };
  assert.deepEqual(resolverOf(on, 'Domain'), prefer);
  assert.deepEqual(resolverOf(on, 'Hy2'), prefer);
  assert.equal(resolverOf(on, 'IPv4'), undefined);
  assert.equal(resolverOf(on, 'IPv6'), undefined);
  assert.equal(resolverOf(on, 'Own'), 'dns_direct');
  assert.equal(resolverOf(on, 'DIRECT'), undefined);
  assert.equal(resolverOf(off, 'Domain'), undefined);
  for (const cfg of [on, off]) {
    assert.equal((cfg.route as Record<string, unknown>).default_domain_resolver, 'dns_resolver');
    runSingboxCheckWithLocalSrs(cfg as never, true);
  }
});
