import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { apiFetch, AuthError, type ConnectionsSnapshot } from '../api';
import { type ConnRow, ConnTable, holdOrder, type Scope, selectRows, type SortKey } from '../lib/connections';
import { formatAge, formatBytes, formatCount, formatSpeed } from '../lib/format';
import { stream, useLive } from '../lib/live';
import { isDomainHost, pickTargetOutbound } from '../lib/rules';
import { useStore } from '../lib/store';
import { go } from '../route';
import { devices, notify, pendingRule, reason } from '../state';
import { confirmAction, Empty, Segmented } from '../ui/controls';
import { Icon } from '../ui/icons';

const OVERSCAN = 8;
/** How long rows stay put after the pointer last moved over them. */
const HOLD_MS = 5000;
let nonce = 0;

function addRule(row: ConnRow): void {
  pendingRule.set({
    type: 'DOMAIN-SUFFIX',
    value: row.domain,
    outbound: pickTargetOutbound(row.chains),
    nonce: ++nonce,
  });
  go('rules');
}

/** Which rows of a long list are near the viewport. The page itself does the scrolling. */
function useWindow(count: number) {
  const ref = useRef<HTMLTableSectionElement>(null);
  const [range, setRange] = useState({ from: 0, to: 40, rowHeight: 56 });
  useEffect(() => {
    let raf = 0;
    const measure = () => {
      raf = 0;
      const el = ref.current;
      if (!el) return;
      const rowHeight = parseFloat(getComputedStyle(el).getPropertyValue('--row')) || 56;
      const top = -el.getBoundingClientRect().top;
      const from = Math.max(0, Math.min(count, Math.floor(top / rowHeight)) - OVERSCAN);
      const to = Math.min(count, Math.ceil((top + window.innerHeight) / rowHeight) + OVERSCAN);
      setRange((prev) => (prev.from === from && prev.to === to && prev.rowHeight === rowHeight ? prev : { from, to, rowHeight }));
    };
    const schedule = () => {
      raf ||= requestAnimationFrame(measure);
    };
    measure();
    window.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
    };
  }, [count]);
  return { ref, ...range };
}

export function Connections({ query: initialQuery }: { query: string }) {
  const names = useStore(devices);
  const table = useMemo(() => new ConnTable(), []);
  const [snap, setSnap] = useState<{ rows: ConnRow[]; up: number; down: number } | null>(null);
  const [paused, setPaused] = useState(false);
  const [query, setQuery] = useState(initialQuery);
  const [scope, setScope] = useState<Scope>('all');
  const [sort, setSort] = useState<SortKey>('time');
  const [held, setHeld] = useState(false);
  const holdTimer = useRef(0);
  const shown = useRef<ConnRow[]>([]);
  const namesRef = useRef(names);
  namesRef.current = names;

  useEffect(() => setQuery(initialQuery), [initialQuery]);
  useLive(
    () =>
      paused
        ? undefined
        : stream<ConnectionsSnapshot>('/connections', { interval: '1000' }, (d) =>
            setSnap({
              rows: table.push(d, namesRef.current, performance.now()),
              up: d.uploadTotal,
              down: d.downloadTotal,
            })
          ),
    [paused]
  );

  const latest = useMemo(() => selectRows(snap?.rows ?? [], query, scope, sort), [snap, query, scope, sort]);
  const view = `${query}\n${scope}\n${sort}`;
  const heldView = useRef(view);
  const rows = held && shown.current.length > 0 && heldView.current === view ? holdOrder(shown.current, snap?.rows ?? []) : latest;
  shown.current = rows;
  heldView.current = view;

  const { ref, from, to, rowHeight } = useWindow(rows.length);
  const filtered = query.trim() !== '' || scope !== 'all';
  const open = latest.length;

  const hold = (on: boolean) => {
    clearTimeout(holdTimer.current);
    setHeld(on);
    if (on) holdTimer.current = window.setTimeout(() => setHeld(false), HOLD_MS);
  };
  useEffect(() => () => clearTimeout(holdTimer.current), []);

  const closeOne = async (row: ConnRow) => {
    try {
      await apiFetch(`/connections/${encodeURIComponent(row.id)}`, { method: 'DELETE' });
    } catch (e) {
      if (!(e instanceof AuthError)) notify(`断开失败：${reason(e)}`, true);
    }
  };

  const closeMany = async () => {
    const targets = latest;
    const ok = await confirmAction(
      filtered ? `断开筛选出的 ${targets.length} 个连接？` : '断开所有连接？',
      '正在进行的下载和通话会中断，多数应用会自动重新连接。',
      '断开'
    );
    if (!ok) return;
    try {
      if (filtered) {
        const queue = targets.map((r) => r.id);
        const worker = async () => {
          for (let id = queue.pop(); id; id = queue.pop()) {
            await apiFetch(`/connections/${encodeURIComponent(id)}`, { method: 'DELETE' });
          }
        };
        await Promise.all(Array.from({ length: 6 }, worker));
      } else {
        await apiFetch('/connections', { method: 'DELETE' });
      }
      notify('连接已断开');
    } catch (e) {
      if (!(e instanceof AuthError)) notify(`断开失败：${reason(e)}`, true);
    }
  };

  const now = Date.now();
  const line = (r: ConnRow) => (
    <tr key={r.id} class={r.closed ? 'is-closed' : ''}>
      <td class="c-target" title={`${r.host}:${r.port}\n规则：${r.rule}`}>
        <span class="main">{r.host}<span class="port">:{r.port}</span></span>
        <span class="sub">{r.network.toUpperCase()}，{r.rule || '无规则'}</span>
      </td>
      <td class="c-device" title={r.ip}>
        <button type="button" class="link" onClick={() => setQuery(r.ip)}>{r.device}</button>
      </td>
      <td class="c-node" title={[...r.chains].reverse().join(' › ')}>
        <i class={`swatch ${r.proxied ? 'proxy' : 'direct'}`} />
        {r.leaf || '–'}
      </td>
      <td class="c-speed num">
        {r.closed ? '已断开' : r.upRate + r.downRate >= 1 ? (
          <>
            <span>{formatSpeed(r.downRate)}</span>
            <span class="sub">{formatSpeed(r.upRate)}</span>
          </>
        ) : <span class="muted">空闲</span>}
      </td>
      <td class="c-bytes num">
        <span>{formatBytes(r.down)}</span>
        <span class="sub">{formatBytes(r.up)}</span>
      </td>
      <td class="c-age num">{formatAge((now - r.startedAt) / 1000)}</td>
      <td class="c-actions">
        {r.proxied && isDomainHost(r.domain) && (
          <button type="button" class="btn small" onClick={() => addRule(r)} title={`为 ${r.domain} 新建规则`}>加规则</button>
        )}
        <button
          type="button"
          class="btn small icon-only danger"
          disabled={r.closed}
          onClick={() => closeOne(r)}
          aria-label={`断开 ${r.host}`}
          title="断开"
        >
          <Icon name="close" size={14} />
        </button>
      </td>
    </tr>
  );

  return (
    <div class="wrap">
      <header class="page-head">
        <div>
          <h1>{formatCount(open)} 个连接{filtered && snap ? <span class="muted">，共 {formatCount(snap.rows.length)}</span> : null}</h1>
          <p class="muted">
            {snap ? `本次运行下行 ${formatBytes(snap.down)}，上行 ${formatBytes(snap.up)}` : '正在读取连接…'}
            {held && !paused && '。鼠标在表格上移动时，行的位置不变。'}
          </p>
        </div>
        <div class="row">
          <button type="button" class="btn" aria-pressed={paused} onClick={() => setPaused(!paused)}>
            {paused ? '继续刷新' : '暂停刷新'}
          </button>
          <button type="button" class="btn danger" disabled={open === 0} onClick={closeMany}>
            {filtered ? `断开这 ${formatCount(open)} 个` : '断开全部'}
          </button>
        </div>
      </header>

      <div class="filters">
        <label class="search">
          <Icon name="search" size={16} />
          <span class="sr-only">搜索连接</span>
          <input
            type="search"
            placeholder="搜索域名、设备、节点或规则"
            value={query}
            onInput={(e) => setQuery(e.currentTarget.value)}
          />
        </label>
        <Segmented
          name="conn-scope"
          label="范围"
          value={scope}
          options={[{ value: 'all', label: '全部' }, { value: 'proxied', label: '代理' }, { value: 'direct', label: '直连' }]}
          onChange={setScope}
        />
        <label class="select">
          <span class="sr-only">排序</span>
          <select value={sort} onChange={(e) => setSort(e.currentTarget.value as SortKey)}>
            <option value="time">最新的在前</option>
            <option value="speed">速度最快的在前</option>
            <option value="download">下行最多的在前</option>
            <option value="upload">上行最多的在前</option>
          </select>
        </label>
      </div>

      <table
        class="table conns"
        onPointerMove={(e) => e.pointerType === 'mouse' && hold(true)}
        onPointerLeave={() => hold(false)}
      >
        <thead>
          <tr>
            <th class="c-target">目标</th>
            <th class="c-device">设备</th>
            <th class="c-node">出口</th>
            <th class="c-speed num">下行 / 上行速度</th>
            <th class="c-bytes num">下行 / 上行流量</th>
            <th class="c-age num">时长</th>
            <th class="c-actions"><span class="sr-only">操作</span></th>
          </tr>
        </thead>
        <tbody ref={ref}>
          {from > 0 && <tr class="spacer" aria-hidden="true"><td colSpan={7} style={{ height: `${from * rowHeight}px` }} /></tr>}
          {rows.slice(from, to).map(line)}
          {to < rows.length && <tr class="spacer" aria-hidden="true"><td colSpan={7} style={{ height: `${(rows.length - to) * rowHeight}px` }} /></tr>}
        </tbody>
      </table>
      {snap && rows.length === 0 && <Empty>{filtered ? '没有符合筛选条件的连接。' : '现在没有连接。'}</Empty>}
    </div>
  );
}
