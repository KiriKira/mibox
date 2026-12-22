import { createStore } from './lib/store';

export type ThemeChoice = 'auto' | 'light' | 'dark';

const KEY = 'mi_theme';
const system = window.matchMedia('(prefers-color-scheme: dark)');
const stored = localStorage.getItem(KEY);

export const themeChoice = createStore<ThemeChoice>(stored === 'light' || stored === 'dark' ? stored : 'auto');
/** The theme actually on screen. */
export const theme = createStore<'light' | 'dark'>('dark');

function apply(): void {
  const choice = themeChoice.get();
  const next = choice === 'auto' ? (system.matches ? 'dark' : 'light') : choice;
  document.documentElement.dataset.theme = next;
  document
    .querySelector('meta[name="theme-color"]')
    ?.setAttribute('content', getComputedStyle(document.documentElement).getPropertyValue('--ground').trim());
  theme.set(next);
}

system.addEventListener('change', apply);
themeChoice.subscribe((choice) => {
  if (choice === 'auto') localStorage.removeItem(KEY);
  else localStorage.setItem(KEY, choice);
  apply();
});
apply();

const NEXT: Record<ThemeChoice, ThemeChoice> = { auto: 'light', light: 'dark', dark: 'auto' };
export const THEME_LABELS: Record<ThemeChoice, string> = { auto: '跟随系统', light: '浅色', dark: '深色' };
export const cycleTheme = (): void => themeChoice.update((c) => NEXT[c]);
