import { useEffect, useId, useMemo, useRef, useState } from 'preact/hooks';
import { groupsOf } from '../lib/proxies';
import { useStore } from '../lib/store';
import { go, PAGES } from '../route';
import { deviceQuery } from '../lib/devices';
import { devices, modeLabel, proxies, refreshProxies, reloadCore, selectNode, setMode, status, updateSubscription } from '../state';
import { cycleTheme, THEME_LABELS, themeChoice } from '../theme';
import { Dialog } from './controls';

interface Command {
  id: string;
  kind: string;
  label: string;
  hint?: string;
  /** Extra words the search accepts. */
  words?: string;
  run: () => void;
}

const LIMIT = 40;

export function Palette({ open, onClose }: { open: boolean; onClose: () => void }) {
  const id = useId();
  const s = useStore(status);
  const all = useStore(proxies);
  const names = useStore(devices);
  const choice = useStore(themeChoice);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLUListElement>(null);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setActive(0);
    refreshProxies().catch(() => {});
  }, [open]);

  const commands = useMemo<Command[]>(() => {
    if (!open) return [];
    const list: Command[] = PAGES.map((p) => ({ id: `page:${p.key}`, kind: '前往', label: p.label, words: p.key, run: () => go(p.key) }));
    for (const mode of s?.mode_list ?? []) {
      const current = mode.toLowerCase() === s?.mode.toLowerCase();
      list.push({
        id: `mode:${mode}`, kind: '模式', label: `${modeLabel(mode)}模式`, words: mode,
        hint: current ? '当前' : undefined, run: () => setMode(mode),
      });
    }
    if (s?.update_available) list.push({ id: 'update', kind: '操作', label: '更新订阅', words: 'update', run: () => updateSubscription() });
    list.push(
      { id: 'reload', kind: '操作', label: '重载配置', words: 'reload', run: reloadCore },
      { id: 'theme', kind: '操作', label: '切换主题', hint: THEME_LABELS[choice], words: 'theme dark light 深色 浅色', run: cycleTheme }
    );
    for (const g of groupsOf(all ?? {})) {
      if (g.type !== 'Selector') continue;
      for (const node of g.all ?? []) {
        list.push({
          id: `node:${g.name}:${node}`, kind: g.name, label: node, hint: g.now === node ? '当前' : undefined,
          run: () => selectNode(g.name, node),
        });
      }
    }
    for (const d of names.values()) {
      if (d.ip !== d.primary) continue;
      list.push({ id: `device:${d.ip}`, kind: '设备', label: d.name || d.ip, hint: d.ip, words: `${d.ip} ${d.mac}`, run: () => go('connections', deviceQuery(names, d.ip)) });
    }
    return list;
  }, [open, s, all, names, choice]);

  const found = useMemo(() => {
    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const hits = commands.filter((c) => {
      const text = `${c.kind} ${c.label} ${c.words ?? ''}`.toLowerCase();
      return words.every((w) => text.includes(w));
    });
    return words.length ? hits : hits.filter((c) => !c.id.startsWith('node:') && !c.id.startsWith('device:'));
  }, [commands, query]);
  const shown = found.slice(0, LIMIT);
  const at = Math.min(active, Math.max(0, shown.length - 1));

  useEffect(() => {
    listRef.current?.children[at]?.scrollIntoView({ block: 'nearest' });
  }, [at, shown.length]);

  const run = (c?: Command) => {
    if (!c) return;
    onClose();
    c.run();
  };

  return (
    <Dialog open={open} label="快速操作" class="palette" onClose={onClose}>
      <input
        class="palette-input"
        autofocus
        role="combobox"
        aria-expanded="true"
        aria-controls={`${id}-list`}
        aria-activedescendant={shown.length ? `${id}-${at}` : undefined}
        aria-label="搜索页面、节点、设备或操作"
        placeholder="搜索页面、节点、设备或操作"
        value={query}
        autocomplete="off"
        spellcheck={false}
        onInput={(e) => {
          setQuery(e.currentTarget.value);
          setActive(0);
        }}
        onKeyDown={(ev) => {
          if (ev.isComposing) return;
          if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
            ev.preventDefault();
            if (shown.length) setActive((at + (ev.key === 'ArrowDown' ? 1 : -1) + shown.length) % shown.length);
          } else if (ev.key === 'Enter') {
            ev.preventDefault();
            run(shown[at]);
          }
        }}
      />
      <ul class="palette-list" role="listbox" id={`${id}-list`} ref={listRef} aria-label="结果">
        {shown.map((c, i) => (
          <li
            key={c.id}
            id={`${id}-${i}`}
            role="option"
            aria-selected={i === at}
            onPointerMove={() => setActive(i)}
            onClick={() => run(c)}
          >
            <span class="palette-kind">{c.kind}</span>
            <span class="palette-label">{c.label}</span>
            {c.hint && <span class="muted">{c.hint}</span>}
          </li>
        ))}
      </ul>
      <p class="palette-foot muted">
        {shown.length === 0
          ? `没有匹配“${query}”的结果。`
          : found.length > shown.length
          ? `还有 ${found.length - shown.length} 个结果，继续输入以缩小范围。`
          : '输入节点名可以直接切换，输入设备名可以查看它的连接。'}
      </p>
    </Dialog>
  );
}
