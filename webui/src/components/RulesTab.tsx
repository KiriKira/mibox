import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  AuthError,
  getProxies,
  getRules,
  getRulesets,
  ParsedRuleLine,
  PendingRule,
  ProxyInfo,
  putRules,
  RuleInputType,
  RulesetCatalogItem,
  runUpdate,
  SystemStatus,
} from '../api';

interface Props {
  status: SystemStatus | null;
  onRefreshStatus: () => void;
  onAuthError: () => void;
  pendingRule: PendingRule | null;
  onConsumePendingRule: () => void;
}

const GROUP_TYPES = new Set(['Selector', 'URLTest', 'Fallback', 'LoadBalance']);

const KNOWN_RULE_TYPES = new Set([
  'RULE-SET',
  'GEOSITE',
  'GEOIP',
  'DOMAIN',
  'DOMAIN-SUFFIX',
  'DOMAIN-KEYWORD',
  'DOMAIN-REGEX',
  'DOMAIN-WILDCARD',
  'WILDCARD',
  'IP-CIDR',
  'IP-CIDR6',
  'IP',
]);

const RULE_TYPE_OPTIONS: Array<{ value: RuleInputType; label: string; placeholder: string }> = [
  { value: 'RULE-SET', label: 'RULE-SET', placeholder: '搜索规则集（如 mi / ai / 广告 / cnip）...' },
  { value: 'DOMAIN-SUFFIX', label: 'DOMAIN-SUFFIX', placeholder: '例如 cmbchina.com' },
  { value: 'DOMAIN', label: 'DOMAIN', placeholder: '例如 assets.plex.tv' },
  { value: 'DOMAIN-KEYWORD', label: 'DOMAIN-KEYWORD', placeholder: '例如 gov.hk' },
  { value: 'WILDCARD', label: '通配符 *.', placeholder: '例如 *.plex.tv 或 vpn-*.corp.com' },
  { value: 'IP-CIDR', label: 'IP-CIDR', placeholder: '例如 103.136.187.119/32' },
];

type FallbackTuple = [
  tag: string,
  label: string,
  category: string,
  kind: 'domain' | 'ip',
  builtin: boolean,
  aliases?: string[],
];

const FALLBACK_TUPLES: FallbackTuple[] = [
  ['private', '私有与局域网域名', '基础分流', 'domain', true, ['lan', 'local']],
  ['cn', '中国大陆域名', '基础分流', 'domain', true, ['china', 'geolocation-cn']],
  ['cnip', '中国大陆 IP 段', 'IP 规则集', 'ip', true, ['cn', 'china', 'geoip-cn']],
  ['ai', 'AI 平台 (OpenAI / Claude 等)', 'AI 与服务', 'domain', true, ['category-ai-!cn', 'openai']],
  ['youtube', 'YouTube 视频', '流媒体', 'domain', true, ['ytb']],
  ['netflix', 'Netflix 域名', '流媒体', 'domain', true, ['nf']],
  ['netflixip', 'Netflix IP 段', 'IP 规则集', 'ip', true, ['netflix', 'nf']],
  ['telegramip', 'Telegram IP 段', 'IP 规则集', 'ip', true, ['telegram', 'tg']],
  ['media', '国外流媒体域名', '流媒体', 'domain', true, ['streaming']],
  ['mediaip', '国外流媒体 IP 段', 'IP 规则集', 'ip', true, ['media', 'streaming']],
  ['google-cn', '谷歌中国直连', '科技与大厂', 'domain', true, ['google@cn']],
  ['apple-cn', '苹果国内直连', '科技与大厂', 'domain', true, ['apple@cn']],
  ['microsoft-cn', '微软国内直连', '科技与大厂', 'domain', true, ['microsoft@cn', 'ms-cn']],
  ['games-cn', '国内游戏直连', '游戏', 'domain', true, ['category-games@cn']],
  ['games', '海外游戏平台', '游戏', 'domain', true, ['category-games']],
  ['proxy', '代理域名列表', '基础分流', 'domain', true, ['geolocation-!cn', 'proxy-domain']],
  ['ads', '广告与追踪拦截', '拦截过滤', 'domain', false, ['category-ads-all', 'category-ads', 'reject']],
  ['appletv', 'Apple TV+', '流媒体', 'domain', false, ['apple-tv', 'appletv+']],
  ['applications', '常见直连客户端应用', '工具与网络', 'domain', false, ['apps', 'direct-apps']],
  ['bilibili', '哔哩哔哩 (Bilibili)', '流媒体', 'domain', false, ['bili']],
  ['cn-lite', '中国大陆域名 (精简)', '基础分流', 'domain', false, ['china-lite']],
  ['disney', 'Disney+', '流媒体', 'domain', false, ['disney+', 'disneyplus']],
  ['fakeip-filter-lite', 'FakeIP 过滤列表 (精简)', '工具与网络', 'domain', false, ['fakeip-lite']],
  ['fakeip-filter', 'FakeIP 过滤列表', '工具与网络', 'domain', false, ['fakeip']],
  ['gfw', 'GFW 代理列表', '基础分流', 'domain', false, ['gfwlist']],
  ['max', 'Max (HBO)', '流媒体', 'domain', false, ['hbo', 'hbomax']],
  ['networktest', '网络测速 (Speedtest 等)', '工具与网络', 'domain', false, ['speedtest']],
  ['primevideo', 'Amazon Prime Video', '流媒体', 'domain', false, ['prime-video', 'amazon-video']],
  ['privateip', '私有与局域网 IP 段', 'IP 规则集', 'ip', false, ['private', 'lan', 'geoip-private']],
  ['spotify', 'Spotify 音乐', '流媒体', 'domain', false, []],
  ['tiktok', 'TikTok', '流媒体', 'domain', false, ['bytedance-overseas']],
  ['tld-proxy', '代理顶级域名 (TLD)', '基础分流', 'domain', false, ['tld-!cn']],
  ['trackerslist', 'BT Trackers 列表', '工具与网络', 'domain', false, ['trackers', 'bt-trackers']],
];

const FALLBACK_RULESETS: RulesetCatalogItem[] = FALLBACK_TUPLES.map(
  ([tag, label, category, kind, builtin, aliases]) => ({
    tag,
    aliases: aliases || [],
    source: 'dustinwin',
    path: `${tag}.srs`,
    localFile: `${tag}.srs`,
    kind,
    category,
    label,
    builtin,
  })
);

function parseRuleLine(lineNo: number, raw: string): ParsedRuleLine {
  const res: ParsedRuleLine = { lineNo, raw, enabled: false, type: '', value: '', outbound: '' };
  const trimmed = raw.trim();
  if (!trimmed) return res;

  let commented = false;
  let body = trimmed;
  if (body.startsWith('#')) {
    commented = true;
    body = body.slice(1).trim();
  } else {
    const hashIdx = body.indexOf('#');
    if (hashIdx >= 0) {
      body = body.slice(0, hashIdx).trim();
    }
  }
  if (body.startsWith('- ')) {
    body = body.slice(2).trim();
  }
  if (!body) return res;

  const parts = body.split(',');
  if (parts.length < 3) return res;

  const rType = parts[0].trim().toUpperCase();
  const rVal = parts[1].trim();
  const rOut = parts[2].trim();
  if (!rType || !rVal || !rOut) return res;

  if (commented) {
    if (!KNOWN_RULE_TYPES.has(rType)) return res;
    res.enabled = false;
  } else {
    res.enabled = true;
  }
  res.type = rType;
  res.value = rVal;
  res.outbound = rOut;
  return res;
}

function isSubsequence(needle: string, haystack: string): boolean {
  let i = 0;
  for (let j = 0; j < haystack.length && i < needle.length; j++) {
    if (haystack[j] === needle[i]) i++;
  }
  return i === needle.length;
}

function scoreRulesetMatch(item: RulesetCatalogItem, q: string, tokens: string[]): number {
  const tag = item.tag.toLowerCase();
  const aliases = (item.aliases || []).map((a) => a.toLowerCase());
  const label = (item.label || '').toLowerCase();
  const category = (item.category || '').toLowerCase();

  if (tag === q) return 100;
  if (tag.startsWith(q)) return 85;
  if (tag.includes(q)) return 70;
  if (aliases.some((a) => a === q)) return 65;
  if (aliases.some((a) => a.startsWith(q))) return 60;
  if (aliases.some((a) => a.includes(q))) return 55;
  if (label.includes(q) || category.includes(q)) return 45;

  if (tokens.length > 1) {
    const combined = `${tag} ${aliases.join(' ')} ${label} ${category}`;
    if (tokens.every((t) => combined.includes(t))) return 35;
  }

  if (q.length >= 2 && tokens.length === 1 && isSubsequence(q, tag)) {
    return 20;
  }
  return 0;
}

function isValidIpOrCidr(val: string): boolean {
  const ipv4 = /^\d{1,3}(\.\d{1,3}){3}(\/\d{1,2})?$/;
  const ipv6 = /^[0-9a-fA-F:]+(\/\d{1,3})?$/;
  return ipv4.test(val) || (val.includes(':') && ipv6.test(val));
}

function outboundBadgeClass(outbound: string): string {
  if (outbound === 'DIRECT' || outbound === '🎯 全球直连') return 'badge green';
  if (outbound === 'REJECT') return 'badge red';
  return 'badge accent';
}

export function RulesTab({
  status,
  onRefreshStatus,
  onAuthError,
  pendingRule,
  onConsumePendingRule,
}: Props) {
  const [lines, setLines] = useState<string[]>([]);
  const [rulesPath, setRulesPath] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [dirty, setDirty] = useState(false);

  const [catalog, setCatalog] = useState<RulesetCatalogItem[]>(FALLBACK_RULESETS);
  const [catalogSource, setCatalogSource] = useState<'remote' | 'fallback'>('fallback');
  const [proxiesMap, setProxiesMap] = useState<Record<string, ProxyInfo>>({});
  const [proxiesLoaded, setProxiesLoaded] = useState(false);

  const [ruleType, setRuleType] = useState<RuleInputType>('RULE-SET');
  const [inputValue, setInputValue] = useState('');
  const [selectedSet, setSelectedSet] = useState<RulesetCatalogItem | null>(null);
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [activeIdx, setActiveIdx] = useState(0);
  const [outbound, setOutbound] = useState('🎯 全球直连');
  const [formError, setFormError] = useState('');
  const [prefillNotice, setPrefillNotice] = useState('');

  const [busyAction, setBusyAction] = useState<'' | 'save' | 'update'>('');
  const [actionOutput, setActionOutput] = useState<{ ok: boolean; text: string } | null>(null);

  const pickerRef = useRef<HTMLDivElement | null>(null);
  const valueInputRef = useRef<HTMLInputElement | null>(null);
  const pendingOutboundRef = useRef<string | null>(null);

  const loadRulesData = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      const res = await getRules();
      setLines(Array.isArray(res?.lines) ? res.lines : []);
      setRulesPath(res?.path || '');
      setDirty(false);
    } catch (e) {
      if (e instanceof AuthError) {
        onAuthError();
      } else {
        setLoadError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      setLoading(false);
    }
  }, [onAuthError]);

  useEffect(() => {
    loadRulesData();
  }, [loadRulesData]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await getRulesets();
        if (!cancelled && Array.isArray(res?.sets) && res.sets.length > 0) {
          setCatalog(res.sets);
          setCatalogSource('remote');
        }
      } catch (e) {
        if (!cancelled && e instanceof AuthError) {
          onAuthError();
        }
        // Otherwise keep static FALLBACK_RULESETS
      }
    })();

    (async () => {
      try {
        const map = await getProxies();
        if (!cancelled) {
          setProxiesMap(map);
          setProxiesLoaded(true);
        }
      } catch (e) {
        if (!cancelled && e instanceof AuthError) {
          onAuthError();
        } else if (!cancelled) {
          setProxiesLoaded(true);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [onAuthError]);

  // Close ruleset dropdown on outside click
  useEffect(() => {
    const onDocMouseDown = (ev: MouseEvent) => {
      if (pickerRef.current && !pickerRef.current.contains(ev.target as Node)) {
        setDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocMouseDown);
    return () => document.removeEventListener('mousedown', onDocMouseDown);
  }, []);

  // Build deduplicated target outbound list: Selector/URLTest groups + DIRECT + REJECT + 🎯 全球直连
  const outboundOptions = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    const add = (name: string) => {
      const n = name.trim();
      if (!n || seen.has(n)) return;
      seen.add(n);
      list.push(n);
    };

    for (const p of Object.values(proxiesMap)) {
      if (p.name && p.name !== 'GLOBAL' && GROUP_TYPES.has(p.type)) {
        add(p.name);
      }
    }
    if (list.length === 0) {
      add('🚀 节点选择');
    }
    add('🎯 全球直连');
    add('DIRECT');
    add('REJECT');
    return list;
  }, [proxiesMap]);

  // Normalize pending outbound once proxies finish loading (fallback to 🚀 节点选择 if unknown)
  useEffect(() => {
    if (!proxiesLoaded) return;
    if (pendingOutboundRef.current !== null) {
      const desired = pendingOutboundRef.current;
      pendingOutboundRef.current = null;
      if (outboundOptions.includes(desired)) {
        setOutbound(desired);
      } else {
        setOutbound(outboundOptions.includes('🚀 节点选择') ? '🚀 节点选择' : outboundOptions[0] || 'DIRECT');
      }
    } else if (!outboundOptions.includes(outbound) && outboundOptions.length > 0) {
      setOutbound(outboundOptions.includes('🎯 全球直连') ? '🎯 全球直连' : outboundOptions[0]);
    }
  }, [proxiesLoaded, outboundOptions, outbound]);

  // Apply quick-add prefill from ConnectionsTab
  useEffect(() => {
    if (!pendingRule) return;
    setRuleType(pendingRule.type);
    setInputValue(pendingRule.value);
    setSelectedSet(null);
    setDropdownOpen(false);
    setFormError('');
    const target = pendingRule.outbound || '🚀 节点选择';
    if (proxiesLoaded) {
      setOutbound(
        outboundOptions.includes(target)
          ? target
          : outboundOptions.includes('🚀 节点选择')
          ? '🚀 节点选择'
          : outboundOptions[0] || 'DIRECT'
      );
    } else {
      pendingOutboundRef.current = target;
      setOutbound(target);
    }
    setPrefillNotice(`已从连接页预填 ${pendingRule.type},${pendingRule.value}，确认目标后点击「添加」`);
    onConsumePendingRule();
    setTimeout(() => valueInputRef.current?.focus(), 0);
  }, [pendingRule, proxiesLoaded, outboundOptions, onConsumePendingRule]);

  const catalogByTag = useMemo(() => {
    const map = new Map<string, RulesetCatalogItem>();
    for (const item of catalog) {
      map.set(item.tag.toLowerCase(), item);
    }
    return map;
  }, [catalog]);

  const filteredSets = useMemo(() => {
    const q = inputValue.trim().toLowerCase();
    if (!q) return catalog;
    const tokens = q.split(/\s+/).filter(Boolean);
    const scored: Array<{ item: RulesetCatalogItem; score: number; idx: number }> = [];
    for (let idx = 0; idx < catalog.length; idx++) {
      const item = catalog[idx];
      const score = scoreRulesetMatch(item, q, tokens);
      if (score > 0) {
        scored.push({ item, score, idx });
      }
    }
    // Prefer substring/token matches over pure subsequence fallback when any exist
    const hasStrong = scored.some((s) => s.score >= 35);
    const finalList = hasStrong ? scored.filter((s) => s.score >= 35) : scored;
    finalList.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.idx - b.idx));
    return finalList.map((s) => s.item);
  }, [catalog, inputValue]);

  useEffect(() => {
    if (activeIdx >= filteredSets.length) {
      setActiveIdx(0);
    }
  }, [filteredSets.length, activeIdx]);

  const parsedLines = useMemo(() => lines.map((raw, i) => parseRuleLine(i + 1, raw)), [lines]);
  const enabledCount = useMemo(() => parsedLines.filter((r) => r.enabled).length, [parsedLines]);
  const ruleCount = useMemo(() => parsedLines.filter((r) => r.type !== '').length, [parsedLines]);

  const selectRuleset = (item: RulesetCatalogItem) => {
    setSelectedSet(item);
    setInputValue(item.tag);
    setDropdownOpen(false);
    setFormError('');
  };

  const resolveCatalogInput = (rawVal: string): RulesetCatalogItem | undefined => {
    const key = rawVal.trim().toLowerCase().replace(/\.srs$/, '');
    if (!key) return undefined;
    const exact = catalogByTag.get(key);
    if (exact) return exact;
    return catalog.find((item) => (item.aliases || []).some((a) => a.toLowerCase() === key));
  };

  const handleAddRule = (ev?: Event) => {
    ev?.preventDefault();
    setFormError('');
    setPrefillNotice('');

    const rawVal = inputValue.trim();
    if (!rawVal) {
      setFormError(ruleType === 'RULE-SET' ? '请搜索并选择一个规则集' : '请输入匹配值');
      return;
    }
    if (/[\r\n,]/.test(rawVal)) {
      setFormError('匹配值不能包含逗号或换行符');
      return;
    }
    const targetOut = outbound.trim();
    if (!targetOut) {
      setFormError('请选择目标策略组');
      return;
    }

    let emitType: string = ruleType;
    let cleanVal = rawVal;

    if (ruleType === 'RULE-SET') {
      const matched =
        (selectedSet && selectedSet.tag.toLowerCase() === rawVal.toLowerCase() ? selectedSet : undefined) ||
        resolveCatalogInput(rawVal);
      if (!matched) {
        setFormError(`未在规则集目录中找到 "${rawVal}"，请从下拉列表中选择`);
        setDropdownOpen(true);
        return;
      }
      cleanVal = matched.tag;
    } else if (ruleType === 'DOMAIN-SUFFIX') {
      cleanVal = rawVal.toLowerCase().replace(/^(\*\.|\+\.|\.)/, '').replace(/\.$/, '');
      if (!cleanVal) {
        setFormError('请输入有效的域名后缀（如 cmbchina.com）');
        return;
      }
    } else if (ruleType === 'DOMAIN') {
      cleanVal = rawVal.toLowerCase().replace(/\.$/, '');
    } else if (ruleType === 'WILDCARD') {
      const lower = rawVal.toLowerCase().replace(/\.$/, '');
      cleanVal = !lower.includes('*') && !lower.startsWith('+.') ? `*.${lower.replace(/^\./, '')}` : lower;
    } else if (ruleType === 'IP-CIDR') {
      if (!isValidIpOrCidr(rawVal)) {
        setFormError('请输入有效的 IP 或 CIDR（如 103.136.187.119/32 或 240e::/32）');
        return;
      }
      if (rawVal.includes(':')) {
        emitType = 'IP-CIDR6';
        cleanVal = rawVal.includes('/') ? rawVal : `${rawVal}/128`;
      } else {
        emitType = 'IP-CIDR';
        cleanVal = rawVal.includes('/') ? rawVal : `${rawVal}/32`;
      }
    }

    const newLine = `${emitType},${cleanVal},${targetOut}`;
    setLines((prev) => [...prev, newLine]);
    setDirty(true);
    setInputValue('');
    setSelectedSet(null);
    setDropdownOpen(false);
  };

  const handleRuleInputKeyDown = (ev: KeyboardEvent) => {
    if (ruleType !== 'RULE-SET') {
      if (ev.key === 'Enter') {
        handleAddRule(ev);
      }
      return;
    }
    if (ev.key === 'ArrowDown') {
      ev.preventDefault();
      if (!dropdownOpen) {
        setDropdownOpen(true);
        setActiveIdx(0);
      } else if (filteredSets.length > 0) {
        setActiveIdx((prev) => (prev + 1) % filteredSets.length);
      }
    } else if (ev.key === 'ArrowUp') {
      ev.preventDefault();
      if (dropdownOpen && filteredSets.length > 0) {
        setActiveIdx((prev) => (prev - 1 + filteredSets.length) % filteredSets.length);
      }
    } else if (ev.key === 'Enter') {
      if (dropdownOpen && filteredSets.length > 0) {
        ev.preventDefault();
        selectRuleset(filteredSets[activeIdx] || filteredSets[0]);
      } else {
        handleAddRule(ev);
      }
    } else if (ev.key === 'Escape') {
      setDropdownOpen(false);
    }
  };

  const moveLine = (idx: number, delta: -1 | 1) => {
    const target = idx + delta;
    if (target < 0 || target >= lines.length) return;
    setLines((prev) => {
      const next = [...prev];
      const tmp = next[idx];
      next[idx] = next[target];
      next[target] = tmp;
      return next;
    });
    setDirty(true);
  };

  const toggleLine = (idx: number) => {
    const parsed = parsedLines[idx];
    if (!parsed || !parsed.type) return;
    setLines((prev) => {
      const next = [...prev];
      const raw = next[idx];
      if (parsed.enabled) {
        next[idx] = `# ${raw.trimStart()}`;
      } else {
        next[idx] = raw.replace(/^(\s*)#\s?/, '$1');
      }
      return next;
    });
    setDirty(true);
  };

  const deleteLine = (idx: number) => {
    const parsed = parsedLines[idx];
    if (!parsed || !parsed.enabled) return;
    setLines((prev) => prev.filter((_, i) => i !== idx));
    setDirty(true);
  };

  const handleSave = async () => {
    setBusyAction('save');
    setActionOutput(null);
    setLoadError('');
    try {
      const res = await putRules(lines);
      setLines(Array.isArray(res?.lines) ? res.lines : lines);
      if (res?.path) setRulesPath(res.path);
      setDirty(false);
      setActionOutput({
        ok: true,
        text: `已保存 ${res?.lines?.length ?? lines.length} 行到 ${res?.path || 'custom_rules.conf'}（尚未热更新运行配置）`,
      });
    } catch (e) {
      if (e instanceof AuthError) {
        onAuthError();
      } else {
        setActionOutput({ ok: false, text: `保存失败：${e instanceof Error ? e.message : String(e)}` });
      }
    } finally {
      setBusyAction('');
    }
  };

  const handleSaveAndUpdate = async () => {
    setBusyAction('update');
    setActionOutput(null);
    setLoadError('');
    try {
      const saved = await putRules(lines);
      setLines(Array.isArray(saved?.lines) ? saved.lines : lines);
      if (saved?.path) setRulesPath(saved.path);
      setDirty(false);

      const res = await runUpdate();
      setActionOutput({
        ok: res.ok,
        text: `已保存并完成热更新 (${res.duration_ms}ms)\n${res.output || '配置已是最新或已完成热重载'}`,
      });
      onRefreshStatus();
    } catch (e) {
      if (e instanceof AuthError) {
        onAuthError();
      } else {
        setActionOutput({ ok: false, text: e instanceof Error ? e.message : String(e) });
      }
    } finally {
      setBusyAction('');
    }
  };

  const handleReloadFromDisk = () => {
    if (dirty && !confirm('当前有未保存的修改，确认放弃并重新加载？')) return;
    setActionOutput(null);
    loadRulesData();
  };

  const activeTypeMeta = RULE_TYPE_OPTIONS.find((o) => o.value === ruleType) || RULE_TYPE_OPTIONS[0];
  const selectOptions = outbound && !outboundOptions.includes(outbound)
    ? [outbound, ...outboundOptions]
    : outboundOptions;
  const updateDisabled = status !== null && !status.update_available;

  return (
    <div>
      {/* Top Add Rule Card */}
      <div class="card" style={{ marginBottom: 14 }}>
        <div class="card-title">
          <span>添加规则</span>
          <span class="muted" style={{ textTransform: 'none', fontWeight: 400, fontSize: 11 }}>
            {ruleType === 'RULE-SET'
              ? `规则集目录：${catalog.length} 项${catalogSource === 'fallback' ? '（内置静态目录）' : '（实时目录）'}`
              : '新规则追加至列表末尾，点击底部「保存」后落盘'}
          </span>
        </div>

        <form class="rule-form" onSubmit={handleAddRule}>
          <select
            class="select"
            value={ruleType}
            onChange={(e) => {
              const nextType = (e.target as HTMLSelectElement).value as RuleInputType;
              setRuleType(nextType);
              setSelectedSet(null);
              setDropdownOpen(false);
              setFormError('');
              setPrefillNotice('');
            }}
            aria-label="规则类型"
          >
            {RULE_TYPE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>{opt.label}</option>
            ))}
          </select>

          <div class="rule-value-wrap" ref={pickerRef}>
            <input
              ref={valueInputRef}
              class="input"
              type="text"
              placeholder={activeTypeMeta.placeholder}
              value={inputValue}
              onFocus={() => {
                if (ruleType === 'RULE-SET') {
                  setDropdownOpen(true);
                  setActiveIdx(0);
                }
              }}
              onInput={(e) => {
                const v = (e.target as HTMLInputElement).value;
                setInputValue(v);
                setFormError('');
                setPrefillNotice('');
                if (ruleType === 'RULE-SET') {
                  setSelectedSet(null);
                  setDropdownOpen(true);
                  setActiveIdx(0);
                }
              }}
              onKeyDown={handleRuleInputKeyDown}
              autocomplete="off"
              spellcheck={false}
            />

            {ruleType === 'RULE-SET' && dropdownOpen && (
              <div class="ruleset-dropdown" role="listbox">
                {filteredSets.length === 0 ? (
                  <div class="muted" style={{ padding: '10px 12px', fontSize: 12 }}>
                    无匹配规则集，可尝试输入 tag、别名或中文关键词（如 mi、ai、广告、cnip）
                  </div>
                ) : (
                  filteredSets.map((item, idx) => (
                    <button
                      key={item.tag}
                      type="button"
                      role="option"
                      aria-selected={idx === activeIdx}
                      class={`ruleset-option ${idx === activeIdx ? 'active' : ''}`}
                      onMouseEnter={() => setActiveIdx(idx)}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        selectRuleset(item);
                      }}
                    >
                      <span class="ruleset-opt-main">
                        <span class="mono" style={{ fontWeight: 600 }}>{item.tag}</span>
                        <span class="muted" style={{ fontSize: 12 }}>{item.label}</span>
                      </span>
                      <span class="ruleset-opt-meta">
                        <span class={`badge ${item.kind === 'ip' ? 'amber' : 'accent'}`}>
                          {item.kind.toUpperCase()}
                        </span>
                        <span class="badge">{item.category}</span>
                      </span>
                    </button>
                  ))
                )}
              </div>
            )}
          </div>

          <select
            class="select"
            value={outbound}
            onChange={(e) => setOutbound((e.target as HTMLSelectElement).value)}
            aria-label="目标策略组"
            style={{ minWidth: 160 }}
          >
            {selectOptions.map((name) => (
              <option key={name} value={name}>{name}</option>
            ))}
          </select>

          <button type="submit" class="btn primary">添加</button>
        </form>

        {selectedSet && ruleType === 'RULE-SET' && (
          <div class="muted" style={{ fontSize: 12, marginTop: 8, display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <span>已选规则集：</span>
            <span class="mono" style={{ color: 'var(--text)', fontWeight: 600 }}>{selectedSet.tag}</span>
            <span>{selectedSet.label}</span>
            <span class={`badge ${selectedSet.kind === 'ip' ? 'amber' : 'accent'}`}>
              {selectedSet.kind.toUpperCase()}
            </span>
            <span class="badge">{selectedSet.category}</span>
          </div>
        )}

        {prefillNotice && (
          <div class="text-accent" style={{ fontSize: 12, marginTop: 8 }}>{prefillNotice}</div>
        )}

        {formError && (
          <div class="text-red" style={{ fontSize: 12, marginTop: 8 }}>{formError}</div>
        )}
      </div>

      {/* Load error banner */}
      {loadError && (
        <div class="card" style={{ borderColor: 'var(--red)', marginBottom: 12, color: 'var(--red)' }}>
          加载自定义规则失败：{loadError}
        </div>
      )}

      {/* Rules list toolbar */}
      <div class="toolbar">
        <div class="toolbar-group">
          <span class="badge mono">启用 {enabledCount} / 规则 {ruleCount} / 共 {lines.length} 行</span>
          {rulesPath && <span class="muted mono" style={{ fontSize: 12 }}>{rulesPath}</span>}
          {dirty && <span class="badge amber">未保存更改</span>}
        </div>
        <div class="toolbar-group">
          <button class="btn sm" disabled={loading || busyAction !== ''} onClick={handleReloadFromDisk}>
            重新加载
          </button>
        </div>
      </div>

      {/* Rules Table */}
      <div class="table-wrap" style={{ marginBottom: 14 }}>
        <table>
          <thead>
            <tr>
              <th style={{ width: 52 }}>行</th>
              <th style={{ width: 62 }}>启用</th>
              <th style={{ width: 150 }}>类型</th>
              <th>匹配值</th>
              <th style={{ width: 170 }}>目标策略</th>
              <th class="num" style={{ width: 148 }}>操作</th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr>
                <td colSpan={6} class="muted" style={{ textAlign: 'center', padding: 24 }}>
                  加载自定义规则中...
                </td>
              </tr>
            ) : parsedLines.length === 0 ? (
              <tr>
                <td colSpan={6} class="muted" style={{ textAlign: 'center', padding: 28 }}>
                  暂无自定义规则。请在上方添加规则，或从「连接」页点击「+ 规则」快捷导入。
                </td>
              </tr>
            ) : (
              parsedLines.map((row, idx) => {
                const isRule = row.type !== '';
                const matchedSet =
                  isRule && (row.type === 'RULE-SET' || row.type === 'GEOSITE' || row.type === 'GEOIP')
                    ? catalogByTag.get(row.value.toLowerCase())
                    : undefined;

                if (!isRule) {
                  return (
                    <tr key={`${idx}-${row.raw}`} class="rule-row-dim">
                      <td class="mono" style={{ fontSize: 11 }}>{idx + 1}</td>
                      <td>—</td>
                      <td colSpan={3} class="mono" style={{ fontSize: 12, wordBreak: 'break-all' }}>
                        {row.raw.trim() === '' ? '(空行)' : row.raw}
                      </td>
                      <td class="num">
                        <span class="muted" style={{ fontSize: 11 }}>注释/保留行</span>
                      </td>
                    </tr>
                  );
                }

                return (
                  <tr key={`${idx}-${row.raw}`} class={row.enabled ? '' : 'rule-row-dim'}>
                    <td class="mono muted" style={{ fontSize: 11 }}>{idx + 1}</td>
                    <td>
                      <label
                        class="switch sm"
                        onClick={() => toggleLine(idx)}
                        title={row.enabled ? '点击注释禁用该规则' : '点击取消注释启用该规则'}
                      >
                        <span class={`switch-track ${row.enabled ? 'on' : ''}`}>
                          <span class="switch-thumb" />
                        </span>
                      </label>
                    </td>
                    <td>
                      <span class={`badge mono ${row.type === 'RULE-SET' ? 'accent' : ''}`}>{row.type}</span>
                    </td>
                    <td class="mono" style={{ fontSize: 12.5, wordBreak: 'break-all' }}>
                      <span>{row.value}</span>
                      {matchedSet && (
                        <span class="muted" style={{ fontFamily: 'var(--font-sans)', fontSize: 11, marginLeft: 8 }}>
                          {matchedSet.label}
                        </span>
                      )}
                    </td>
                    <td>
                      <span class={outboundBadgeClass(row.outbound)}>{row.outbound}</span>
                    </td>
                    <td class="num">
                      <div class="rule-actions">
                        <button
                          type="button"
                          class="btn xs"
                          disabled={idx === 0}
                          onClick={() => moveLine(idx, -1)}
                          title="上移"
                        >
                          ↑
                        </button>
                        <button
                          type="button"
                          class="btn xs"
                          disabled={idx === parsedLines.length - 1}
                          onClick={() => moveLine(idx, 1)}
                          title="下移"
                        >
                          ↓
                        </button>
                        {row.enabled ? (
                          <button
                            type="button"
                            class="btn xs danger"
                            onClick={() => deleteLine(idx)}
                            title="删除该规则"
                          >
                            删除
                          </button>
                        ) : (
                          <span class="muted" style={{ fontSize: 11, padding: '0 4px' }}>已禁用</span>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {/* Bottom Save & Hot Reload Card */}
      <div class="card">
        <div class="toolbar" style={{ marginBottom: 0 }}>
          <div class="toolbar-group">
            <span class="muted" style={{ fontSize: 12 }}>
              「保存」仅写入 custom_rules.conf；「保存并热更新」会重新生成配置并热重载内核。
            </span>
          </div>
          <div class="toolbar-group">
            <button
              type="button"
              class="btn"
              disabled={loading || busyAction !== ''}
              onClick={handleSave}
            >
              {busyAction === 'save' ? '保存中...' : '保存'}
            </button>
            <button
              type="button"
              class="btn primary"
              disabled={loading || busyAction !== '' || updateDisabled}
              onClick={handleSaveAndUpdate}
              title={updateDisabled ? '未配置 update_script' : '保存规则并调用 /api/system/update 重新生成配置并热更新'}
            >
              {busyAction === 'update' ? '保存并更新中...' : '保存并热更新'}
            </button>
          </div>
        </div>

        {actionOutput && (
          <pre
            class="output-pre"
            style={{ borderColor: actionOutput.ok ? 'var(--green)' : 'var(--red)' }}
          >
            {actionOutput.text}
          </pre>
        )}
      </div>
    </div>
  );
}
