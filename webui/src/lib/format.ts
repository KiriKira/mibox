const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];

/** Splits a byte count so the number and its unit can be set in different sizes. */
export function splitBytes(bytes: number): [value: string, unit: string] {
  let n = bytes > 0 ? bytes : 0;
  let i = 0;
  while (n >= 1000 && i < UNITS.length - 1) {
    n /= 1024;
    i++;
  }
  if (i === 0) return [String(Math.round(n)), UNITS[0]];
  return [n >= 100 ? n.toFixed(0) : n >= 10 ? n.toFixed(1) : n.toFixed(2), UNITS[i]];
}

export const formatBytes = (bytes: number): string => splitBytes(bytes).join(' ');

export const formatSpeed = (bps: number): string => `${formatBytes(bps)}/s`;

const count = new Intl.NumberFormat('zh-CN');
export const formatCount = (n: number): string => count.format(n);

export function formatDuration(sec: number): string {
  if (!(sec > 0)) return '0 秒';
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  if (d > 0) return `${d} 天 ${h} 小时`;
  if (h > 0) return `${h} 小时 ${m} 分`;
  if (m > 0) return `${m} 分 ${s} 秒`;
  return `${s} 秒`;
}

const pad = (n: number) => String(n).padStart(2, '0');

/** Age of a connection as a clock: 4:07, 1:02:33. */
export function formatAge(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h > 0 ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
}

export const formatClock = (d: Date): string => `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

export function formatAgo(unixSec: number, nowMs = Date.now()): string {
  if (!unixSec) return '无记录';
  const diff = Math.max(0, Math.floor(nowMs / 1000) - unixSec);
  if (diff < 60) return `${diff} 秒前`;
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
  const d = new Date(unixSec * 1000);
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
