import { useEffect, useMemo, useState } from 'preact/hooks';
import { apiFetch, AuthError, type Dashboard } from '../api';
import { formatAgo, formatBytes, formatCount } from '../lib/format';
import { poll, useLive } from '../lib/live';
import { useStore } from '../lib/store';
import { go } from '../route';
import { deviceQuery } from '../lib/devices';
import { deviceName, devices, notify, reason, setRecording, status } from '../state';
import { confirmAction, Empty, Segmented, Switch } from '../ui/controls';
import { Icon } from '../ui/icons';
import { DayBars, Legend } from '../viz/DayBars';

type Range = 'today' | '7d' | '30d' | 'all';
type Scope = 'proxied' | 'direct' | 'all';
type Sort = 'total' | 'down' | 'up' | 'conns' | 'last_seen';
type View = 'targets' | 'nodes' | 'clients';

/** Targets listed at first, and after asking for more. The core caps the list anyway. */
const FIRST = 60;
const MORE = 300;

const RANGES: Array<{ value: Range; label: string }> = [
  { value: 'today', label: '今天' },
  { value: '7d', label: '7 天' },
  { value: '30d', label: '30 天' },
  { value: 'all', label: '全部' },
];

/** A magnitude bar behind the total: how this row compares with the largest one. */
function Share({ proxied, direct, max }: { proxied: number; direct: number; max: number }) {
  const pct = (n: number) => `${((n / Math.max(max, 1)) * 100).toFixed(2)}%`;
  return (
    <span class="share" aria-hidden="true">
      {proxied > 0 && <i class="proxy" style={{ width: pct(proxied) }} />}
      {direct > 0 && <i class="direct" style={{ width: pct(direct) }} />}
    </span>
  );
}

export function Stats() {
  const s = useStore(status);
  const names = useStore(devices);
  const [range, setRange] = useState<Range>('today');
  const [view, setView] = useState<View>('targets');
  const [scope, setScope] = useState<Scope>('proxied');
  const [sort, setSort] = useState<Sort>('total');
  const [typed, setTyped] = useState('');
  const [query, setQuery] = useState('');
  const [data, setData] = useState<Dashboard | null>(null);
  const [problem, setProblem] = useState('');
  const [turn, setTurn] = useState(0);
  const [limit, setLimit] = useState(FIRST);

  useEffect(() => {
    const timer = setTimeout(() => setQuery(typed.trim()), 250);
    return () => clearTimeout(timer);
  }, [typed]);

  const params = new URLSearchParams({ range, scope, sort, limit: String(limit), q: query });
  useLive(
    () =>
      poll<Dashboard>(
        `/api/stats/dashboard?${params}`,
        6000,
        (d) => {
          setData(d);
          setProblem('');
        },
        (e) => setProblem(/404/.test(e.message) ? '内核版本较旧，没有这个页面需要的接口。用 install.sh 更新内核。' : `读取统计失败：${e.message}`)
      ),
    [range, scope, sort, query, limit, turn]
  );

  const flush = async () => {
    try {
      await apiFetch('/api/stats/flush', { method: 'POST' });
      notify('统计已写入闪存');
    } catch (e) {
      if (!(e instanceof AuthError)) notify(`写入失败：${reason(e)}`, true);
    }
  };

  const reset = async () => {
    if (!(await confirmAction('清空全部流量统计？', '所有日期的节点、域名和设备记录都会删除，无法恢复。', '清空统计'))) return;
    try {
      await apiFetch('/api/stats/reset', { method: 'POST' });
      notify('统计已清空');
      setTurn((t) => t + 1);
    } catch (e) {
      if (!(e instanceof AuthError)) notify(`清空失败：${reason(e)}`, true);
    }
  };

  const sum = data?.summary;
  const proxied = sum ? sum.proxied_upload + sum.proxied_download : 0;
  const direct = sum ? sum.direct_upload + sum.direct_download : 0;
  const total = proxied + direct;
  const nodes = data?.nodes ?? [];
  const targets = data?.targets ?? [];
  const clients = data?.clients ?? [];
  const biggest = useMemo(() => {
    const of = (list: Array<{ upload: number; download: number }>) => list.reduce((m, r) => Math.max(m, r.upload + r.download), 0);
    return { nodes: of(nodes), targets: of(targets), clients: of(clients) };
  }, [data]);

  const amounts = (r: { upload: number; download: number; connections: number; last_seen: number }) => (
    <>
      <td class="num strong">{formatBytes(r.upload + r.download)}</td>
      <td class="num wide">{formatBytes(r.download)}</td>
      <td class="num wide">{formatBytes(r.upload)}</td>
      <td class="num wide">{formatCount(r.connections)}</td>
      <td class="num muted">{formatAgo(r.last_seen)}</td>
    </>
  );
  const amountHeads = (
    <>
      <th class="num">合计</th>
      <th class="num wide">下行</th>
      <th class="num wide">上行</th>
      <th class="num wide">连接</th>
      <th class="num">最近</th>
    </>
  );

  return (
    <div class="wrap">
      <header class="page-head">
        <Segmented name="stats-range" label="时间范围" value={range} options={RANGES} onChange={setRange} />
        <div class="row">
          {s && (
            <Switch
              on={s.stats_enabled}
              label={s.stats_enabled ? '正在记录' : '已暂停记录'}
              showLabel
              onToggle={() => setRecording(!s.stats_enabled)}
            />
          )}
          <button type="button" class="btn" onClick={flush} title="统计平时存在内存里，定期写入闪存">立即写入</button>
          <button type="button" class="btn danger" onClick={reset}>清空</button>
        </div>
      </header>

      {problem && <p class="banner bad">{problem}</p>}

      {sum && (
        <div class={`stats-top ${sum.daily.length > 1 ? '' : 'is-single'}`}>
          <section>
            <p class="total">{formatBytes(total)}</p>
            <div class="proportion" role="img" aria-label={`代理 ${formatBytes(proxied)}，直连 ${formatBytes(direct)}`}>
              {proxied > 0 && <i class="proxy" style={{ flexGrow: proxied }} />}
              {direct > 0 && <i class="direct" style={{ flexGrow: direct }} />}
            </div>
            <dl class="facts">
              <div>
                <dt><i class="swatch proxy" />代理</dt>
                <dd>{formatBytes(proxied)}<span class="muted">{total ? `${((proxied / total) * 100).toFixed(1)}%` : ''}</span></dd>
              </div>
              <div>
                <dt><i class="swatch direct" />直连</dt>
                <dd>{formatBytes(direct)}<span class="muted">{total ? `${((direct / total) * 100).toFixed(1)}%` : ''}</span></dd>
              </div>
              <div><dt>下行 / 上行</dt><dd>{formatBytes(sum.download)} / {formatBytes(sum.upload)}</dd></div>
              <div><dt>连接次数</dt><dd>{formatCount(sum.connections)}</dd></div>
            </dl>
          </section>
          {sum.daily.length > 1 && (
            <section>
              <header class="section-head"><h2>每天</h2><Legend /></header>
              <DayBars daily={sum.daily} height={148} />
            </section>
          )}
        </div>
      )}

      <div class="filters">
        <Segmented
          name="stats-view"
          label="明细"
          value={view}
          options={[
            { value: 'targets', label: `目标${sum ? ` ${formatCount(sum.target_count)}` : ''}` },
            { value: 'nodes', label: `节点${sum ? ` ${sum.node_count}` : ''}` },
            { value: 'clients', label: `设备${sum ? ` ${sum.client_count}` : ''}` },
          ]}
          onChange={setView}
        />
        {view === 'targets' && (
          <>
            <label class="search">
              <Icon name="search" size={16} />
              <span class="sr-only">搜索目标</span>
              <input type="search" placeholder="搜索域名、IP 或节点" value={typed} onInput={(e) => setTyped(e.currentTarget.value)} />
            </label>
            <Segmented
              name="stats-scope"
              label="范围"
              value={scope}
              options={[{ value: 'proxied', label: '代理' }, { value: 'direct', label: '直连' }, { value: 'all', label: '全部' }]}
              onChange={setScope}
            />
            <label class="select">
              <span class="sr-only">排序</span>
              <select value={sort} onChange={(e) => setSort(e.currentTarget.value as Sort)}>
                <option value="total">总流量</option>
                <option value="down">下行流量</option>
                <option value="up">上行流量</option>
                <option value="conns">连接次数</option>
                <option value="last_seen">最近访问</option>
              </select>
            </label>
          </>
        )}
      </div>

      {view === 'targets' && (
        <>
          <table class="table ranked">
            <thead><tr><th>目标</th><th class="wide">最近出口</th>{amountHeads}</tr></thead>
            <tbody>
              {targets.map((t) => {
                const sumOf = t.upload + t.download;
                return (
                  <tr key={`${t.target}|${t.proxied}`}>
                    <td title={t.target}>
                      <button type="button" class="link main" onClick={() => go('connections', t.target)}>{t.target}</button>
                      <Share proxied={t.proxied ? sumOf : 0} direct={t.proxied ? 0 : sumOf} max={biggest.targets} />
                    </td>
                    <td class="wide" title={t.last_node}>{t.last_node || '–'}</td>
                    {amounts(t)}
                  </tr>
                );
              })}
            </tbody>
          </table>
          {data && targets.length === 0 && <Empty>{query ? `没有匹配“${query}”的目标。` : '这段时间没有记录。'}</Empty>}
          {data && data.targets_total > targets.length && (
            <p class="muted table-foot">
              显示前 {targets.length} 个，共 {formatCount(data.targets_total)} 个。
              {limit === FIRST ? <button type="button" class="btn small" onClick={() => setLimit(MORE)}>显示更多</button> : '用搜索缩小范围。'}
            </p>
          )}
        </>
      )}
      {view === 'nodes' && (
        <>
          <table class="table ranked">
            <thead><tr><th>节点</th><th class="wide">协议</th>{amountHeads}</tr></thead>
            <tbody>
              {nodes.map((n) => {
                const sumOf = n.upload + n.download;
                return (
                  <tr key={n.tag}>
                    <td title={n.tag}>
                      <button type="button" class="link main" onClick={() => go('connections', n.tag)}>{n.tag}</button>
                      <Share proxied={n.proxied ? sumOf : 0} direct={n.proxied ? 0 : sumOf} max={biggest.nodes} />
                    </td>
                    <td class="wide">{n.type}</td>
                    {amounts(n)}
                  </tr>
                );
              })}
            </tbody>
          </table>
          {data && nodes.length === 0 && <Empty>这段时间没有记录。</Empty>}
        </>
      )}
      {view === 'clients' && (
        <>
          <table class="table ranked">
            <thead><tr><th>设备</th><th class="wide">地址</th>{amountHeads}</tr></thead>
            <tbody>
              {clients.map((c) => {
                const p = c.proxied_upload + c.proxied_download;
                return (
                  <tr key={c.ip}>
                    <td title={`代理 ${formatBytes(p)}，直连 ${formatBytes(c.upload + c.download - p)}`}>
                      <button type="button" class="link main" onClick={() => go('connections', deviceQuery(names, c.ip))}>{deviceName(names, c.ip)}</button>
                      <Share proxied={p} direct={c.upload + c.download - p} max={biggest.clients} />
                    </td>
                    <td class="wide">{c.ip}</td>
                    {amounts(c)}
                  </tr>
                );
              })}
            </tbody>
          </table>
          {data && clients.length === 0 && <Empty>这段时间没有记录。</Empty>}
        </>
      )}
      {!data && !problem && <Empty>正在读取统计…</Empty>}
    </div>
  );
}
