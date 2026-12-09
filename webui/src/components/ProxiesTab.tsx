import { useEffect, useState, useCallback } from 'preact/hooks';
import { apiFetch, AuthError, ProxyInfo } from '../api';

interface Props {
  onAuthError: () => void;
}

const TEST_URL = 'https://www.gstatic.com/generate_204';
const GROUP_TYPES = new Set(['Selector', 'URLTest', 'Fallback', 'LoadBalance']);

function getDelay(p?: ProxyInfo): number | null {
  if (!p?.history || p.history.length === 0) return null;
  const last = p.history[p.history.length - 1];
  return last ? last.delay : null;
}

function delayClass(ms: number | null): string {
  if (ms === null) return 'muted';
  if (ms === 0) return 'text-red';
  if (ms < 180) return 'text-green';
  if (ms < 400) return 'text-amber';
  return 'text-red';
}

export function ProxiesTab({ onAuthError }: Props) {
  const [proxies, setProxies] = useState<Record<string, ProxyInfo>>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [testingGroup, setTestingGroup] = useState<Record<string, boolean>>({});
  const [testingNode, setTestingNode] = useState<Record<string, boolean>>({});
  const [filter, setFilter] = useState('');
  const [loading, setLoading] = useState(true);

  const loadProxies = useCallback(async () => {
    try {
      const res = await apiFetch<{ proxies: Record<string, ProxyInfo> }>('/proxies');
      const map = res.proxies || {};
      setProxies(map);
      setExpanded((prev) => {
        if (Object.keys(prev).length > 0) return prev;
        const init: Record<string, boolean> = {};
        let opened = 0;
        for (const [k, v] of Object.entries(map)) {
          if (k === 'GLOBAL') continue;
          if (GROUP_TYPES.has(v.type) && opened < 3) {
            init[k] = true;
            opened++;
          }
        }
        return init;
      });
    } catch (e) {
      if (e instanceof AuthError) onAuthError();
    } finally {
      setLoading(false);
    }
  }, [onAuthError]);

  useEffect(() => {
    loadProxies();
  }, [loadProxies]);

  const groups = Object.values(proxies).filter(
    (p) => p.name !== 'GLOBAL' && GROUP_TYPES.has(p.type) && Array.isArray(p.all) && p.all.length > 0
  );

  const selectNode = async (groupName: string, nodeName: string) => {
    try {
      await apiFetch(`/proxies/${encodeURIComponent(groupName)}`, {
        method: 'PUT',
        body: JSON.stringify({ name: nodeName }),
      });
      setProxies((prev) => ({
        ...prev,
        [groupName]: { ...prev[groupName], now: nodeName },
      }));
    } catch (e) {
      if (e instanceof AuthError) onAuthError();
    }
  };

  const testGroup = async (groupName: string, ev: Event) => {
    ev.stopPropagation();
    setTestingGroup((prev) => ({ ...prev, [groupName]: true }));
    try {
      await apiFetch(`/group/${encodeURIComponent(groupName)}/delay?url=${encodeURIComponent(TEST_URL)}&timeout=5000`);
      await loadProxies();
    } catch (e) {
      if (e instanceof AuthError) onAuthError();
    } finally {
      setTestingGroup((prev) => ({ ...prev, [groupName]: false }));
    }
  };

  const testNode = async (nodeName: string, ev: Event) => {
    ev.stopPropagation();
    setTestingNode((prev) => ({ ...prev, [nodeName]: true }));
    try {
      await apiFetch(`/proxies/${encodeURIComponent(nodeName)}/delay?url=${encodeURIComponent(TEST_URL)}&timeout=5000`);
      await loadProxies();
    } catch {
      await loadProxies();
    } finally {
      setTestingNode((prev) => ({ ...prev, [nodeName]: false }));
    }
  };

  const q = filter.trim().toLowerCase();

  return (
    <div>
      <div class="toolbar">
        <div class="toolbar-group">
          <input
            class="input"
            placeholder="搜索策略组或节点名..."
            value={filter}
            onInput={(e) => setFilter((e.target as HTMLInputElement).value)}
            style={{ minWidth: 220 }}
          />
          <button class="btn sm" onClick={loadProxies}>刷新</button>
        </div>
        <div class="toolbar-group">
          <button
            class="btn sm"
            onClick={() => {
              const allOpen = groups.every((g) => expanded[g.name]);
              const next: Record<string, boolean> = {};
              for (const g of groups) next[g.name] = !allOpen;
              setExpanded(next);
            }}
          >
            展开/折叠全部
          </button>
        </div>
      </div>

      {loading ? (
        <div class="card muted">加载策略组中...</div>
      ) : groups.length === 0 ? (
        <div class="card muted">未发现策略组</div>
      ) : (
        groups.map((g) => {
          const members = (g.all || []).filter((n) => !q || n.toLowerCase().includes(q) || g.name.toLowerCase().includes(q));
          if (q && members.length === 0) return null;
          const isOpen = q ? true : !!expanded[g.name];
          const canSelect = g.type === 'Selector';
          const currentProxy = g.now ? proxies[g.now] : undefined;
          const curDelay = getDelay(currentProxy);

          return (
            <div class="group-card" key={g.name}>
              <div
                class="group-header"
                onClick={() => setExpanded((prev) => ({ ...prev, [g.name]: !prev[g.name] }))}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                  <span style={{ fontWeight: 700 }}>{g.name}</span>
                  <span class="badge">{g.type}</span>
                  {g.now && <span class="badge accent">{g.now}</span>}
                  {curDelay !== null && (
                    <span class={`mono ${delayClass(curDelay)}`} style={{ fontSize: 12 }}>
                      {curDelay > 0 ? `${curDelay}ms` : '超时'}
                    </span>
                  )}
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span class="muted" style={{ fontSize: 12 }}>{members.length} 项</span>
                  <button
                    class="btn sm"
                    disabled={!!testingGroup[g.name]}
                    onClick={(ev) => testGroup(g.name, ev)}
                  >
                    {testingGroup[g.name] ? '测速中...' : '测速'}
                  </button>
                </div>
              </div>

              {isOpen && (
                <div class="node-grid">
                  {members.map((nodeName) => {
                    const info = proxies[nodeName];
                    const delay = getDelay(info);
                    const isSelected = g.now === nodeName;
                    return (
                      <div
                        key={nodeName}
                        class={`node-card ${isSelected ? 'selected' : ''}`}
                        onClick={() => canSelect && selectNode(g.name, nodeName)}
                        style={{ cursor: canSelect ? 'pointer' : 'default' }}
                        title={nodeName}
                      >
                        <div class="node-name">{nodeName}</div>
                        <div class="node-meta">
                          <span>
                            {info?.type || 'Proxy'}
                            {info?.udp ? ' · UDP' : ''}
                          </span>
                          <span
                            class={`mono ${delayClass(delay)}`}
                            style={{ cursor: 'pointer', padding: '0 2px' }}
                            onClick={(ev) => testNode(nodeName, ev)}
                            title="点击单独测速"
                          >
                            {testingNode[nodeName]
                              ? '...'
                              : delay === null
                              ? '-'
                              : delay > 0
                              ? `${delay}ms`
                              : '超时'}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })
      )}
    </div>
  );
}
