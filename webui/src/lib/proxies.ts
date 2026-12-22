import type { ProxyInfo } from '../api';

const GROUP_TYPES = new Set(['Selector', 'URLTest', 'Fallback', 'LoadBalance']);

/** Policy groups in the order the core lists them in GLOBAL, which is the config's order. */
export function groupsOf(all: Record<string, ProxyInfo>): ProxyInfo[] {
  const groups = Object.values(all).filter((p) => GROUP_TYPES.has(p.type) && p.name !== 'GLOBAL' && !!p.all?.length);
  const order = new Map((all.GLOBAL?.all ?? []).map((name, i) => [name, i]));
  const rank = (p: ProxyInfo) => order.get(p.name) ?? Infinity;
  return groups.sort((a, b) => (rank(a) === rank(b) ? 0 : rank(a) - rank(b)));
}
