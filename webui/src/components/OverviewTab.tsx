import { useEffect, useState } from 'preact/hooks';
import {
  apiFetch,
  AuthError,
  formatBytes,
  formatSpeed,
  formatUptime,
  StatsSummary,
  SystemStatus,
  wsUrl,
} from '../api';

interface Props {
  status: SystemStatus | null;
  onRefreshStatus: () => void;
  onAuthError: () => void;
}

interface SpeedPoint {
  up: number;
  down: number;
}

const MAX_POINTS = 60;

export function OverviewTab({ status, onRefreshStatus, onAuthError }: Props) {
  const [points, setPoints] = useState<SpeedPoint[]>(() => Array.from({ length: MAX_POINTS }, () => ({ up: 0, down: 0 })));
  const [summary, setSummary] = useState<StatsSummary | null>(null);
  const [busyAction, setBusyAction] = useState<string>('');
  const [actionOutput, setActionOutput] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    let closed = false;
    let ws: WebSocket | null = null;
    const connect = () => {
      if (closed) return;
      ws = new WebSocket(wsUrl('/traffic'));
      ws.onmessage = (ev) => {
        try {
          const d = JSON.parse(ev.data);
          setPoints((prev) => [...prev.slice(1), { up: d.up || 0, down: d.down || 0 }]);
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
  }, []);

  const loadSummary = async () => {
    try {
      const s = await apiFetch<StatsSummary>('/api/stats/summary?range=7d');
      setSummary(s);
    } catch (e) {
      if (e instanceof AuthError) onAuthError();
    }
  };

  useEffect(() => {
    loadSummary();
    const t = setInterval(loadSummary, 5000);
    return () => clearInterval(t);
  }, []);

  const latest = points[points.length - 1] || { up: 0, down: 0 };
  const maxVal = Math.max(1024, ...points.map((p) => Math.max(p.up, p.down)));

  const buildPath = (key: 'up' | 'down') =>
    points
      .map((p, i) => {
        const x = (i / (MAX_POINTS - 1)) * 560;
        const y = 110 - (p[key] / maxVal) * 96;
        return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(' ');

  const toggleStats = async () => {
    if (!status) return;
    setBusyAction('stats');
    try {
      await apiFetch('/api/stats/config', {
        method: 'PUT',
        body: JSON.stringify({ enabled: !status.stats_enabled }),
      });
      onRefreshStatus();
      loadSummary();
    } catch (e) {
      setActionOutput({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusyAction('');
    }
  };

  const triggerUpdate = async () => {
    setBusyAction('update');
    setActionOutput(null);
    try {
      const res = await apiFetch<{ ok: boolean; output: string; duration_ms: number }>('/api/system/update', {
        method: 'POST',
      });
      setActionOutput({
        ok: res.ok,
        text: `完成 (${res.duration_ms}ms)\n${res.output || '配置已是最新或已完成热重载'}`,
      });
      onRefreshStatus();
    } catch (e) {
      setActionOutput({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusyAction('');
    }
  };

  const triggerReload = async () => {
    setBusyAction('reload');
    setActionOutput(null);
    try {
      await apiFetch('/api/system/reload', { method: 'POST' });
      setActionOutput({ ok: true, text: '已发送 SIGHUP 热重载信号（校验通过后自动切换）' });
      setTimeout(onRefreshStatus, 1500);
    } catch (e) {
      setActionOutput({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusyAction('');
    }
  };

  const todayPoint = summary?.daily?.[summary.daily.length - 1];
  const todayProxied = todayPoint ? todayPoint.proxied_upload + todayPoint.proxied_download : 0;
  const todayDirect = todayPoint ? todayPoint.direct_upload + todayPoint.direct_download : 0;

  return (
    <div>
      <div class="grid-4">
        <div class="card">
          <div class="card-title"><span>实时下行</span><span class="badge accent">DOWN</span></div>
          <div class="kpi-value text-accent">{formatSpeed(latest.down)}</div>
          <div class="kpi-sub mono">上行 {formatSpeed(latest.up)}</div>
        </div>
        <div class="card">
          <div class="card-title"><span>活跃连接</span><span class="badge">{status?.mode || 'Rule'}</span></div>
          <div class="kpi-value">{status?.active_connections ?? '-'}</div>
          <div class="kpi-sub">Goroutines: {status?.goroutines ?? '-'}</div>
        </div>
        <div class="card">
          <div class="card-title"><span>内核内存</span><span class="badge green">ARM64</span></div>
          <div class="kpi-value">{status ? formatBytes(status.memory_inuse) : '-'}</div>
          <div class="kpi-sub">运行时长：{status ? formatUptime(status.uptime_seconds) : '-'}</div>
        </div>
        <div class="card">
          <div class="card-title">
            <span>今日代理流量</span>
            <span class={`badge ${status?.stats_enabled ? 'green' : 'amber'}`}>
              {status?.stats_enabled ? '记录中' : '已暂停'}
            </span>
          </div>
          <div class="kpi-value">{formatBytes(todayProxied)}</div>
          <div class="kpi-sub mono">直连 {formatBytes(todayDirect)}</div>
        </div>
      </div>

      <div class="grid-2">
        <div class="card">
          <div class="card-title">
            <span>实时吞吐（最近 60 秒）</span>
            <span class="mono muted">峰值 {formatSpeed(maxVal)}</span>
          </div>
          <svg viewBox="0 0 560 120" style={{ width: '100%', height: 120, display: 'block' }}>
            <line x1="0" y1="30" x2="560" y2="30" stroke="var(--border)" stroke-dasharray="3 3" />
            <line x1="0" y1="70" x2="560" y2="70" stroke="var(--border)" stroke-dasharray="3 3" />
            <line x1="0" y1="110" x2="560" y2="110" stroke="var(--border)" />
            <path d={buildPath('down')} fill="none" stroke="var(--accent)" stroke-width="2" />
            <path d={buildPath('up')} fill="none" stroke="var(--green)" stroke-width="1.8" />
          </svg>
          <div style={{ display: 'flex', gap: 14, fontSize: 12, marginTop: 6 }}>
            <span class="text-accent">● 下行 {formatSpeed(latest.down)}</span>
            <span class="text-green">● 上行 {formatSpeed(latest.up)}</span>
          </div>
        </div>

        <div class="card">
          <div class="card-title">
            <span>近 7 天流量分布</span>
            <span class="muted">代理 vs 直连</span>
          </div>
          {summary && summary.daily.length > 0 ? (
            <div style={{ display: 'flex', alignItems: 'flex-end', gap: 10, height: 120, paddingTop: 12 }}>
              {(() => {
                const maxDay = Math.max(1, ...summary.daily.map((d) => d.upload + d.download));
                return summary.daily.map((d) => {
                  const proxied = d.proxied_upload + d.proxied_download;
                  const direct = d.direct_upload + d.direct_download;
                  const pH = Math.max(2, (proxied / maxDay) * 90);
                  const dH = Math.max(direct > 0 ? 2 : 0, (direct / maxDay) * 90);
                  return (
                    <div key={d.date} style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4 }}>
                      <div
                        title={`${d.date}\n代理: ${formatBytes(proxied)}\n直连: ${formatBytes(direct)}`}
                        style={{ width: '100%', maxWidth: 34, display: 'flex', flexDirection: 'column-reverse', gap: 1 }}
                      >
                        <div style={{ height: pH, background: 'var(--accent)', borderRadius: '3px 3px 0 0' }} />
                        {dH > 0 && <div style={{ height: dH, background: 'var(--green)', opacity: 0.65, borderRadius: '3px 3px 0 0' }} />}
                      </div>
                      <span class="mono muted" style={{ fontSize: 10 }}>{d.date.slice(5)}</span>
                    </div>
                  );
                });
              })()}
            </div>
          ) : (
            <div class="muted" style={{ padding: '36px 0', textAlign: 'center' }}>暂无流量统计数据</div>
          )}
        </div>
      </div>

      <div class="card">
        <div class="card-title"><span>快捷控制</span></div>
        <div class="toolbar" style={{ marginBottom: 0 }}>
          <div class="toolbar-group">
            <label class="switch" onClick={toggleStats}>
              <span class={`switch-track ${status?.stats_enabled ? 'on' : ''}`}>
                <span class="switch-thumb" />
              </span>
              <span>流量统计记录（节点 + 被代理域名/IP）</span>
            </label>
          </div>
          <div class="toolbar-group">
            <button
              class="btn primary"
              disabled={busyAction !== '' || !status?.update_available}
              onClick={triggerUpdate}
              title={status?.update_available ? '从 Cloudflare Worker 拉取最新配置并热重载' : '未配置 update_script'}
            >
              {busyAction === 'update' ? '更新中...' : '一键更新订阅'}
            </button>
            <button class="btn" disabled={busyAction !== ''} onClick={triggerReload}>
              {busyAction === 'reload' ? '重载中...' : '热重载配置'}
            </button>
          </div>
        </div>
        {actionOutput && (
          <pre class="output-pre" style={{ borderColor: actionOutput.ok ? 'var(--green)' : 'var(--red)' }}>
            {actionOutput.text}
          </pre>
        )}
      </div>
    </div>
  );
}
