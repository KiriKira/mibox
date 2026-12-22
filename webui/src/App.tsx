import { useEffect, useState } from 'preact/hooks';
import { authNeeded, getSecret, setSecret } from './api';
import { useLive } from './lib/live';
import { useStore } from './lib/store';
import { Connections } from './pages/Connections';
import { Overview } from './pages/Overview';
import { Proxies } from './pages/Proxies';
import { Rules } from './pages/Rules';
import { Stats } from './pages/Stats';
import { System } from './pages/System';
import { hrefOf, PAGES, route } from './route';
import { modeLabel, offline, refreshStatus, setMode, startStatus, status } from './state';
import { cycleTheme, THEME_LABELS, themeChoice } from './theme';
import { ConfirmHost, Dialog, Segmented, ToastHost } from './ui/controls';
import { Icon } from './ui/icons';
import { Palette } from './ui/Palette';

function SecretDialog(props: { open: boolean; required: boolean; onClose: () => void; onSaved: () => void }) {
  const [value, setValue] = useState(getSecret());
  const submit = (ev: Event) => {
    ev.preventDefault();
    setSecret(value.trim());
    props.onSaved();
  };
  return (
    <Dialog open={props.open} label="访问密钥" dismissable={!props.required} onClose={props.onClose}>
      <form onSubmit={submit}>
        <h2>{props.required ? '需要访问密钥' : '访问密钥'}</h2>
        <p>填写配置文件里 clash_api 的 secret。没有设置就留空。</p>
        <input
          type="password"
          class="input"
          autofocus
          autocomplete="current-password"
          aria-label="访问密钥"
          value={value}
          onInput={(e) => setValue(e.currentTarget.value)}
        />
        <div class="dialog-actions">
          {!props.required && <button type="button" class="btn" onClick={props.onClose}>取消</button>}
          <button type="submit" class="btn primary">保存并连接</button>
        </div>
      </form>
    </Dialog>
  );
}

function ModeSwitch() {
  const s = useStore(status);
  const modes = s?.mode_list?.length ? s.mode_list : ['Rule', 'Global', 'Direct'];
  const current = modes.find((m) => m.toLowerCase() === (s?.mode || 'Rule').toLowerCase()) ?? modes[0];
  return (
    <Segmented
      name="mode"
      label="代理模式"
      value={current}
      options={modes.map((m) => ({ value: m, label: modeLabel(m) }))}
      onChange={setMode}
    />
  );
}

export function App() {
  const { page, query } = useStore(route);
  const s = useStore(status);
  const problem = useStore(offline);
  const refused = useStore(authNeeded);
  const choice = useStore(themeChoice);
  const [askSecret, setAskSecret] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [session, setSession] = useState(0);

  useLive(() => (refused ? undefined : startStatus()), [refused, session]);

  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'k') {
        ev.preventDefault();
        setPaletteOpen((open) => !open);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    const label = PAGES.find((p) => p.key === page)!.label;
    document.title = page === 'overview' ? 'mi-singbox' : `${label} - mi-singbox`;
  }, [page]);

  const nav = (
    <nav class="nav" aria-label="页面">
      {PAGES.map((p) => (
        <a key={p.key} href={hrefOf(p.key)} aria-current={p.key === page ? 'page' : undefined}>
          <Icon name={p.key} size={20} />
          <span>{p.label}</span>
        </a>
      ))}
    </nav>
  );

  return (
    <>
      <header class="topbar">
        <div class="wrap topbar-in">
          <a class="brand" href={hrefOf('overview')} title={s ? `内核 ${s.version}` : undefined}>
            <span class={`brand-dot ${problem ? 'is-off' : s ? 'is-on' : ''}`} />
            <span>mi-singbox</span>
            <span class="sr-only">{problem ? '，内核离线' : s ? '，内核在线' : ''}</span>
          </a>
          {nav}
          <div class="topbar-tools">
            <button type="button" class="btn find" onClick={() => setPaletteOpen(true)} aria-label="快速操作">
              <Icon name="search" size={16} />
              <span>快速操作</span>
              <kbd>{/Mac|iP/.test(navigator.platform) ? '⌘K' : 'Ctrl K'}</kbd>
            </button>
            <ModeSwitch />
            <button type="button" class="btn icon-only quiet" onClick={cycleTheme} title={`主题：${THEME_LABELS[choice]}`} aria-label={`主题：${THEME_LABELS[choice]}，点击切换`}>
              <Icon name={choice} />
            </button>
            <button type="button" class="btn icon-only quiet" onClick={() => setAskSecret(true)} title="访问密钥" aria-label="访问密钥">
              <Icon name="key" />
            </button>
          </div>
        </div>
      </header>

      {problem && (
        <div class="wrap">
          <p class="banner bad" role="alert">连不上内核，正在重试。{problem !== 'Failed to fetch' && `（${problem}）`}</p>
        </div>
      )}

      <main key={session}>
        {refused ? null : page === 'overview' ? <Overview />
          : page === 'proxies' ? <Proxies />
          : page === 'connections' ? <Connections query={query} />
          : page === 'rules' ? <Rules />
          : page === 'stats' ? <Stats />
          : <System />}
      </main>

      <Palette open={paletteOpen} onClose={() => setPaletteOpen(false)} />
      <SecretDialog
        open={refused || askSecret}
        required={refused}
        onClose={() => setAskSecret(false)}
        onSaved={() => {
          setAskSecret(false);
          authNeeded.set(false);
          setSession((n) => n + 1);
          refreshStatus();
        }}
      />
      <ConfirmHost />
      <ToastHost />
    </>
  );
}
