import { useEffect, useRef, useState } from 'preact/hooks';
import { formatBytes, formatClock, formatDuration } from '../lib/format';
import { stream, useLive } from '../lib/live';
import { useStore } from '../lib/store';
import { devices, status } from '../state';
import { CoreActions, Empty, Report } from '../ui/controls';

type Level = 'debug' | 'info' | 'warning' | 'error';
interface LogLine {
  id: number;
  type: string;
  text: string;
  time: string;
}

const KEEP = 1500;
let seq = 0;

function Logs() {
  const [level, setLevel] = useState<Level>('info');
  const [paused, setPaused] = useState(false);
  const [filter, setFilter] = useState('');
  const [lines, setLines] = useState<LogLine[]>([]);
  const boxRef = useRef<HTMLDivElement>(null);
  const following = useRef(true);

  useLive(() => {
    if (paused) return;
    // At debug level lines arrive far faster than anyone can read; paint them in batches.
    let pending: LogLine[] = [];
    let timer = 0;
    const paint = () => {
      timer = 0;
      const batch = pending;
      pending = [];
      setLines((prev) => [...prev, ...batch].slice(-KEEP));
    };
    const stop = stream<{ type?: string; payload?: string }>('/logs', { level }, (d) => {
      pending.push({ id: ++seq, type: (d.type || 'info').toLowerCase(), text: d.payload || '', time: formatClock(new Date()) });
      timer ||= window.setTimeout(paint, 200);
    });
    return () => {
      stop();
      clearTimeout(timer);
      if (pending.length) paint();
    };
  }, [level, paused]);

  useEffect(() => {
    const box = boxRef.current;
    if (box && following.current) box.scrollTop = box.scrollHeight;
  }, [lines, filter]);

  const q = filter.trim().toLowerCase();
  const visible = q ? lines.filter((l) => l.text.toLowerCase().includes(q) || l.type.includes(q)) : lines;

  return (
    <section>
      <header class="section-head">
        <h2>实时日志</h2>
        <div class="row">
          <label class="select">
            <span class="sr-only">日志级别</span>
            <select value={level} onChange={(e) => setLevel(e.currentTarget.value as Level)}>
              <option value="debug">调试及以上</option>
              <option value="info">信息及以上</option>
              <option value="warning">警告及以上</option>
              <option value="error">仅错误</option>
            </select>
          </label>
          <input
            type="search"
            class="input"
            aria-label="筛选日志"
            placeholder="筛选日志"
            value={filter}
            onInput={(e) => setFilter(e.currentTarget.value)}
          />
          <button type="button" class="btn" aria-pressed={paused} onClick={() => setPaused(!paused)}>{paused ? '继续' : '暂停'}</button>
          <button type="button" class="btn" onClick={() => setLines([])}>清屏</button>
        </div>
      </header>
      <div
        class="logs"
        ref={boxRef}
        tabIndex={0}
        role="log"
        aria-live="off"
        aria-label="日志内容"
        onScroll={(e) => {
          const box = e.currentTarget;
          following.current = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
        }}
      >
        {visible.length === 0 ? (
          <Empty>{q ? '没有符合筛选条件的日志。' : paused ? '已暂停接收。' : '正在等待日志…'}</Empty>
        ) : (
          visible.map((l) => (
            <div key={l.id} class={`log ${l.type}`}>
              <time>{l.time}</time>
              <span class="log-level">{l.type}</span>
              <span>{l.text}</span>
            </div>
          ))
        )}
      </div>
    </section>
  );
}

export function System() {
  const s = useStore(status);
  const names = useStore(devices);
  const macs = s?.bypass_macs ?? [];
  const ips = s?.bypass_ips ?? [];
  const byMac = new Map([...names.values()].filter((d) => d.name).map((d) => [d.mac.toLowerCase(), d.name]));

  return (
    <div class="wrap stack">
      <div class="split">
        <section>
          <header class="section-head"><h2>内核</h2></header>
          {s ? (
            <dl class="facts">
              <div><dt>版本</dt><dd>{s.version}<span class="muted">{s.variant}</span></dd></div>
              <div><dt>编译环境</dt><dd>{s.go_version}，{s.arch}</dd></div>
              <div><dt>功能</dt><dd class="wrap-any">{s.tags ? s.tags.split(',').join(', ') : '–'}</dd></div>
              <div><dt>内存</dt><dd>{formatBytes(s.memory_inuse)}<span class="muted">向系统申请 {formatBytes(s.memory_sys)}</span></dd></div>
              <div><dt>已运行</dt><dd>{formatDuration(s.uptime_seconds)}</dd></div>
              <div><dt>配置更新于</dt><dd>{s.config_mtime ? new Date(s.config_mtime * 1000).toLocaleString('zh-CN') : '–'}</dd></div>
            </dl>
          ) : (
            <Empty>正在读取…</Empty>
          )}
          <CoreActions />
          <Report />
        </section>
        <section>
          <header class="section-head"><h2>不走代理的设备</h2></header>
          {macs.length + ips.length === 0 ? (
            <Empty>没有设备被排除，所有设备都经过内核。</Empty>
          ) : (
            <ul class="plain-list">
              {macs.map((m) => (
                <li key={m}><span>{byMac.get(m.toLowerCase()) ?? '未知设备'}</span><span class="muted">{m}</span></li>
              ))}
              {ips.map((ip) => (
                <li key={ip}><span>{names.get(ip)?.name || '按 IP 排除'}</span><span class="muted">{ip}</span></li>
              ))}
            </ul>
          )}
          <p class="muted">在路由器上用 <code>mibox bypass add</code> 或 <code>del</code> 修改。</p>
        </section>
      </div>
      <Logs />
    </div>
  );
}
