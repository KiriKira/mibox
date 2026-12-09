import { useEffect, useRef, useState } from 'preact/hooks';
import { formatBytes, formatUptime, SystemStatus, wsUrl } from '../api';

interface Props {
  status: SystemStatus | null;
  onAuthError: () => void;
}

interface LogEntry {
  id: number;
  type: string;
  payload: string;
  time: string;
}

export function SystemTab({ status }: Props) {
  const [level, setLevel] = useState<'info' | 'warning' | 'error' | 'debug'>('info');
  const [paused, setPaused] = useState(false);
  const [filter, setFilter] = useState('');
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const seqRef = useRef(0);
  const boxRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (paused) return;
    let closed = false;
    let ws: WebSocket | null = null;
    const connect = () => {
      if (closed) return;
      ws = new WebSocket(wsUrl('/logs', { level }));
      ws.onmessage = (ev) => {
        try {
          const d = JSON.parse(ev.data);
          const now = new Date();
          const t = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`;
          setLogs((prev) => {
            const next = [...prev, { id: ++seqRef.current, type: d.type || 'info', payload: d.payload || '', time: t }];
            return next.length > 400 ? next.slice(next.length - 400) : next;
          });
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
  }, [level, paused]);

  useEffect(() => {
    if (!paused && boxRef.current) {
      boxRef.current.scrollTop = boxRef.current.scrollHeight;
    }
  }, [logs, paused]);

  const q = filter.trim().toLowerCase();
  const visible = logs.filter((l) => !q || l.payload.toLowerCase().includes(q) || l.type.toLowerCase().includes(q));

  return (
    <div>
      <div class="grid-2">
        <div class="card">
          <div class="card-title"><span>内核与运行环境</span></div>
          {status ? (
            <div style={{ display: 'grid', gridTemplateColumns: '120px 1fr', rowGap: 6, fontSize: 13 }}>
              <span class="muted">内核版本</span><span class="mono">{status.version} ({status.variant})</span>
              <span class="muted">编译环境</span><span class="mono">{status.go_version} · {status.arch}</span>
              <span class="muted">Build Tags</span><span class="mono" style={{ wordBreak: 'break-all' }}>{status.tags || '-'}</span>
              <span class="muted">内存占用</span><span class="mono">Inuse {formatBytes(status.memory_inuse)} / Sys {formatBytes(status.memory_sys)}</span>
              <span class="muted">运行时长</span><span class="mono">{formatUptime(status.uptime_seconds)}</span>
              <span class="muted">配置更新时间</span>
              <span class="mono">
                {status.config_mtime ? new Date(status.config_mtime * 1000).toLocaleString() : '-'}
              </span>
            </div>
          ) : (
            <div class="muted">加载中...</div>
          )}
        </div>

        <div class="card">
          <div class="card-title"><span>局域网绕过设备白名单</span></div>
          <div style={{ marginBottom: 10 }}>
            <div class="muted" style={{ fontSize: 12, marginBottom: 4 }}>MAC 白名单 ({status?.bypass_macs?.length || 0})</div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {(status?.bypass_macs || []).length === 0 ? (
                <span class="muted" style={{ fontSize: 12 }}>无</span>
              ) : (
                status!.bypass_macs.map((m) => <span class="badge mono" key={m}>{m}</span>)
              )}
            </div>
          </div>
          <div>
            <div class="muted" style={{ fontSize: 12, marginBottom: 4 }}>IP 白名单 ({status?.bypass_ips?.length || 0})</div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {(status?.bypass_ips || []).length === 0 ? (
                <span class="muted" style={{ fontSize: 12 }}>无</span>
              ) : (
                status!.bypass_ips.map((ip) => <span class="badge mono" key={ip}>{ip}</span>)
              )}
            </div>
          </div>
          <div class="muted" style={{ fontSize: 11, marginTop: 10 }}>
            通过路由器命令 <span class="mono">mi-proxy bypass add|del</span> 管理白名单。
          </div>
        </div>
      </div>

      <div class="card">
        <div class="toolbar">
          <div class="toolbar-group">
            <span style={{ fontWeight: 600 }}>实时日志</span>
            <select class="select" value={level} onChange={(e) => setLevel((e.target as HTMLSelectElement).value as any)}>
              <option value="debug">debug</option>
              <option value="info">info</option>
              <option value="warning">warning</option>
              <option value="error">error</option>
            </select>
            <input
              class="input"
              placeholder="关键字过滤..."
              value={filter}
              onInput={(e) => setFilter((e.target as HTMLInputElement).value)}
            />
          </div>
          <div class="toolbar-group">
            <button class="btn sm" onClick={() => setPaused(!paused)}>{paused ? '恢复' : '暂停'}</button>
            <button class="btn sm" onClick={() => setLogs([])}>清屏</button>
          </div>
        </div>
        <div class="log-box" ref={boxRef}>
          {visible.length === 0 ? (
            <div class="muted">等待日志流入...</div>
          ) : (
            visible.map((l) => (
              <div key={l.id} class={`log-line log-${l.type.toLowerCase()}`}>
                <span class="muted">[{l.time}]</span> [{l.type.toUpperCase()}] {l.payload}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
