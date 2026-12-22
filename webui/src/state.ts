// State shared between pages. Pages come and go; this stays.
import { apiFetch, type DeviceRecord, type PendingRule, type ProxyInfo, type SystemStatus } from './api';
import { type Device, indexDevices } from './lib/devices';
import { poll, stream, whileVisible } from './lib/live';
import { createStore } from './lib/store';

export const status = createStore<SystemStatus | null>(null);
/** Why the core cannot be reached, or null while it can. */
export const offline = createStore<string | null>(null);
export const proxies = createStore<Record<string, ProxyInfo> | null>(null);
/** Devices by address, IPv4 and IPv6. */
export const devices = createStore<ReadonlyMap<string, Device>>(new Map());
export const pendingRule = createStore<PendingRule | null>(null);

export interface Toast {
  id: number;
  text: string;
  bad: boolean;
}
export const toast = createStore<Toast | null>(null);
let toastSeq = 0;
export function notify(text: string, bad = false): void {
  toast.set({ id: ++toastSeq, text, bad });
}
export const reason = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export async function refreshStatus(): Promise<void> {
  try {
    status.set(await apiFetch<SystemStatus>('/api/system/status'));
    offline.set(null);
  } catch {
    // The regular poll reports problems.
  }
}

export async function refreshProxies(): Promise<void> {
  const res = await apiFetch<{ proxies?: Record<string, ProxyInfo> }>('/proxies');
  proxies.set(res?.proxies || {});
}

export function startStatus(): () => void {
  const stops = [
    poll<SystemStatus>(
      '/api/system/status',
      5000,
      (s) => {
        status.set(s);
        offline.set(null);
      },
      (e) => offline.set(e.message)
    ),
    poll<{ devices: DeviceRecord[] }>('/api/system/devices', 60000, (res) => {
      devices.set(indexDevices(res.devices || []));
    }),
  ];
  return () => stops.forEach((stop) => stop());
}

export function deviceName(names: ReadonlyMap<string, DeviceRecord>, ip: string): string {
  return names.get(ip)?.name || ip || '未知设备';
}

export interface SpeedSample {
  at: number;
  up: number;
  down: number;
}
export const SPEED_WINDOW = 120;
/** The last two minutes of throughput. Survives switching pages. */
export const speed = createStore<SpeedSample[]>([]);

export function startSpeed(): () => void {
  return whileVisible(() => {
    // A gap is a gap: samples from before it would otherwise be joined by a made-up line.
    const last = speed.get().at(-1);
    if (last && performance.now() - last.at > 5000) speed.set([]);
    return stream<{ up?: number; down?: number }>('/traffic', {}, (d) => {
      const next = [...speed.get(), { at: performance.now(), up: d.up || 0, down: d.down || 0 }];
      speed.set(next.slice(-SPEED_WINDOW - 4));
    });
  });
}

export async function setMode(mode: string): Promise<void> {
  try {
    await apiFetch('/configs', { method: 'PATCH', body: JSON.stringify({ mode }) });
    notify(`已切换到${modeLabel(mode)}模式`);
  } catch (e) {
    notify(`切换模式失败：${reason(e)}`, true);
  }
  await refreshStatus();
}

const MODE_LABELS: Record<string, string> = { rule: '规则', global: '全局', direct: '直连' };
export const modeLabel = (mode: string): string => MODE_LABELS[mode.toLowerCase()] || mode;

export async function selectNode(group: string, name: string): Promise<void> {
  try {
    await apiFetch(`/proxies/${encodeURIComponent(group)}`, { method: 'PUT', body: JSON.stringify({ name }) });
    notify(`${group} 已切换到 ${name}`);
  } catch (e) {
    notify(`切换节点失败：${reason(e)}`, true);
  }
  await refreshProxies().catch(() => {});
}

/** Output of the last long-running action, so it can be read after the fact. */
export const report = createStore<{ ok: boolean; text: string } | null>(null);
export const busy = createStore<'' | 'update' | 'reload' | 'save'>('');

export async function updateSubscription(before?: () => Promise<string>): Promise<void> {
  if (busy.get()) return;
  busy.set('update');
  report.set(null);
  try {
    const saved = before ? `${await before()}\n` : '';
    const res = await apiFetch<{ ok: boolean; output: string; duration_ms: number }>('/api/system/update', {
      method: 'POST',
    });
    const seconds = (res.duration_ms / 1000).toFixed(1);
    report.set({ ok: res.ok, text: `${saved}更新完成，用时 ${seconds} 秒\n${res.output || '配置已是最新。'}` });
    notify(res.ok ? '订阅已更新' : '更新没有成功，详情见输出', !res.ok);
  } catch (e) {
    report.set({ ok: false, text: reason(e) });
    notify('更新没有成功，详情见输出', true);
  } finally {
    busy.set('');
    refreshStatus();
  }
}

export async function reloadCore(): Promise<void> {
  if (busy.get()) return;
  busy.set('reload');
  report.set(null);
  try {
    await apiFetch('/api/system/reload', { method: 'POST' });
    report.set({ ok: true, text: '已发送重载信号，配置校验通过后自动切换。' });
    notify('已发送重载信号');
    setTimeout(refreshStatus, 1500);
  } catch (e) {
    report.set({ ok: false, text: reason(e) });
    notify(`重载失败：${reason(e)}`, true);
  } finally {
    busy.set('');
  }
}

export async function setRecording(enabled: boolean): Promise<void> {
  try {
    await apiFetch('/api/stats/config', { method: 'PUT', body: JSON.stringify({ enabled }) });
    notify(enabled ? '已开始记录流量' : '已暂停记录流量');
  } catch (e) {
    notify(`修改失败：${reason(e)}`, true);
  }
  await refreshStatus();
}
