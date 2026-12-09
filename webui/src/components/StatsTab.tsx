import { useEffect, useState, useCallback } from 'preact/hooks';
import {
  apiFetch,
  AuthError,
  ClientRecord,
  formatBytes,
  formatRelativeTime,
  NodeRecord,
  StatsSummary,
  TargetRecord,
} from '../api';

interface Props {
  onRefreshStatus: () => void;
  onAuthError: () => void;
}

type RangeKey = 'today' | '7d' | '30d' | 'all';
type SubTab = 'nodes' | 'targets' | 'clients';
type TargetScope = 'proxied' | 'direct' | 'all';

export function StatsTab({ onRefreshStatus, onAuthError }: Props) {
  const [range, setRange] = useState<RangeKey>('today');
  const [subTab, setSubTab] = useState<SubTab>('nodes');
  const [targetScope, setTargetScope] = useState<TargetScope>('proxied');
  const [targetQuery, setTargetQuery] = useState('');
  const [targetSort, setTargetSort] = useState<'total' | 'down' | 'up' | 'conns' | 'last_seen'>('total');

  const [summary, setSummary] = useState<StatsSummary | null>(null);
  const [nodes, setNodes] = useState<NodeRecord[]>([]);
  const [targets, setTargets] = useState<TargetRecord[]>([]);
  const [targetsTotal, setTargetsTotal] = useState(0);
  const [clients, setClients] = useState<ClientRecord[]>([]);
  const [busy, setBusy] = useState(false);

  const loadAll = useCallback(async () => {
    try {
      const [sumRes, nodesRes, targetsRes, clientsRes] = await Promise.all([
        apiFetch<StatsSummary>(`/api/stats/summary?range=${range}`),
        apiFetch<{ nodes: NodeRecord[] }>(`/api/stats/nodes?range=${range}`),
        apiFetch<{ total: number; targets: TargetRecord[] }>(
          `/api/stats/targets?range=${range}&scope=${targetScope}&sort=${targetSort}&limit=300&q=${encodeURIComponent(targetQuery)}`
        ),
        apiFetch<{ clients: ClientRecord[] }>(`/api/stats/clients?range=${range}`),
      ]);
      setSummary(sumRes);
      setNodes(nodesRes.nodes || []);
      setTargets(targetsRes.targets || []);
      setTargetsTotal(targetsRes.total || 0);
      setClients(clientsRes.clients || []);
    } catch (e) {
      if (e instanceof AuthError) onAuthError();
    }
  }, [range, targetScope, targetSort, targetQuery, onAuthError]);

  useEffect(() => {
    loadAll();
    const t = setInterval(loadAll, 6000);
    return () => clearInterval(t);
  }, [loadAll]);

  const toggleEnabled = async () => {
    if (!summary) return;
    setBusy(true);
    try {
      await apiFetch('/api/stats/config', {
        method: 'PUT',
        body: JSON.stringify({ enabled: !summary.enabled }),
      });
      await loadAll();
      onRefreshStatus();
    } finally {
      setBusy(false);
    }
  };

  const handleFlush = async () => {
    setBusy(true);
    try {
      await apiFetch('/api/stats/flush', { method: 'POST' });
      onRefreshStatus();
    } finally {
      setBusy(false);
    }
  };

  const handleReset = async () => {
    if (!confirm('确认清空全部历史流量统计数据？此操作不可撤销。')) return;
    setBusy(true);
    try {
      await apiFetch('/api/stats/reset', { method: 'POST', body: JSON.stringify({ date: 'all' }) });
      await loadAll();
    } finally {
      setBusy(false);
    }
  };

  const proxiedTotal = (summary?.proxied_upload || 0) + (summary?.proxied_download || 0);
  const directTotal = (summary?.direct_upload || 0) + (summary?.direct_download || 0);
  const maxNodeTotal = Math.max(1, ...nodes.map((n) => n.upload + n.download));

  return (
    <div>
      <div class="card" style={{ marginBottom: 14 }}>
        <div class="toolbar" style={{ marginBottom: 0 }}>
          <div class="toolbar-group">
            <label class="switch" onClick={toggleEnabled}>
              <span class={`switch-track ${summary?.enabled ? 'on' : ''}`}>
                <span class="switch-thumb" />
              </span>
              <span>{summary?.enabled ? '流量统计：已开启' : '流量统计：已关闭'}</span>
            </label>
            <div class="segmented">
              {([
                ['today', '今日'],
                ['7d', '近 7 天'],
                ['30d', '近 30 天'],
                ['all', '全部'],
              ] as Array<[RangeKey, string]>).map(([k, label]) => (
                <button key={k} class={range === k ? 'active' : ''} onClick={() => setRange(k)}>
                  {label}
                </button>
              ))}
            </div>
          </div>
          <div class="toolbar-group">
            <button class="btn sm" disabled={busy} onClick={loadAll}>刷新</button>
            <button class="btn sm" disabled={busy} onClick={handleFlush} title="立即写入闪存">立即落盘</button>
            <button class="btn sm danger" disabled={busy} onClick={handleReset}>清空统计</button>
          </div>
        </div>
      </div>

      <div class="grid-4">
        <div class="card">
          <div class="card-title"><span>代理总流量</span><span class="badge accent">PROXY</span></div>
          <div class="kpi-value text-accent">{formatBytes(proxiedTotal)}</div>
          <div class="kpi-sub mono">↑{formatBytes(summary?.proxied_upload || 0)} ↓{formatBytes(summary?.proxied_download || 0)}</div>
        </div>
        <div class="card">
          <div class="card-title"><span>直连总流量</span><span class="badge green">DIRECT</span></div>
          <div class="kpi-value">{formatBytes(directTotal)}</div>
          <div class="kpi-sub mono">↑{formatBytes(summary?.direct_upload || 0)} ↓{formatBytes(summary?.direct_download || 0)}</div>
        </div>
        <div class="card">
          <div class="card-title"><span>被代理目标数</span></div>
          <div class="kpi-value">{summary?.proxied_targets ?? 0}</div>
          <div class="kpi-sub">全部记录目标：{summary?.target_count ?? 0}</div>
        </div>
        <div class="card">
          <div class="card-title"><span>使用节点 / 设备</span></div>
          <div class="kpi-value">{summary?.node_count ?? 0} / {summary?.client_count ?? 0}</div>
          <div class="kpi-sub">累计连接：{summary?.connections ?? 0}</div>
        </div>
      </div>

      <div class="toolbar">
        <div class="segmented">
          <button class={subTab === 'nodes' ? 'active' : ''} onClick={() => setSubTab('nodes')}>
            按节点 ({nodes.length})
          </button>
          <button class={subTab === 'targets' ? 'active' : ''} onClick={() => setSubTab('targets')}>
            被代理域名 / IP ({targetsTotal})
          </button>
          <button class={subTab === 'clients' ? 'active' : ''} onClick={() => setSubTab('clients')}>
            局域网设备 ({clients.length})
          </button>
        </div>

        {subTab === 'targets' && (
          <div class="toolbar-group">
            <div class="segmented">
              <button class={targetScope === 'proxied' ? 'active' : ''} onClick={() => setTargetScope('proxied')}>仅代理</button>
              <button class={targetScope === 'direct' ? 'active' : ''} onClick={() => setTargetScope('direct')}>仅直连</button>
              <button class={targetScope === 'all' ? 'active' : ''} onClick={() => setTargetScope('all')}>全部</button>
            </div>
            <input
              class="input"
              placeholder="过滤域名 / IP / 节点..."
              value={targetQuery}
              onInput={(e) => setTargetQuery((e.target as HTMLInputElement).value)}
              style={{ minWidth: 190 }}
            />
            <select
              class="select"
              value={targetSort}
              onChange={(e) => setTargetSort((e.target as HTMLSelectElement).value as any)}
            >
              <option value="total">按总流量</option>
              <option value="down">按下行流量</option>
              <option value="up">按上行流量</option>
              <option value="conns">按连接数</option>
              <option value="last_seen">按最近访问</option>
            </select>
          </div>
        )}
      </div>

      {subTab === 'nodes' && (
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>节点名称</th>
                <th>协议</th>
                <th style={{ width: '24%' }}>占比</th>
                <th class="num">上行</th>
                <th class="num">下行</th>
                <th class="num">总计</th>
                <th class="num">连接数</th>
                <th class="num">最近活跃</th>
              </tr>
            </thead>
            <tbody>
              {nodes.length === 0 ? (
                <tr><td colSpan={8} class="muted" style={{ textAlign: 'center', padding: 24 }}>暂无节点流量记录</td></tr>
              ) : (
                nodes.map((n) => {
                  const total = n.upload + n.download;
                  const pct = Math.max(1, (total / maxNodeTotal) * 100);
                  return (
                    <tr key={n.tag}>
                      <td style={{ fontWeight: 600 }}>{n.tag}</td>
                      <td>
                        <span class={`badge ${n.proxied ? 'accent' : 'green'}`}>{n.type || 'unknown'}</span>
                      </td>
                      <td>
                        <div class="bar-track">
                          <div class={`bar-fill ${n.proxied ? '' : 'direct'}`} style={{ width: `${pct}%` }} />
                        </div>
                      </td>
                      <td class="num">{formatBytes(n.upload)}</td>
                      <td class="num">{formatBytes(n.download)}</td>
                      <td class="num" style={{ fontWeight: 700 }}>{formatBytes(total)}</td>
                      <td class="num">{n.connections}</td>
                      <td class="num muted">{formatRelativeTime(n.last_seen)}</td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      )}

      {subTab === 'targets' && (
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>域名 / IP</th>
                <th>类型</th>
                <th>最近使用节点</th>
                <th class="num">上行</th>
                <th class="num">下行</th>
                <th class="num">总计</th>
                <th class="num">连接数</th>
                <th class="num">最近访问</th>
              </tr>
            </thead>
            <tbody>
              {targets.length === 0 ? (
                <tr><td colSpan={8} class="muted" style={{ textAlign: 'center', padding: 24 }}>暂无目标流量记录</td></tr>
              ) : (
                targets.map((t) => (
                  <tr key={`${t.proxied ? 'P' : 'D'}:${t.target}`}>
                    <td class="mono trunc" title={t.target}>{t.target}</td>
                    <td>
                      <span class={`badge ${t.is_domain ? '' : 'amber'}`}>{t.is_domain ? '域名' : 'IP'}</span>
                    </td>
                    <td class="trunc" title={t.last_node}>
                      <span class={`badge ${t.proxied ? 'accent' : 'green'}`}>{t.last_node || '-'}</span>
                    </td>
                    <td class="num">{formatBytes(t.upload)}</td>
                    <td class="num">{formatBytes(t.download)}</td>
                    <td class="num" style={{ fontWeight: 700 }}>{formatBytes(t.upload + t.download)}</td>
                    <td class="num">{t.connections}</td>
                    <td class="num muted">{formatRelativeTime(t.last_seen)}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      )}

      {subTab === 'clients' && (
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>局域网 IP</th>
                <th class="num">代理上行</th>
                <th class="num">代理下行</th>
                <th class="num">代理总计</th>
                <th class="num">总流量（含直连）</th>
                <th class="num">连接数</th>
                <th class="num">最近活跃</th>
              </tr>
            </thead>
            <tbody>
              {clients.length === 0 ? (
                <tr><td colSpan={7} class="muted" style={{ textAlign: 'center', padding: 24 }}>暂无设备流量记录</td></tr>
              ) : (
                clients.map((c) => (
                  <tr key={c.ip}>
                    <td class="mono" style={{ fontWeight: 600 }}>{c.ip}</td>
                    <td class="num">{formatBytes(c.proxied_upload)}</td>
                    <td class="num">{formatBytes(c.proxied_download)}</td>
                    <td class="num text-accent" style={{ fontWeight: 700 }}>{formatBytes(c.proxied_upload + c.proxied_download)}</td>
                    <td class="num">{formatBytes(c.upload + c.download)}</td>
                    <td class="num">{c.connections}</td>
                    <td class="num muted">{formatRelativeTime(c.last_seen)}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
