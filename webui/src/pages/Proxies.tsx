import { useMemo, useState } from 'preact/hooks';
import { apiFetch, AuthError, type ProxyInfo } from '../api';
import { poll, useLive } from '../lib/live';
import { createStore, useStore } from '../lib/store';
import { groupsOf } from '../lib/proxies';
import { notify, proxies, reason, refreshProxies, selectNode } from '../state';
import { Empty, Segmented } from '../ui/controls';
import { Icon } from '../ui/icons';

const TEST_PARAMS = new URLSearchParams({ url: 'https://www.gstatic.com/generate_204', timeout: '5000' });
const TYPE_LABELS: Record<string, string> = {
  Selector: '手动选择',
  URLTest: '自动测速',
  Fallback: '故障转移',
  LoadBalance: '负载均衡',
};

/** Results measured on this page. They beat the core's history until it catches up. */
const measured = createStore<ReadonlyMap<string, number>>(new Map());
const remember = (entries: Array<[string, number]>) => measured.update((prev) => new Map([...prev, ...entries]));

type Delay = number | null;

function delayOf(all: Record<string, ProxyInfo>, name: string, fresh: ReadonlyMap<string, number>, depth = 0): Delay {
  const own = fresh.get(name) ?? all[name]?.history?.at(-1)?.delay;
  if (own !== undefined) return own;
  const next = all[name]?.now;
  return next && next !== name && depth < 6 ? delayOf(all, next, fresh, depth + 1) : null;
}

const level = (d: Delay) => (d === null ? 'none' : d === 0 ? 'dead' : d < 180 ? 'fast' : d < 400 ? 'fair' : 'slow');

function DelayText({ delay }: { delay: Delay }) {
  return (
    <span class={`delay ${level(delay)}`}>
      <i aria-hidden="true" />
      {delay === null ? '未测' : delay === 0 ? '超时' : `${delay} ms`}
    </span>
  );
}

/** Follows a chain of groups to the node that really carries the traffic. */
function finalNode(all: Record<string, ProxyInfo>, name: string): string {
  let at = name;
  for (let i = 0; i < 8 && all[at]?.now && all[at].now !== at; i++) at = all[at].now!;
  return at;
}

export function Proxies() {
  const all = useStore(proxies);
  const fresh = useStore(measured);
  const [picked, setPicked] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<'given' | 'delay'>('given');
  const [testing, setTesting] = useState<ReadonlySet<string>>(new Set());
  const [failed, setFailed] = useState('');
  useLive(
    () =>
      poll<{ proxies: Record<string, ProxyInfo> }>(
        '/proxies',
        15000,
        (res) => {
          proxies.set(res.proxies || {});
          setFailed('');
        },
        (e) => setFailed(e.message)
      ),
    []
  );

  const groups = useMemo(() => groupsOf(all ?? {}), [all]);
  const q = query.trim().toLowerCase();
  const matches = (name: string) => name.toLowerCase().includes(q);
  const visible = q ? groups.filter((g) => matches(g.name) || (g.all ?? []).some(matches)) : groups;
  const current = visible.find((g) => g.name === picked) ?? visible[0];

  const during = async (key: string, work: () => Promise<void>) => {
    setTesting((prev) => new Set(prev).add(key));
    try {
      await work();
    } finally {
      setTesting((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }
  };

  const testGroup = (group: ProxyInfo) =>
    during(`group:${group.name}`, async () => {
      try {
        const res = await apiFetch<Record<string, number>>(`/group/${encodeURIComponent(group.name)}/delay?${TEST_PARAMS}`);
        // Members missing from the answer did not respond in time.
        remember((group.all ?? []).map((name) => [name, res?.[name] ?? 0]));
        refreshProxies().catch(() => {});
      } catch (e) {
        if (!(e instanceof AuthError)) notify(`${group.name} 测速失败：${reason(e)}`, true);
      }
    });

  const testNode = (name: string) =>
    during(name, async () => {
      try {
        const res = await apiFetch<{ delay: number }>(`/proxies/${encodeURIComponent(name)}/delay?${TEST_PARAMS}`);
        remember([[name, res.delay || 0]]);
      } catch (e) {
        if (!(e instanceof AuthError)) remember([[name, 0]]);
      }
    });

  if (!all) return <div class="wrap"><Empty>{failed ? `读取节点失败：${failed}` : '正在读取节点…'}</Empty></div>;

  let members = current?.all ?? [];
  // A match on the group's own name shows the whole group.
  if (q && current && !matches(current.name)) members = members.filter(matches);
  if (sort === 'delay') {
    const cost = (name: string) => delayOf(all, name, fresh) || Infinity;
    members = [...members].sort((a, b) => cost(a) - cost(b) || 0);
  }
  const manual = current?.type === 'Selector';

  return (
    <div class="wrap proxies" data-picked={picked !== null}>
      <aside class="groups">
        <label class="search">
          <Icon name="search" size={16} />
          <span class="sr-only">搜索策略组或节点</span>
          <input
            type="search"
            placeholder="搜索策略组或节点"
            value={query}
            onInput={(e) => setQuery(e.currentTarget.value)}
          />
        </label>
        {visible.length === 0 ? (
          <Empty>没有匹配“{query}”的策略组或节点。</Empty>
        ) : (
          <ul>
            {visible.map((g) => (
              <li key={g.name}>
                <button
                  type="button"
                  class="group"
                  aria-current={g === current}
                  onClick={() => {
                    setPicked(g.name);
                    window.scrollTo(0, 0);
                  }}
                >
                  <span class="group-name">{g.name}</span>
                  <DelayText delay={delayOf(all, g.name, fresh)} />
                  <span class="group-now">{g.now || TYPE_LABELS[g.type]}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </aside>

      {current && (
        <section class="members" aria-label={current.name}>
          <header class="section-head">
            <div class="members-title">
              <button type="button" class="btn icon-only quiet only-narrow" aria-label="返回策略组" onClick={() => setPicked(null)}>
                <Icon name="back" />
              </button>
              <div>
                <h1>{current.name}</h1>
                <p class="muted">
                  {TYPE_LABELS[current.type]}，{current.all?.length ?? 0} 个节点
                  {current.now && finalNode(all, current.name) !== current.now && `，实际走 ${finalNode(all, current.name)}`}
                </p>
              </div>
            </div>
            <div class="row">
              <Segmented
                name="node-sort"
                label="排序"
                value={sort}
                options={[{ value: 'given', label: '原顺序' }, { value: 'delay', label: '按延迟' }]}
                onChange={setSort}
              />
              <button
                type="button"
                class="btn"
                disabled={testing.has(`group:${current.name}`)}
                onClick={() => testGroup(current)}
              >
                {testing.has(`group:${current.name}`) ? '正在测速…' : '全部测速'}
              </button>
            </div>
          </header>
          <ul class="nodes">
            {members.map((name) => {
              const chosen = current.now === name;
              const node = all[name];
              return (
                <li key={name} class={`node ${chosen ? 'is-chosen' : ''} ${manual ? 'can-pick' : ''}`}>
                  <button
                    type="button"
                    class="node-pick"
                    aria-pressed={chosen}
                    disabled={!manual}
                    onClick={() => !chosen && selectNode(current.name, name)}
                  >
                    <span class="node-name">{name}</span>
                    <span class="node-type">{node?.now ? node.now : node?.type}</span>
                  </button>
                  <button
                    type="button"
                    class="node-test"
                    disabled={testing.has(name)}
                    aria-label={`测试 ${name} 的延迟`}
                    title="点击测速"
                    onClick={() => testNode(name)}
                  >
                    {testing.has(name) ? <span class="delay none">测速中</span> : <DelayText delay={delayOf(all, name, fresh)} />}
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </div>
  );
}
