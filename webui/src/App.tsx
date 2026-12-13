import { useEffect, useState, useCallback, useRef } from 'preact/hooks';
import { apiFetch, AuthError, getSecret, PendingRule, setSecret, SystemStatus } from './api';
import { OverviewTab } from './components/OverviewTab';
import { ProxiesTab } from './components/ProxiesTab';
import { ConnectionsTab } from './components/ConnectionsTab';
import { RulesTab } from './components/RulesTab';
import { StatsTab } from './components/StatsTab';
import { SystemTab } from './components/SystemTab';

type TabKey = 'overview' | 'proxies' | 'connections' | 'rules' | 'stats' | 'system';

const TABS: Array<{ key: TabKey; label: string }> = [
  { key: 'overview', label: '概览' },
  { key: 'proxies', label: '节点' },
  { key: 'connections', label: '连接' },
  { key: 'rules', label: '规则' },
  { key: 'stats', label: '流量统计' },
  { key: 'system', label: '日志与系统' },
];

export function App() {
  const [tab, setTab] = useState<TabKey>('overview');
  const [theme, setTheme] = useState<'dark' | 'light'>(() => (localStorage.getItem('mi_theme') === 'light' ? 'light' : 'dark'));
  const [needAuth, setNeedAuth] = useState(false);
  const [showSecretModal, setShowSecretModal] = useState(false);
  const [secretInput, setSecretInput] = useState(getSecret());
  const [status, setStatus] = useState<SystemStatus | null>(null);
  const [online, setOnline] = useState(true);
  const [errMsg, setErrMsg] = useState('');
  const [pendingRule, setPendingRule] = useState<PendingRule | null>(null);
  const pendingNonceRef = useRef(0);

  const handleQuickAddRule = useCallback((host: string, outbound: string) => {
    setPendingRule({
      type: 'DOMAIN-SUFFIX',
      value: host,
      outbound: outbound || '🚀 节点选择',
      nonce: ++pendingNonceRef.current,
    });
    setTab('rules');
  }, []);

  const handleConsumePendingRule = useCallback(() => {
    setPendingRule(null);
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem('mi_theme', theme);
  }, [theme]);

  const fetchStatus = useCallback(async () => {
    try {
      const s = await apiFetch<SystemStatus>('/api/system/status');
      setStatus(s);
      setOnline(true);
      setNeedAuth(false);
      setErrMsg('');
    } catch (e) {
      if (e instanceof AuthError) {
        setNeedAuth(true);
      } else {
        setOnline(false);
        setErrMsg(e instanceof Error ? e.message : String(e));
      }
    }
  }, []);

  useEffect(() => {
    fetchStatus();
    const timer = setInterval(fetchStatus, 5000);
    return () => clearInterval(timer);
  }, [fetchStatus]);

  const handleModeChange = async (mode: string) => {
    try {
      await apiFetch('/configs', { method: 'PATCH', body: JSON.stringify({ mode }) });
      fetchStatus();
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : String(e));
    }
  };

  const handleSaveSecret = (e: Event) => {
    e.preventDefault();
    setSecret(secretInput.trim());
    setShowSecretModal(false);
    setNeedAuth(false);
    fetchStatus();
  };

  if (needAuth || showSecretModal) {
    return (
      <div class="auth-box">
        <h3 style={{ margin: '0 0 6px' }}>mi-singbox 认证</h3>
        <p class="muted" style={{ margin: '0 0 14px', fontSize: 13 }}>
          请输入 Clash API Secret（与配置文件中的 secret 一致）：
        </p>
        <form onSubmit={handleSaveSecret}>
          <input
            type="password"
            class="input"
            style={{ width: '100%', marginBottom: 12 }}
            placeholder="Secret（留空表示无密码）"
            value={secretInput}
            onInput={(e) => setSecretInput((e.target as HTMLInputElement).value)}
            autoFocus
          />
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
            {!needAuth && (
              <button type="button" class="btn" onClick={() => setShowSecretModal(false)}>取消</button>
            )}
            <button type="submit" class="btn primary">连接</button>
          </div>
        </form>
      </div>
    );
  }

  const modeList = status?.mode_list?.length ? status.mode_list : ['Rule', 'Global', 'Direct'];
  const currentMode = status?.mode || 'Rule';

  return (
    <div class="app-shell">
      <header class="topbar">
        <div class="brand">
          <span class={`dot ${online ? '' : 'off'}`} />
          <span>mi-singbox</span>
          {status && <span class="badge accent mono">{status.version}</span>}
        </div>
        <div class="topbar-right">
          <div class="segmented" title="路由模式">
            {modeList.map((m) => (
              <button
                key={m}
                class={currentMode.toLowerCase() === m.toLowerCase() ? 'active' : ''}
                onClick={() => handleModeChange(m)}
              >
                {m}
              </button>
            ))}
          </div>
          <button
            class="btn sm"
            onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
            title="切换深/浅色主题"
          >
            {theme === 'dark' ? '浅色' : '深色'}
          </button>
          <button class="btn sm" onClick={() => setShowSecretModal(true)} title="设置 API Secret">
            密钥
          </button>
        </div>
      </header>

      {errMsg && (
        <div class="card" style={{ borderColor: 'var(--red)', marginBottom: 12, color: 'var(--red)' }}>
          连接异常：{errMsg}
        </div>
      )}

      <nav class="tabs">
        {TABS.map((t) => (
          <button key={t.key} class={tab === t.key ? 'active' : ''} onClick={() => setTab(t.key)}>
            {t.label}
          </button>
        ))}
      </nav>

      <main>
        {tab === 'overview' && <OverviewTab status={status} onRefreshStatus={fetchStatus} onAuthError={() => setNeedAuth(true)} />}
        {tab === 'proxies' && <ProxiesTab onAuthError={() => setNeedAuth(true)} />}
        {tab === 'connections' && (
          <ConnectionsTab onAuthError={() => setNeedAuth(true)} onQuickAddRule={handleQuickAddRule} />
        )}
        {tab === 'rules' && (
          <RulesTab
            status={status}
            onRefreshStatus={fetchStatus}
            onAuthError={() => setNeedAuth(true)}
            pendingRule={pendingRule}
            onConsumePendingRule={handleConsumePendingRule}
          />
        )}
        {tab === 'stats' && <StatsTab onRefreshStatus={fetchStatus} onAuthError={() => setNeedAuth(true)} />}
        {tab === 'system' && <SystemTab status={status} onAuthError={() => setNeedAuth(true)} />}
      </main>
    </div>
  );
}
