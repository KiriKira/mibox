import type { IconName } from './ui/icons';
import { createStore } from './lib/store';

export type PageKey = 'overview' | 'proxies' | 'connections' | 'rules' | 'stats' | 'system';

export const PAGES: Array<{ key: PageKey & IconName; label: string }> = [
  { key: 'overview', label: '概览' },
  { key: 'proxies', label: '节点' },
  { key: 'connections', label: '连接' },
  { key: 'rules', label: '规则' },
  { key: 'stats', label: '统计' },
  { key: 'system', label: '系统' },
];

export interface Route {
  page: PageKey;
  /** What the page should be filtered by when it opens. */
  query: string;
}

function parse(): Route {
  const [path, params = ''] = window.location.hash.replace(/^#\/?/, '').split('?');
  const page = PAGES.find((p) => p.key === path)?.key ?? 'overview';
  return { page, query: new URLSearchParams(params).get('q') ?? '' };
}

export const route = createStore<Route>(parse());
window.addEventListener('hashchange', () => {
  route.set(parse());
  window.scrollTo(0, 0);
});

export function hrefOf(page: PageKey, query = ''): string {
  return `#/${page}${query ? `?q=${encodeURIComponent(query)}` : ''}`;
}

export function go(page: PageKey, query = ''): void {
  window.location.hash = hrefOf(page, query);
}
