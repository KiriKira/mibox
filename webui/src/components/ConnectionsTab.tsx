import { useEffect, useState } from 'preact/hooks';
import { apiFetch, AuthError, ConnectionItem, ConnectionsSnapshot, formatBytes, wsUrl } from '../api';

interface Props {
  onAuthError: () => void;
  onQuickAddRule?: (host: string, outbound: string) => void;
}

function isDomainHost(raw?: string): boolean {
  const h = (raw || '').trim();
  if (!h) return false;
  if (h.includes(':')) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) return false;
  return true;
}

function pickTargetOutbound(chains: string[]): string {
  for (let i = chains.length - 1; i >= 0; i--) {
    const name = (chains[i] || '').trim();
    if (name && name !== 'GLOBAL' && name !== 'DIRECT') {
      return name;
    }
  }
  return '🚀 节点选择';
}

export function ConnectionsTab({ onAuthError, onQuickAddRule }: Props) {
  const [snap, setSnap] = useState<ConnectionsSnapshot | null>(null);
  const [paused, setPaused] = useState(false);
  const [query, setQuery] = useState('');
  const [sortBy, setSortBy] = useState<'time' | 'download' | 'upload'>('time');

  useEffect(() => {
    if (paused) return;
    let closed = false;
    let ws: WebSocket | null = null;
    const connect = () => {
      if (closed) return;
      ws = new WebSocket(wsUrl('/connections', { interval: '1000' }));
      ws.onmessage = (ev) => {
        try {
          setSnap(JSON.parse(ev.data) as ConnectionsSnapshot);
        } catch {
          // ignore
        }
      };
      ws.onclose = () => {
        if (!closed) setTimeout(connect, 2500);
      };
    };
    connect();
    return () => {
      closed = true;
      ws?.close();
    };
  }, [paused]);

  const closeOne = async (id: string) => {
    try {
      await apiFetch(`/connections/${encodeURIComponent(id)}`, { method: 'DELETE' });
    } catch (e) {
      if (e instanceof AuthError) onAuthError();
    }
  };

  const closeAll = async () => {
    if (!confirm('确认断开所有活跃连接？')) return;
    try {
      await apiFetch('/connections', { method: 'DELETE' });
    } catch (e) {
      if (e instanceof AuthError) onAuthError();
    }
  };

  const q = query.trim().toLowerCase();
  const list: ConnectionItem[] = (snap?.connections || [])
    .filter((c) => {
      if (!q) return true;
      const target = (c.metadata.host || c.metadata.destinationIP || '').toLowerCase();
      const src = (c.metadata.sourceIP || '').toLowerCase();
      const chains = (c.chains || []).join(' ').toLowerCase();
      const rule = (c.rule || '').toLowerCase();
      return target.includes(q) || src.includes(q) || chains.includes(q) || rule.includes(q);
    })
    .sort((a, b) => {
      if (sortBy === 'download') return b.download - a.download;
      if (sortBy === 'upload') return b.upload - a.upload;
      return new Date(b.start).getTime() - new Date(a.start).getTime();
    });

  return (
    <div>
      <div class="toolbar">
        <div class="toolbar-group">
          <input
            class="input"
            placeholder="搜索域名 / IP / 节点 / 规则..."
            value={query}
            onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
            style={{ minWidth: 220 }}
          />
          <select class="select" value={sortBy} onChange={(e) => setSortBy((e.target as HTMLSelectElement).value as any)}>
            <option value="time">按最新连接</option>
            <option value="download">按下行流量</option>
            <option value="upload">按上行流量</option>
          </select>
          <span class="badge mono">活跃 {list.length}</span>
          {snap && (
            <span class="muted mono" style={{ fontSize: 12 }}>
              本次运行 ↑{formatBytes(snap.uploadTotal)} ↓{formatBytes(snap.downloadTotal)}
            </span>
          )}
        </div>
        <div class="toolbar-group">
          <button class="btn sm" onClick={() => setPaused(!paused)}>
            {paused ? '恢复刷新' : '暂停刷新'}
          </button>
          <button class="btn sm danger" onClick={closeAll}>断开全部</button>
        </div>
      </div>

      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>目标域名 / IP</th>
              <th>来源设备</th>
              <th>类型</th>
              <th>节点链</th>
              <th class="num">上行</th>
              <th class="num">下行</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {list.length === 0 ? (
              <tr><td colSpan={7} class="muted" style={{ textAlign: 'center', padding: 24 }}>暂无匹配连接</td></tr>
            ) : (
              list.slice(0, 200).map((c) => {
                const host = c.metadata.host || c.metadata.destinationIP;
                const chains = c.chains || [];
                const leaf = chains[0] || '-';
                const isProxied = chains.length > 0 && !chains.includes('DIRECT');
                const canAddRule = Boolean(onQuickAddRule && isProxied && isDomainHost(c.metadata.host));
                return (
                  <tr key={c.id}>
                    <td class="trunc" title={`${host}:${c.metadata.destinationPort}\n规则: ${c.rule}`}>
                      <div class="mono" style={{ fontSize: 12.5 }}>{host}:{c.metadata.destinationPort}</div>
                      <div class="muted" style={{ fontSize: 11 }}>{c.rule}</div>
                    </td>
                    <td class="mono" style={{ fontSize: 12 }}>{c.metadata.sourceIP}</td>
                    <td><span class="badge mono">{c.metadata.network.toUpperCase()}</span></td>
                    <td class="trunc" title={chains.join(' <- ')}>
                      <span class={`badge ${leaf === 'DIRECT' ? 'green' : 'accent'}`}>{leaf}</span>
                    </td>
                    <td class="num">{formatBytes(c.upload)}</td>
                    <td class="num">{formatBytes(c.download)}</td>
                    <td class="num">
                      <div style={{ display: 'inline-flex', gap: 6, justifyContent: 'flex-end' }}>
                        {canAddRule && (
                          <button
                            class="btn sm"
                            onClick={() => onQuickAddRule!(c.metadata.host.trim(), pickTargetOutbound(chains))}
                            title={`为 ${c.metadata.host.trim()} 预填 DOMAIN-SUFFIX 规则`}
                          >
                            + 规则
                          </button>
                        )}
                        <button class="btn sm danger" onClick={() => closeOne(c.id)}>断开</button>
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
