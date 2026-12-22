import { useEffect, useId, useMemo, useRef, useState } from 'preact/hooks';
import { AuthError, getRules, getRulesets, putRules, type RuleInputType, type RulesetCatalogItem } from '../api';
import { useLive } from '../lib/live';
import { groupsOf } from '../lib/proxies';
import {
  composeRule,
  DEFAULT_DIRECT,
  DEFAULT_PROXY,
  FALLBACK_RULESETS,
  parseRuleLine,
  RULE_TYPES,
  searchRulesets,
  toggleRule,
} from '../lib/rules';
import { createStore, useStore } from '../lib/store';
import { busy, notify, pendingRule, proxies, reason, refreshProxies, report, status, updateSubscription } from '../state';
import { confirmAction, Empty, Report, Switch } from '../ui/controls';
import { Icon } from '../ui/icons';

interface Draft {
  path: string;
  /** What the router has; null until it was read. */
  saved: string[] | null;
  lines: string[];
}

/** Lives outside the page, so unsaved edits survive a look at another page. */
const draft = createStore<Draft>({ path: '', saved: null, lines: [] });
const isDirty = (d: Draft) => d.saved !== null && d.lines.join('\n') !== d.saved.join('\n');
const edit = (fn: (lines: string[]) => string[]) => draft.update((d) => ({ ...d, lines: fn(d.lines) }));
const catalogStore = createStore<{ sets: RulesetCatalogItem[]; live: boolean }>({ sets: FALLBACK_RULESETS, live: false });

window.addEventListener('beforeunload', (ev) => {
  if (isDirty(draft.get())) ev.preventDefault();
});

async function load(): Promise<void> {
  const res = await getRules();
  const lines = Array.isArray(res?.lines) ? res.lines : [];
  draft.set({ path: res?.path || '', saved: lines, lines });
}

async function save(): Promise<string> {
  const { lines, path } = draft.get();
  const res = await putRules(lines);
  const stored = Array.isArray(res?.lines) ? res.lines : lines;
  draft.set({ path: res?.path || path, saved: stored, lines: stored });
  return `已保存 ${stored.length} 行到 ${res?.path || path || 'custom_rules.conf'}`;
}

function RulesetPicker(props: {
  catalog: RulesetCatalogItem[];
  value: string;
  placeholder: string;
  onInput: (value: string) => void;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLUListElement>(null);
  const found = useMemo(() => searchRulesets(props.catalog, props.value), [props.catalog, props.value]);
  const at = Math.min(active, Math.max(0, found.length - 1));

  useEffect(() => {
    if (open) listRef.current?.children[at]?.scrollIntoView({ block: 'nearest' });
  }, [open, at]);

  const choose = (item: RulesetCatalogItem) => {
    props.onInput(item.tag);
    setOpen(false);
  };
  const onKeyDown = (ev: KeyboardEvent) => {
    if (ev.isComposing) return;
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      ev.preventDefault();
      if (!open) {
        setOpen(true);
        setActive(0);
      } else if (found.length) {
        setActive((at + (ev.key === 'ArrowDown' ? 1 : -1) + found.length) % found.length);
      }
    } else if (ev.key === 'Enter' && open && found.length) {
      ev.preventDefault();
      choose(found[at]);
    } else if (ev.key === 'Escape' && open) {
      ev.preventDefault();
      setOpen(false);
    }
  };

  return (
    <div class="picker">
      <input
        class="input"
        role="combobox"
        aria-label="规则集"
        aria-expanded={open}
        aria-controls={`${id}-list`}
        aria-autocomplete="list"
        aria-activedescendant={open && found.length ? `${id}-${at}` : undefined}
        placeholder={props.placeholder}
        value={props.value}
        autocomplete="off"
        spellcheck={false}
        onFocus={() => {
          setOpen(true);
          setActive(0);
        }}
        onBlur={() => setOpen(false)}
        onInput={(e) => {
          props.onInput(e.currentTarget.value);
          setOpen(true);
          setActive(0);
        }}
        onKeyDown={onKeyDown}
      />
      {open && (
        <ul class="picker-list" role="listbox" id={`${id}-list`} ref={listRef} aria-label="规则集目录">
          {found.length === 0 && <li class="picker-none">没有匹配的规则集。可以按名称、别名或中文关键词搜索。</li>}
          {found.map((item, i) => (
            <li
              key={item.tag}
              id={`${id}-${i}`}
              role="option"
              aria-selected={i === at}
              onPointerMove={() => setActive(i)}
              onPointerDown={(e) => {
                e.preventDefault();
                choose(item);
              }}
            >
              <strong>{item.tag}</strong>
              <span>{item.label}</span>
              <span class="muted">{item.kind === 'ip' ? 'IP' : '域名'}，{item.category}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function AddRule({ catalog, live }: { catalog: RulesetCatalogItem[]; live: boolean }) {
  const all = useStore(proxies);
  const prefill = useStore(pendingRule);
  const d = useStore(draft);
  const [type, setType] = useState<RuleInputType>('RULE-SET');
  const [value, setValue] = useState('');
  const [target, setTarget] = useState(DEFAULT_DIRECT);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const valueRef = useRef<HTMLInputElement>(null);

  const targets = useMemo(() => {
    const names = groupsOf(all ?? {}).map((g) => g.name);
    return [...new Set([...(names.length ? names : [DEFAULT_PROXY]), DEFAULT_DIRECT, 'DIRECT', 'REJECT'])];
  }, [all]);

  // The chosen target may not exist in this config; fall back to one that does.
  useEffect(() => {
    if (all && !targets.includes(target)) setTarget(targets.includes(DEFAULT_PROXY) ? DEFAULT_PROXY : targets[0]);
  }, [all, targets, target]);

  useEffect(() => {
    if (!prefill) return;
    setType(prefill.type);
    setValue(prefill.value);
    setTarget(prefill.outbound || DEFAULT_PROXY);
    setError('');
    setNote(`已从连接带入 ${prefill.value}，确认目标策略后点“添加”。`);
    pendingRule.set(null);
    setTimeout(() => valueRef.current?.focus());
  }, [prefill]);

  const meta = RULE_TYPES.find((t) => t.value === type)!;
  const picked = type === 'RULE-SET' ? catalog.find((c) => c.tag === value) : undefined;

  const submit = (ev: Event) => {
    ev.preventDefault();
    setNote('');
    const res = composeRule(type, value, target, catalog);
    if ('error' in res) {
      setError(res.error);
      return;
    }
    const added = parseRuleLine(0, res.line);
    const twin = d.lines.findIndex((raw) => {
      const p = parseRuleLine(0, raw);
      return p.enabled && p.type === added.type && p.value.toLowerCase() === added.value.toLowerCase();
    });
    edit((lines) => [...lines, res.line]);
    setValue('');
    setError(twin < 0 ? '' : `已加到末尾，但第 ${twin + 1} 行有同样的匹配条件，会先生效。需要的话把新规则移到它上面。`);
    setNote(`已加到末尾：${res.line}`);
  };

  return (
    <form class="add-rule" onSubmit={submit}>
      <label class="select">
        <span class="sr-only">规则类型</span>
        <select
          value={type}
          onChange={(e) => {
            setType(e.currentTarget.value as RuleInputType);
            setError('');
            setNote('');
          }}
        >
          {RULE_TYPES.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
        </select>
      </label>
      {type === 'RULE-SET' ? (
        <RulesetPicker
          catalog={catalog}
          value={value}
          placeholder={meta.placeholder}
          onInput={(v) => {
            setValue(v);
            setError('');
          }}
        />
      ) : (
        <input
          ref={valueRef}
          class="input"
          aria-label={meta.label}
          placeholder={meta.placeholder}
          value={value}
          autocomplete="off"
          autocapitalize="off"
          spellcheck={false}
          onInput={(e) => {
            setValue(e.currentTarget.value);
            setError('');
          }}
        />
      )}
      <label class="select">
        <span class="sr-only">目标策略</span>
        <select value={target} onChange={(e) => setTarget(e.currentTarget.value)}>
          {(targets.includes(target) ? targets : [target, ...targets]).map((name) => <option key={name} value={name}>{name}</option>)}
        </select>
      </label>
      <button type="submit" class="btn primary" disabled={d.saved === null}>添加</button>
      <p class={`add-rule-note ${error ? 'text-bad' : 'muted'}`} role={error ? 'alert' : undefined}>
        {error ||
          note ||
          (picked
            ? `${picked.label}，${picked.kind === 'ip' ? 'IP' : '域名'}规则集，${picked.category}`
            : type === 'RULE-SET'
            ? `${live ? '目录' : '内置目录'}里有 ${catalog.length} 个规则集`
            : '新规则加在末尾，保存后才写入路由器')}
      </p>
    </form>
  );
}

const TARGET_KIND = (out: string) =>
  out === 'DIRECT' || out === DEFAULT_DIRECT ? 'direct' : out === 'REJECT' ? 'reject' : 'proxy';

export function Rules() {
  const d = useStore(draft);
  const { sets: catalog, live } = useStore(catalogStore);
  const b = useStore(busy);
  const s = useStore(status);
  const [failed, setFailed] = useState('');

  const reload = async () => {
    setFailed('');
    try {
      await load();
    } catch (e) {
      if (!(e instanceof AuthError)) setFailed(reason(e));
    }
  };

  useLive(() => {
    if (!isDirty(draft.get())) reload();
    refreshProxies().catch(() => {});
    if (!catalogStore.get().live) {
      getRulesets()
        .then((res) => res?.sets?.length && catalogStore.set({ sets: res.sets, live: true }))
        .catch(() => {}); // The built-in catalog stays in place.
    }
  }, []);

  const dirty = isDirty(d);
  const parsed = useMemo(() => d.lines.map((raw, i) => parseRuleLine(i + 1, raw)), [d.lines]);
  const byTag = useMemo(() => new Map(catalog.map((c) => [c.tag.toLowerCase(), c])), [catalog]);
  const rules = parsed.filter((r) => r.type);
  const active = rules.filter((r) => r.enabled).length;

  const move = (i: number, by: -1 | 1) =>
    edit((lines) => {
      const next = [...lines];
      [next[i], next[i + by]] = [next[i + by], next[i]];
      return next;
    });

  const discard = async () => {
    if (dirty && !(await confirmAction('放弃未保存的修改？', '列表会恢复成路由器上现在的内容。', '放弃修改'))) return;
    report.set(null);
    reload();
  };

  const saveOnly = async () => {
    busy.set('save');
    report.set(null);
    try {
      notify(`${await save()}。更新配置后才会生效。`);
    } catch (e) {
      if (!(e instanceof AuthError)) notify(`保存失败：${reason(e)}`, true);
    } finally {
      busy.set('');
    }
  };

  return (
    <div class="wrap rules">
      <header class="page-head">
        <div>
          <h1>自定义规则</h1>
          <p class="muted">从上往下匹配，先命中的先生效。{d.path && <>保存在 <span class="path">{d.path}</span>。</>}</p>
        </div>
      </header>

      <AddRule catalog={catalog} live={live} />

      {failed && <p class="banner bad">读取规则失败：{failed}</p>}

      {d.saved === null ? (
        !failed && <Empty>正在读取规则…</Empty>
      ) : parsed.length === 0 ? (
        <Empty>还没有自定义规则。在上面添加一条，或在“连接”页对某个连接点“加规则”。</Empty>
      ) : (
        <ol class="rule-list">
          {parsed.map((r, i) =>
            r.type ? (
              <li key={`${i}-${r.raw}`} class={`rule ${r.enabled ? '' : 'is-off'}`}>
                <span class="rule-no num">{i + 1}</span>
                <Switch
                  on={r.enabled}
                  label={`启用 ${r.value}`}
                  onToggle={() => edit((lines) => lines.map((raw, j) => (j === i ? toggleRule(raw) : raw)))}
                />
                <span class="rule-type">{r.type}</span>
                <span class="rule-value">
                  {r.value}
                  {byTag.has(r.value.toLowerCase()) && /^(RULE-SET|GEOSITE|GEOIP)$/.test(r.type) && (
                    <span class="muted">{byTag.get(r.value.toLowerCase())!.label}</span>
                  )}
                </span>
                <span class="rule-target"><i class={`swatch ${TARGET_KIND(r.outbound)}`} />{r.outbound}</span>
                <span class="rule-actions">
                  <button type="button" class="btn small icon-only quiet" disabled={i === 0} aria-label={`上移 ${r.value}`} onClick={() => move(i, -1)}>
                    <Icon name="up" size={15} />
                  </button>
                  <button type="button" class="btn small icon-only quiet" disabled={i === parsed.length - 1} aria-label={`下移 ${r.value}`} onClick={() => move(i, 1)}>
                    <Icon name="down" size={15} />
                  </button>
                  <button
                    type="button"
                    class="btn small quiet danger"
                    disabled={!r.enabled}
                    title={r.enabled ? undefined : '停用的规则以注释保留，启用后才能删除'}
                    onClick={() => edit((lines) => lines.filter((_, j) => j !== i))}
                  >
                    删除
                  </button>
                </span>
              </li>
            ) : (
              <li key={`${i}-${r.raw}`} class="rule is-note">
                <span class="rule-no num">{i + 1}</span>
                <span class="rule-comment">{r.raw.trim() || '空行'}</span>
              </li>
            )
          )}
        </ol>
      )}

      <Report />

      <div class={`save-bar ${dirty ? 'is-dirty' : ''}`}>
        <p>
          {dirty ? '有未保存的修改' : `${active} 条生效`}
          <span class="muted">{dirty ? `，${active} 条将生效` : `，共 ${rules.length} 条规则、${d.lines.length} 行`}</span>
        </p>
        <div class="row">
          <button type="button" class="btn" disabled={b !== ''} onClick={discard}>{dirty ? '放弃修改' : '重新读取'}</button>
          <button type="button" class="btn" disabled={b !== '' || d.saved === null} onClick={saveOnly}>
            {b === 'save' ? '正在保存…' : '保存'}
          </button>
          <button
            type="button"
            class="btn primary"
            disabled={b !== '' || d.saved === null || (s !== null && !s.update_available)}
            title={s && !s.update_available ? '没有配置 update_script' : '写入规则，重新生成配置并热重载'}
            onClick={() => updateSubscription(save)}
          >
            {b === 'update' ? '正在更新…' : '保存并生效'}
          </button>
        </div>
      </div>
    </div>
  );
}
