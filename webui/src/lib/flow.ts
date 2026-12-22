// Turns the core's cumulative device→node counters into live rates and into the
// geometry of the flow map. Pure, so it can be tested without a browser.

export interface FlowRow {
  client: string;
  node: string;
  proxied: boolean;
  upload: number;
  download: number;
  connections: number;
}

export interface FlowSnapshot {
  epoch: number;
  time_ms: number;
  active_connections: number;
  flows: FlowRow[];
}

export interface FlowRate {
  client: string;
  node: string;
  proxied: boolean;
  connections: number;
  /** Bytes per second. */
  up: number;
  down: number;
}

const pairKey = (r: { client: string; node: string }) => `${r.client}\n${r.node}`;

export class FlowTracker {
  private epoch = -1;
  private time = 0;
  private base = new Map<string, [up: number, down: number]>();

  /** Seconds between the last two snapshots. */
  elapsed = 0;

  push(snap: FlowSnapshot): FlowRate[] {
    const fresh = snap.epoch !== this.epoch;
    if (fresh) this.base.clear();
    const seconds = (snap.time_ms - this.time) / 1000;
    const measurable = !fresh && seconds > 0;
    const rates = snap.flows.map((row) => {
      const key = pairKey(row);
      const prev = this.base.get(key);
      const [up0, down0] = prev ?? [0, 0];
      // A connection that closes between the core's two reads is missing from one poll.
      // Keeping the higher value stops its return from showing up as a burst.
      this.base.set(key, [Math.max(up0, row.upload), Math.max(down0, row.download)]);
      return {
        client: row.client,
        node: row.node,
        proxied: row.proxied,
        connections: row.connections,
        up: measurable ? Math.max(0, row.upload - up0) / seconds : 0,
        down: measurable ? Math.max(0, row.download - down0) / seconds : 0,
      };
    });
    this.elapsed = this.time ? Math.max(0, seconds) : 0;
    this.epoch = snap.epoch;
    this.time = snap.time_ms;
    return rates;
  }
}

export const OTHER = '\u0000other';

export interface Slot {
  id: string;
  proxied: boolean;
  connections: number;
  up: number;
  down: number;
  /** How many real entries the fold contains; 1 for ordinary slots. */
  members: number;
  y: number;
  h: number;
}

export interface Ribbon {
  id: string;
  node: string;
  client: string;
  proxied: boolean;
  up: number;
  down: number;
  connections: number;
  /** Centre of the ribbon at the node and at the device. */
  y0: number;
  y1: number;
  w: number;
}

export interface FlowLayout {
  nodes: Slot[];
  clients: Slot[];
  ribbons: Ribbon[];
}

/**
 * Chooses who gets a slot. Membership follows a slowly decaying score, so a device does
 * not vanish the second it goes quiet; the order is fixed, so nothing jumps around.
 */
export class Roster {
  private scores = new Map<string, number>();
  private shown = new Set<string>();

  private order: (a: string, b: string) => number;

  constructor(order: (a: string, b: string) => number) {
    this.order = order;
  }

  /** New rates, `seconds` after the previous ones. */
  update(live: Map<string, { rate: number; connections: number }>, seconds: number): void {
    const keep = Math.exp(-seconds / 20);
    for (const id of new Set([...this.scores.keys(), ...live.keys()])) {
      const now = live.get(id);
      const target = now ? now.rate + (now.connections > 0 ? 200 + now.connections : 0) : 0;
      const prev = this.scores.get(id);
      const score = prev === undefined ? target : prev * keep + target * (1 - keep);
      if (score < 1 && target === 0) this.scores.delete(id);
      else this.scores.set(id, score);
    }
  }

  /** Entries that turned out to be another one, e.g. an IPv6 address of a known device. */
  rename(to: (id: string) => string): void {
    for (const [id, score] of [...this.scores]) {
      const next = to(id);
      if (next === id) continue;
      this.scores.delete(id);
      this.scores.set(next, Math.max(score, this.scores.get(next) ?? 0));
      if (this.shown.delete(id)) this.shown.add(next);
    }
  }

  /** Does not age anything, so it is safe to call on every resize. */
  pick(limit: number): string[] {
    const weight = (id: string) => (this.scores.get(id) ?? 0) * (this.shown.has(id) ? 1.5 : 1);
    // Folding a single entry would hide its name without saving any room.
    const room = this.scores.size === limit + 1 ? limit + 1 : limit;
    const top = [...this.scores.keys()].sort((a, b) => weight(b) - weight(a) || this.order(a, b)).slice(0, room);
    this.shown = new Set(top);
    return top.sort(this.order);
  }
}

/** Pixel width of a stream: square root, so a trickle is visible and a flood fits. */
export function streamWidth(bytesPerSecond: number, height: number): number {
  const full = 25 * 1024 * 1024; // 200 Mbps fills about half of the map
  return 1.5 + Math.sqrt(Math.max(0, bytesPerSecond) / full) * height * 0.5;
}

export interface LayoutOptions {
  height: number;
  /** Room above each slot's stream for its name. */
  label: number;
  /** Largest gap between two slots. */
  gap: number;
}

function stack(slots: Slot[], need: Map<string, number>, opts: LayoutOptions): void {
  for (const s of slots) s.h = opts.label + Math.max(2, need.get(s.id) ?? 0);
  const used = slots.reduce((sum, s) => sum + s.h, 0);
  const gap = slots.length > 1 ? Math.min(opts.gap, Math.max(0, (opts.height - used) / (slots.length - 1))) : 0;
  let y = Math.max(0, (opts.height - used - gap * (slots.length - 1)) / 2);
  for (const s of slots) {
    s.y = y;
    y += s.h + gap;
  }
}

export function layoutFlows(
  rates: FlowRate[],
  nodeIds: string[],
  clientIds: string[],
  opts: LayoutOptions
): FlowLayout {
  const nodeSet = new Set(nodeIds);
  const clientSet = new Set(clientIds);
  const nodes = new Map<string, Slot>();
  const clients = new Map<string, Slot>();
  const members = { node: new Set<string>(), client: new Set<string>() };
  const pairs = new Map<string, Ribbon>();

  const slot = (map: Map<string, Slot>, id: string, proxied: boolean) => {
    let s = map.get(id);
    if (!s) map.set(id, (s = { id, proxied, connections: 0, up: 0, down: 0, members: 1, y: 0, h: 0 }));
    return s;
  };
  for (const id of nodeIds) slot(nodes, id, rates.find((r) => r.node === id)?.proxied ?? true);
  for (const id of clientIds) slot(clients, id, false);

  for (const r of rates) {
    if (r.connections === 0 && r.up + r.down === 0) continue;
    const node = nodeSet.has(r.node) ? r.node : OTHER;
    const client = clientSet.has(r.client) ? r.client : OTHER;
    if (node === OTHER) members.node.add(r.node);
    if (client === OTHER) members.client.add(r.client);
    const id = pairKey({ client, node });
    let ribbon = pairs.get(id);
    if (!ribbon) {
      ribbon = { id, node, client, proxied: r.proxied, up: 0, down: 0, connections: 0, y0: 0, y1: 0, w: 0 };
      pairs.set(id, ribbon);
    }
    for (const target of [ribbon, slot(nodes, node, r.proxied), slot(clients, client, false)]) {
      target.up += r.up;
      target.down += r.down;
      target.connections += r.connections;
    }
  }
  const folded = (map: Map<string, Slot>, set: Set<string>) => {
    const s = map.get(OTHER);
    if (s) s.members = set.size;
  };
  folded(nodes, members.node);
  folded(clients, members.client);

  // The fold always goes last; everything else keeps the order it was given.
  const ordered = (map: Map<string, Slot>) => {
    const list = [...map.values()].filter((s) => s.id !== OTHER);
    const other = map.get(OTHER);
    return other ? [...list, other] : list;
  };
  const nodeSlots = ordered(nodes);
  const clientSlots = ordered(clients);
  const ribbons = [...pairs.values()];

  const place = (scale: number) => {
    const needNode = new Map<string, number>();
    const needClient = new Map<string, number>();
    for (const r of ribbons) {
      r.w = Math.max(1.5, streamWidth(r.up + r.down, opts.height) * scale);
      needNode.set(r.node, (needNode.get(r.node) ?? 0) + r.w);
      needClient.set(r.client, (needClient.get(r.client) ?? 0) + r.w);
    }
    stack(nodeSlots, needNode, opts);
    stack(clientSlots, needClient, opts);
    return { needNode, needClient };
  };
  let { needNode, needClient } = place(1);
  const extent = (slots: Slot[]) => slots.reduce((max, s) => Math.max(max, s.y + s.h), 0);
  // Too much for the map: shrink every stream alike until both sides fit.
  for (let scale = 0.85; scale > 0.001 && Math.max(extent(nodeSlots), extent(clientSlots)) > opts.height + 0.5; scale *= 0.85) {
    ({ needNode, needClient } = place(scale));
  }

  // Within a slot, ribbons leave in the order of the slots they lead to: no needless crossing.
  const rank = (slots: Slot[]) => new Map(slots.map((s, i) => [s.id, i]));
  const nodeRank = rank(nodeSlots);
  const clientRank = rank(clientSlots);
  const spread = (
    slots: Slot[],
    need: Map<string, number>,
    of: (r: Ribbon) => string,
    by: (r: Ribbon) => number,
    set: (r: Ribbon, y: number) => void
  ) => {
    for (const s of slots) {
      const own = ribbons.filter((r) => of(r) === s.id).sort((a, b) => by(a) - by(b));
      let y = s.y + opts.label;
      for (const r of own) {
        set(r, y + r.w / 2);
        y += r.w;
      }
    }
  };
  spread(nodeSlots, needNode, (r) => r.node, (r) => clientRank.get(r.client)!, (r, y) => (r.y0 = y));
  spread(clientSlots, needClient, (r) => r.client, (r) => nodeRank.get(r.node)!, (r, y) => (r.y1 = y));

  return { nodes: nodeSlots, clients: clientSlots, ribbons };
}

/** 192.168.31.9 sorts before 192.168.31.10. */
export function compareAddress(a: string, b: string): number {
  return a.localeCompare(b, 'en', { numeric: true });
}
