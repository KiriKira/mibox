import { createStore } from './lib/store';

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

export interface Dashboard {
  summary: StatsSummary;
  nodes: NodeRecord[];
  targets: TargetRecord[];
  targets_total: number;
  clients: ClientRecord[];
}

export interface DeviceRecord {
  ip: string;
  mac: string;
  name: string;
}

const SECRET_KEY = 'mi_singbox_secret';

function readSecret(): string {
  const url = new URL(window.location.href);
  const fromUrl = url.searchParams.get('secret');
  if (fromUrl === null) return localStorage.getItem(SECRET_KEY) || '';
  localStorage.setItem(SECRET_KEY, fromUrl);
  // Remembered now, so it no longer has to sit in the address bar and history.
  url.searchParams.delete('secret');
  history.replaceState(null, '', url);
  return fromUrl;
}

let secret = readSecret();

export const getSecret = (): string => secret;

export function setSecret(next: string): void {
  secret = next;
  localStorage.setItem(SECRET_KEY, next);
}

/** True once the core has refused our secret; the app then asks for a new one. */
export const authNeeded = createStore(false);

export function apiBase(): string {
  // The core serves this page at /ui/, so its API lives on the same origin.
  return window.location.origin;
}

export class AuthError extends Error {
  constructor() {
    super('Unauthorized');
    this.name = 'AuthError';
  }
}

export async function apiFetch<T = unknown>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers || {});
  if (secret) {
    headers.set('Authorization', `Bearer ${secret}`);
  }
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const res = await fetch(`${apiBase()}${path}`, { ...init, headers });
  if (res.status === 401) {
    authNeeded.set(true);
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
  if (secret) u.searchParams.set('token', secret);
  for (const [k, v] of Object.entries(params)) {
    u.searchParams.set(k, v);
  }
  return u.toString();
}

