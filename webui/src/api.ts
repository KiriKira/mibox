export interface ProxyInfo {
  name: string;
  type: string;
  udp?: boolean;
  now?: string;
  all?: string[];
  history?: Array<{ time: string; delay: number }>;
}

export interface ConnectionItem {
  id: string;
  metadata: {
    network: string;
    type: string;
    sourceIP: string;
    destinationIP: string;
    sourcePort: string;
    destinationPort: string;
    host: string;
    processPath?: string;
  };
  upload: number;
  download: number;
  start: string;
  chains: string[];
  rule: string;
}

export interface ConnectionsSnapshot {
  downloadTotal: number;
  uploadTotal: number;
  memory: number;
  connections: ConnectionItem[];
}

export interface DailyPoint {
  date: string;
  upload: number;
  download: number;
  proxied_upload: number;
  proxied_download: number;
  direct_upload: number;
  direct_download: number;
  connections: number;
}

export interface StatsSummary {
  enabled: boolean;
  range: string;
  upload: number;
  download: number;
  proxied_upload: number;
  proxied_download: number;
  direct_upload: number;
  direct_download: number;
  connections: number;
  active_connections: number;
  node_count: number;
  target_count: number;
  proxied_targets: number;
  client_count: number;
  daily: DailyPoint[];
}

export interface NodeRecord {
  tag: string;
  type: string;
  proxied: boolean;
  upload: number;
  download: number;
  connections: number;
  last_seen: number;
}

export interface TargetRecord {
  target: string;
  is_domain: boolean;
  proxied: boolean;
  upload: number;
  download: number;
  connections: number;
  last_node: string;
  last_seen: number;
}

export interface ClientRecord {
  ip: string;
  upload: number;
  download: number;
  proxied_upload: number;
  proxied_download: number;
  connections: number;
  last_seen: number;
}

export interface SystemStatus {
  version: string;
  variant: string;
  go_version: string;
  arch: string;
  tags: string;
  uptime_seconds: number;
  memory_inuse: number;
  memory_sys: number;
  goroutines: number;
  active_connections: number;
  mode: string;
  mode_list: string[];
  stats_enabled: boolean;
  stats_last_flush: string;
  config_mtime: number;
  update_available: boolean;
  bypass_macs: string[];
  bypass_ips: string[];
}

export interface ParsedRuleLine {
  lineNo: number;
  raw: string;
  enabled: boolean;
  type: string;
  value: string;
  outbound: string;
}

export interface RulesResponse {
  path: string;
  lines: string[];
  rules: ParsedRuleLine[];
}

export interface RulesetCatalogItem {
  tag: string;
  aliases: string[];
  source: string;
  path: string;
  localFile: string;
  kind: 'domain' | 'ip';
  category: string;
  label: string;
  builtin: boolean;
}

export interface RulesetsResponse {
  sets: RulesetCatalogItem[];
}

export interface SystemUpdateResponse {
  ok: boolean;
  output: string;
  duration_ms: number;
  error?: string;
}

export type RuleInputType =
  | 'RULE-SET'
  | 'DOMAIN-SUFFIX'
  | 'DOMAIN'
  | 'DOMAIN-KEYWORD'
  | 'WILDCARD'
  | 'IP-CIDR';

export interface PendingRule {
  type: RuleInputType;
  value: string;
  outbound: string;
  nonce: number;
}

const SECRET_KEY = 'mi_singbox_secret';

export function getSecret(): string {
  const urlSecret = new URLSearchParams(window.location.search).get('secret');
  if (urlSecret !== null) {
    localStorage.setItem(SECRET_KEY, urlSecret);
    return urlSecret;
  }
  return localStorage.getItem(SECRET_KEY) || '';
}

export function setSecret(secret: string): void {
  localStorage.setItem(SECRET_KEY, secret);
}

export function apiBase(): string {
  // Served at /ui/ on the controller host:port, so API root is origin
  return window.location.origin;
}

export class AuthError extends Error {
  constructor() {
    super('Unauthorized');
    this.name = 'AuthError';
  }
}

export async function apiFetch<T = unknown>(path: string, init: RequestInit = {}): Promise<T> {
  const secret = getSecret();
  const headers = new Headers(init.headers || {});
  if (secret) {
    headers.set('Authorization', `Bearer ${secret}`);
  }
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const res = await fetch(`${apiBase()}${path}`, { ...init, headers });
  if (res.status === 401) {
    throw new AuthError();
  }
  if (res.status === 204) {
    return undefined as T;
  }
  const text = await res.text();
  if (!res.ok) {
    let msg = text || `HTTP ${res.status}`;
    try {
      const parsed = JSON.parse(text);
      msg = parsed.error || parsed.message || msg;
      if (parsed.output) {
        msg = `${msg}\n${parsed.output}`;
      }
    } catch {
      // keep raw text
    }
    throw new Error(msg);
  }
  return text ? (JSON.parse(text) as T) : (undefined as T);
}

export function getRules(): Promise<RulesResponse> {
  return apiFetch<RulesResponse>('/api/system/rules');
}

export function putRules(lines: string[]): Promise<RulesResponse> {
  return apiFetch<RulesResponse>('/api/system/rules', {
    method: 'PUT',
    body: JSON.stringify({ lines }),
  });
}

export function getRulesets(): Promise<RulesetsResponse> {
  return apiFetch<RulesetsResponse>('/api/system/rulesets');
}

export function runUpdate(): Promise<SystemUpdateResponse> {
  return apiFetch<SystemUpdateResponse>('/api/system/update', {
    method: 'POST',
  });
}

export async function getProxies(): Promise<Record<string, ProxyInfo>> {
  const res = await apiFetch<{ proxies?: Record<string, ProxyInfo> }>('/proxies');
  return res?.proxies || {};
}

export function wsUrl(path: string, params: Record<string, string> = {}): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const u = new URL(`${proto}//${window.location.host}${path}`);
  const secret = getSecret();
  if (secret) u.searchParams.set('token', secret);
  for (const [k, v] of Object.entries(params)) {
    u.searchParams.set(k, v);
  }
  return u.toString();
}

export function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let n = bytes;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n >= 100 ? n.toFixed(0) : n >= 10 ? n.toFixed(1) : n.toFixed(2)} ${units[i]}`;
}

export function formatSpeed(bps: number): string {
  return `${formatBytes(bps)}/s`;
}

export function formatUptime(sec: number): string {
  if (!sec || sec < 0) return '0s';
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  if (d > 0) return `${d}天 ${h}小时`;
  if (h > 0) return `${h}小时 ${m}分`;
  if (m > 0) return `${m}分 ${s}秒`;
  return `${s}秒`;
}

export function formatRelativeTime(unixSec: number): string {
  if (!unixSec) return '-';
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - unixSec);
  if (diff < 60) return `${diff}秒前`;
  if (diff < 3600) return `${Math.floor(diff / 60)}分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}小时前`;
  const d = new Date(unixSec * 1000);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}
