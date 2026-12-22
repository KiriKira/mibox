import type { ConnectionItem, ConnectionsSnapshot, DeviceRecord } from '../api';

export interface ConnRow {
  id: string;
  host: string;
  port: string;
  /** The sniffed or resolved name without fallback to the IP; '' if there is none. */
  domain: string;
  network: string;
  ip: string;
  device: string;
  chains: string[];
  leaf: string;
  proxied: boolean;
  rule: string;
  up: number;
  down: number;
  upRate: number;
  downRate: number;
  startedAt: number;
  closed: boolean;
  /** Lower-case text the search looks through: the connection itself, then with its device. */
  source: string;
  text: string;
}

/** Turns snapshots into rows, reusing what does not change during a connection's life. */
export class ConnTable {
  private rows = new Map<string, ConnRow>();
  private time = 0;

  push(snap: ConnectionsSnapshot, names: ReadonlyMap<string, DeviceRecord>, now: number): ConnRow[] {
    const seconds = this.time ? (now - this.time) / 1000 : 0;
    const next = new Map<string, ConnRow>();
    for (const c of snap.connections || []) {
      const prev = this.rows.get(c.id);
      const rate = (current: number, before: number) =>
        prev && seconds > 0 ? Math.max(0, current - before) / seconds : 0;
      const base = prev ?? describe(c);
      const known = names.get(base.ip);
      const device = known?.name || base.ip;
      next.set(c.id, {
        ...base,
        device,
        text: known ? `${base.source} ${known.name.toLowerCase()} ${known.mac}` : base.source,
        up: c.upload,
        down: c.download,
        upRate: rate(c.upload, prev?.up ?? 0),
        downRate: rate(c.download, prev?.down ?? 0),
      });
    }
    this.rows = next;
    this.time = now;
    return [...next.values()];
  }
}

function describe(c: ConnectionItem): ConnRow {
  const m = c.metadata;
  const chains = c.chains || [];
  const domain = (m.host || '').trim();
  const host = domain || m.destinationIP || '';
  const leaf = chains[0] || '';
  const source =
    `${host}:${m.destinationPort} ${m.destinationIP} ${m.sourceIP} ${chains.join(' ')} ${c.rule} ${m.network}`.toLowerCase();
  return {
    id: c.id,
    host,
    port: m.destinationPort,
    domain,
    network: m.network,
    ip: m.sourceIP || '',
    device: m.sourceIP || '',
    chains,
    leaf,
    proxied: leaf !== '' && leaf !== 'DIRECT' && leaf !== 'REJECT',
    rule: c.rule || '',
    up: 0,
    down: 0,
    upRate: 0,
    downRate: 0,
    startedAt: Date.parse(c.start) || 0,
    closed: false,
    source,
    text: source,
  };
}

export type SortKey = 'time' | 'speed' | 'download' | 'upload';
export type Scope = 'all' | 'proxied' | 'direct';

const COMPARE: Record<SortKey, (a: ConnRow, b: ConnRow) => number> = {
  time: (a, b) => b.startedAt - a.startedAt,
  speed: (a, b) => b.upRate + b.downRate - (a.upRate + a.downRate) || b.startedAt - a.startedAt,
  download: (a, b) => b.down - a.down,
  upload: (a, b) => b.up - a.up,
};

export function selectRows(rows: ConnRow[], query: string, scope: Scope, sort: SortKey): ConnRow[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const found = rows.filter(
    (r) => (scope === 'all' || r.proxied === (scope === 'proxied')) && words.every((w) => r.text.includes(w))
  );
  return found.sort((a, b) => COMPARE[sort](a, b) || (a.id < b.id ? -1 : 1));
}

/**
 * Updates the numbers of rows already on screen without moving any of them. Connections
 * that ended stay in place, marked as closed, so a click never lands on a neighbour.
 */
export function holdOrder(shown: ConnRow[], latest: ConnRow[]): ConnRow[] {
  const byId = new Map(latest.map((r) => [r.id, r]));
  return shown.map((r) => byId.get(r.id) ?? (r.closed ? r : { ...r, closed: true, upRate: 0, downRate: 0 }));
}
