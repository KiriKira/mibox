import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatAge, formatBytes, formatDuration, splitBytes } from '../src/lib/format.ts';
import { compareAddress, FlowTracker, layoutFlows, OTHER, Roster, type FlowRate, type FlowRow } from '../src/lib/flow.ts';
import { deviceQuery, indexDevices } from '../src/lib/devices.ts';
import { ConnTable, holdOrder, selectRows } from '../src/lib/connections.ts';
import { composeRule, FALLBACK_RULESETS, isDomainHost, parseRuleLine, pickTargetOutbound, searchRulesets, toggleRule } from '../src/lib/rules.ts';

const row = (over: Partial<FlowRow> = {}): FlowRow => ({ client: 'a', node: 'n', proxied: true, upload: 0, download: 0, connections: 1, ...over });
const snap = (time_ms: number, flows: FlowRow[], epoch = 1) => ({ epoch, time_ms, active_connections: flows.length, flows });

test('formatting', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(-5), '0 B');
  assert.equal(formatBytes(1023), '1.00 KB');
  assert.equal(formatBytes(20.4 * 1024 ** 2), '20.4 MB');
  assert.deepEqual(splitBytes(999), ['999', 'B']);
  assert.equal(formatAge(3753), '1:02:33');
  assert.equal(formatAge(-1), '0:00');
  assert.equal(formatDuration(90061), '1 天 1 小时');
});

test('flow rates come from the difference and the real time between polls', () => {
  const t = new FlowTracker();
  assert.equal(t.push(snap(1000, [row({ download: 5000 })]))[0].down, 0, 'the first poll has nothing to compare with');
  const [r] = t.push(snap(3000, [row({ download: 9000, upload: 200 })]));
  assert.equal(r.down, 2000);
  assert.equal(r.up, 100);
});

test('a pair that appears later counts from zero', () => {
  const t = new FlowTracker();
  t.push(snap(0, []));
  assert.equal(t.push(snap(1000, [row({ download: 700 })]))[0].down, 700);
});

test('a dip while a connection closes does not come back as a burst', () => {
  const t = new FlowTracker();
  t.push(snap(0, [row({ download: 100_000 })]));
  assert.equal(t.push(snap(1000, [row({ download: 40_000 })]))[0].down, 0);
  assert.equal(t.push(snap(2000, [row({ download: 101_000 })]))[0].down, 1000);
});

test('a core restart resets the baseline', () => {
  const t = new FlowTracker();
  t.push(snap(0, [row({ download: 100_000 })]));
  assert.equal(t.push(snap(1000, [row({ download: 50 })], 2))[0].down, 0);
  assert.equal(t.push(snap(2000, [row({ download: 90 })], 2))[0].down, 40);
});

const rate = (client: string, node: string, down: number, connections = 1): FlowRate => ({ client, node, proxied: node !== 'DIRECT', up: 0, down, connections });
const opts = { height: 400, label: 25, gap: 30 };

test('layout conserves flow, keeps slots apart and inside the map', () => {
  for (const scale of [0, 1e3, 1e6, 1e8, 1e10]) {
    const rates = ['a', 'b', 'c', 'd', 'e'].flatMap((c, i) => ['n1', 'n2', 'DIRECT'].map((n, j) => rate(c, n, scale * (i + j))));
    const l = layoutFlows(rates, ['n1', 'n2', 'DIRECT'], ['a', 'b', 'c', 'd', 'e'], opts);
    assert.equal(l.ribbons.length, 15);
    for (const slots of [l.nodes, l.clients]) {
      slots.forEach((s, i) => {
        assert.ok(s.y >= -0.01 && s.y + s.h <= opts.height + 1, `slot inside at ${scale}: ${s.y}+${s.h}`);
        if (i) assert.ok(s.y >= slots[i - 1].y + slots[i - 1].h - 0.01, 'no overlap');
      });
    }
    const total = (list: Array<{ down: number }>) => list.reduce((n, s) => n + s.down, 0);
    assert.ok(Math.abs(total(l.nodes) - total(l.clients)) <= 1e-6 * (total(l.nodes) + 1));
    for (const r of l.ribbons) {
      const node = l.nodes.find((s) => s.id === r.node)!;
      assert.ok(r.y0 - r.w / 2 >= node.y + opts.label - 0.01 && r.y0 + r.w / 2 <= node.y + node.h + 0.01, 'stream stays in its slot');
    }
  }
});

test('entries without a slot fold into one, placed last', () => {
  const l = layoutFlows([rate('a', 'n1', 10), rate('b', 'n1', 20), rate('c', 'n2', 30)], ['n1'], ['a'], opts);
  assert.equal(l.clients.at(-1)!.id, OTHER);
  assert.equal(l.clients.at(-1)!.members, 2);
  assert.equal(l.clients.at(-1)!.down, 50);
  assert.equal(l.nodes.at(-1)!.members, 1);
});

test('roster keeps a quiet device for a while and never reorders', () => {
  const r = new Roster(compareAddress);
  const live = (o: Record<string, number>) => new Map(Object.entries(o).map(([k, v]) => [k, { rate: v, connections: 0 }]));
  const step = (o: Record<string, number>, seconds = 1) => (r.update(live(o), seconds), r.pick(2));
  assert.deepEqual(step({ '10.0.0.10': 5000, '10.0.0.9': 100 }), ['10.0.0.9', '10.0.0.10']);
  assert.deepEqual(step({ '10.0.0.9': 9000 }), ['10.0.0.9', '10.0.0.10']);
  for (let i = 0; i < 1000; i++) r.pick(2);
  assert.deepEqual(r.pick(2), ['10.0.0.9', '10.0.0.10'], 'resizing the window ages nobody');
  assert.deepEqual(step({ '10.0.0.9': 9000 }, 400), ['10.0.0.9'], 'time does');
});

test('a device keeps one slot whatever address it uses', () => {
  const names = indexDevices([
    { ip: '10.0.0.2', mac: 'aa:01', name: 'iPhone' }, { ip: '10.0.0.3', mac: 'aa:02', name: '' },
    { ip: 'fd00::2', mac: 'aa:01', name: 'iPhone' }, { ip: 'fd00::9', mac: '', name: 'PS5' },
  ]);
  assert.deepEqual([...names.values()].map((d) => d.primary), ['10.0.0.2', '10.0.0.3', '10.0.0.2', 'fd00::9']);
  assert.equal(deviceQuery(names, '10.0.0.2'), 'aa:01');
  assert.equal(deviceQuery(names, '10.0.0.3'), '10.0.0.3');
  assert.equal(deviceQuery(names, 'fd00::9'), 'fd00::9');
  const r = new Roster(compareAddress);
  r.update(new Map([['fd00::2', { rate: 900, connections: 1 }], ['10.0.0.3', { rate: 10, connections: 1 }]]), 1);
  r.pick(5);
  r.rename((ip) => names.get(ip)?.primary ?? ip);
  assert.deepEqual(r.pick(5), ['10.0.0.2', '10.0.0.3'], 'no idle ghost of the old address');
});

test('connections: a device is found by MAC, under all its addresses', () => {
  const t = new ConnTable();
  const six = conn('b');
  six.metadata = { ...six.metadata, sourceIP: 'fd00::2' };
  const known = indexDevices([{ ip: '10.0.0.2', mac: 'aa:01', name: 'iPhone' }, { ip: 'fd00::2', mac: 'aa:01', name: 'iPhone' }]);
  const push = (map: typeof known, now: number) => t.push({ connections: [conn('a'), six] } as never, map, now);
  assert.equal(selectRows(push(new Map(), 1), 'aa:01', 'all', 'time').length, 0);
  for (const now of [2, 3]) assert.equal(selectRows(push(known, now), 'aa:01', 'all', 'time').length, 2);
});

const conn = (id: string, over: Record<string, unknown> = {}) => ({
  id, upload: 0, download: 0, start: '2026-01-01T00:00:00Z', chains: ['香港 01', '🚀 节点选择'], rule: 'r',
  metadata: { network: 'tcp', type: 'x', sourceIP: '10.0.0.2', sourcePort: '1', destinationIP: '1.1.1.1', destinationPort: '443', host: `${id}.com` }, ...over,
});
const names = indexDevices([{ ip: '10.0.0.2', mac: 'm', name: 'iPhone' }]);

test('connections: speed, search by device name, scope and sorting', () => {
  const t = new ConnTable();
  const push = (list: unknown[], now: number) => t.push({ connections: list, uploadTotal: 0, downloadTotal: 0, memory: 0 } as never, names, now);
  push([conn('a', { download: 1000 }), conn('b')], 1000);
  const rows = push([conn('a', { download: 5000 }), conn('b', { chains: ['DIRECT'], download: 10 }), conn('c', { download: 99 })], 3000);
  const a = rows.find((r) => r.id === 'a')!;
  assert.equal(a.downRate, 2000);
  assert.equal(rows.find((r) => r.id === 'c')!.downRate, 0, 'a new row has no speed yet');
  assert.equal(selectRows(rows, 'iphone', 'all', 'time').length, 3);
  assert.deepEqual(selectRows(rows, '', 'all', 'speed')[0].id, 'a');
  assert.deepEqual(selectRows(rows, 'a.com 香港', 'proxied', 'time').map((r) => r.id), ['a']);
});

test('connections: held rows never move, closed ones stay marked', () => {
  const t = new ConnTable();
  const push = (ids: string[], now: number) => t.push({ connections: ids.map((i) => conn(i)) } as never, names, now);
  const shown = push(['a', 'b', 'c'], 1);
  const held = holdOrder(shown, push(['c', 'd', 'a'], 2));
  assert.deepEqual(held.map((r) => [r.id, r.closed]), [['a', false], ['b', true], ['c', false]]);
});

test('rules: composing normalises and validates', () => {
  const make = (type: string, value: string) => {
    const r = composeRule(type as never, value, 'DIRECT', FALLBACK_RULESETS);
    return 'line' in r ? r.line : null;
  };
  assert.equal(make('DOMAIN-SUFFIX', '*.CMBChina.com.'), 'DOMAIN-SUFFIX,cmbchina.com,DIRECT');
  assert.equal(make('DOMAIN', 'A.b.'), 'DOMAIN,a.b,DIRECT');
  assert.equal(make('WILDCARD', '.plex.tv'), 'WILDCARD,*.plex.tv,DIRECT');
  assert.equal(make('WILDCARD', 'vpn-*.corp.com'), 'WILDCARD,vpn-*.corp.com,DIRECT');
  assert.equal(make('DOMAIN-KEYWORD', 'gov.hk'), 'DOMAIN-KEYWORD,gov.hk,DIRECT');
  assert.equal(make('IP-CIDR', '1.2.3.4'), 'IP-CIDR,1.2.3.4/32,DIRECT');
  assert.equal(make('IP-CIDR', '240e::1'), 'IP-CIDR6,240e::1/128,DIRECT');
  assert.equal(make('IP-CIDR', '240e::/32'), 'IP-CIDR6,240e::/32,DIRECT');
  assert.equal(make('RULE-SET', 'OpenAI'), 'RULE-SET,ai,DIRECT');
  assert.equal(make('RULE-SET', 'youtube.srs'), 'RULE-SET,youtube,DIRECT');
  for (const [type, bad] of [['IP-CIDR', 'abc'], ['RULE-SET', 'nope'], ['DOMAIN', 'a,b'], ['DOMAIN', ' '], ['DOMAIN-SUFFIX', '*.']]) assert.equal(make(type, bad), null, bad);
});

test('rules: toggling twice gives the line back, comments are left alone', () => {
  for (const line of ['DOMAIN,a.com,DIRECT', 'RULE-SET,ai,🤖 AI 平台', '- DOMAIN,a.com,DIRECT']) {
    const off = toggleRule(line);
    assert.equal(parseRuleLine(1, off).enabled, false);
    assert.equal(parseRuleLine(1, off).type, parseRuleLine(1, line).type);
    assert.equal(toggleRule(off), line);
  }
  assert.equal(parseRuleLine(1, '# hello, world, again').type, '');
  assert.equal(parseRuleLine(1, 'DOMAIN,a.com,DIRECT # note').outbound, 'DIRECT');
});

test('rules: search finds tags, aliases and Chinese labels', () => {
  const first = (q: string) => searchRulesets(FALLBACK_RULESETS, q)[0]?.tag;
  assert.equal(first('ai'), 'ai');
  assert.equal(first('hbo'), 'max');
  assert.equal(first('广告'), 'ads');
  assert.equal(first('zzzz'), undefined);
  assert.equal(searchRulesets(FALLBACK_RULESETS, '').length, FALLBACK_RULESETS.length);
});

test('rules: what a connection offers as a rule', () => {
  assert.equal(isDomainHost('a.com'), true);
  for (const h of ['', '1.2.3.4', '240e::1', undefined]) assert.equal(isDomainHost(h), false);
  assert.equal(pickTargetOutbound(['香港 01', '🇭🇰 香港节点', '📹 油管视频']), '📹 油管视频');
  assert.equal(pickTargetOutbound(['DIRECT', 'GLOBAL']), '🚀 节点选择');
});
