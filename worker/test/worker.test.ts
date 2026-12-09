import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { buildSingboxConfig } from '../src/builder.ts';
import { applyMultiplex, parseSubscription } from '../src/parser.ts';

test('parseSubscription parses Clash YAML (flow + block) and filters unsupported types', () => {
  const clashYaml = `
port: 7890
proxies:
  - { name: "🇭🇰 HK-Trojan-1", type: trojan, server: hk1.example.com, port: 443, password: "pw1", sni: hk1.example.com, skip-cert-verify: false }
  - name: "🇯🇵 JP-VLESS-WS"
    type: vless
    server: jp1.example.com
    port: 443
    uuid: 11111111-1111-1111-1111-111111111111
    tls: true
    servername: jp1.example.com
    network: ws
    ws-opts:
      path: /ws
      headers:
        Host: jp1.example.com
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
  assert.equal(nodes[0].tag, '🇭🇰 HK-Trojan-1');
  assert.equal(nodes[1].type, 'vless');
  assert.deepEqual(nodes[1].transport, { type: 'ws', path: '/ws', headers: { Host: 'jp1.example.com' } });
  assert.equal(nodes[2].type, 'hysteria2');
  assert.deepEqual(nodes[2].obfs, { type: 'salamander', password: 'obfspw' });
  assert.equal(nodes[2].up_mbps, 30);
  assert.equal(nodes[2].down_mbps, 100);
});

test('parseSubscription parses Base64 URI list (trojan + vless reality + hy2)', () => {
  const uris = [
    'trojan://pw1@sg.example.com:443?sni=sg.example.com&fp=chrome#🇸🇬%20SG-1',
    'vless://22222222-2222-2222-2222-222222222222@us.example.com:2083?security=reality&flow=xtls-rprx-vision&sni=www.microsoft.com&fp=chrome&pbk=PUBKEY123&sid=abcd#🇺🇸%20US-Reality',
    'hy2://pw2@jp.example.com:20000?sni=jp.example.com&obfs=salamander&obfs-password=salpw#🇯🇵%20JP-HY2',
  ].join('\n');
  const b64 = Buffer.from(uris, 'utf-8').toString('base64');
  const nodes = parseSubscription(b64);
  assert.equal(nodes.length, 3);
  assert.equal(nodes[0].tag, '🇸🇬 SG-1');
  assert.equal(nodes[1].flow, 'xtls-rprx-vision');
  assert.equal((nodes[1].tls as any).reality.public_key, 'PUBKEY123');
  assert.equal(nodes[2].type, 'hysteria2');
});

test('applyMultiplex enables mux on trojan & plain vless, skips hy2 and vless vision', () => {
  const nodes = parseSubscription([
    'trojan://pw@a.com:443#T1',
    'vless://11111111-1111-1111-1111-111111111111@b.com:443?security=tls&type=ws&path=/v#V-WS',
    'vless://11111111-1111-1111-1111-111111111111@c.com:443?security=reality&flow=xtls-rprx-vision&pbk=abc#V-Vision',
    'hy2://pw@d.com:443#H1',
  ].join('\n'));
  const res = applyMultiplex(nodes, { enabled: true, protocol: 'h2mux', max_connections: 4, padding: true });
  assert.ok(res[0].multiplex, 'trojan should have multiplex');
  assert.ok(res[1].multiplex, 'plain vless should have multiplex');
  assert.equal(res[2].multiplex, undefined, 'vless xtls-rprx-vision must NOT have multiplex');
  assert.equal(res[3].multiplex, undefined, 'hysteria2 must NOT have multiplex');
});

test('buildSingboxConfig generates valid config accepted by custom sing-box check', () => {
  const airportNodes = parseSubscription([
    'trojan://pw@hk.example.com:443?sni=hk.example.com#🇭🇰%20HK-01',
    'trojan://pw@sg.example.com:443?sni=sg.example.com#🇸🇬%20SG-01',
    'vless://11111111-1111-1111-1111-111111111111@jp.example.com:443?security=tls&type=grpc&serviceName=grpc#🇯🇵%20JP-01',
  ].join('\n'));

  const cfg = buildSingboxConfig({
    airportNodes,
    customNodes: [
      {
        type: 'vless',
        tag: '[4]US🇺🇸Kiri-Lite-Reality',
        server: '103.136.187.119',
        server_port: 2083,
        uuid: '33333333-3333-3333-3333-333333333333',
        flow: 'xtls-rprx-vision',
        tls: {
          enabled: true,
          server_name: 'www.microsoft.com',
          utls: { enabled: true, fingerprint: 'chrome' },
          reality: { enabled: true, public_key: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', short_id: 'abcd' },
        },
        groups: ['👉 手动选择', '🤖 AI 平台'],
      },
      {
        type: 'hysteria2',
        tag: '[4]US🇺🇸Kiri-Lite-HY2',
        server: '103.136.187.119',
        server_port: 20000,
        up_mbps: 30,
        down_mbps: 100,
        password: 'pw',
        obfs: { type: 'salamander', password: 'obfs' },
        tls: { enabled: true, server_name: 'example.com', alpn: ['h3'] },
        groups: ['👉 手动选择'],
      },
    ],
    clashSecret: 'test-secret',
    rulesetMode: 'remote',
    muxPolicy: { enabled: true, protocol: 'h2mux', max_connections: 4, padding: true },
  });

  const jsonStr = JSON.stringify(cfg, null, 2);
  assert.ok(jsonStr.length < 30000, `expected compact config <30KB, got ${jsonStr.length}`);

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
