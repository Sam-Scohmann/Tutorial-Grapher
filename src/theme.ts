import type { ShelfTheme } from './types';
import { colorPopover } from './ui';
import { clamp, h } from './util';

/** Per-shelf canvas themes: background, grid dots and accent; node cards are tinted from the background. */

export interface Preset extends ShelfTheme { name: string }

/** Graphite is today's look (no theme stored). */
export const PRESETS: Preset[] = [
  { name: 'Graphite', bg: '#0d0d0f', grid: '#ffffff', gridAlpha: 0.086, accent: '#4d9fff' },
  { name: 'Midnight', bg: '#0c111c', grid: '#7fa6ff', gridAlpha: 0.15, accent: '#5cc8ff' },
  { name: 'Ember', bg: '#140f0c', grid: '#ffb07a', gridAlpha: 0.12, accent: '#ff9f43' },
  { name: 'Moss', bg: '#0d120e', grid: '#9be7a9', gridAlpha: 0.11, accent: '#3ddc84' },
  { name: 'Plum', bg: '#120d16', grid: '#d3a6ff', gridAlpha: 0.12, accent: '#a66cff' },
  { name: 'Slate', bg: '#1b1c20', grid: '#ffffff', gridAlpha: 0.12, accent: '#ececef' },
];
export const GRAPHITE = PRESETS[0];

const rgb = (hex: string): [number, number, number] => {
  const n = parseInt(/^#?([0-9a-f]{6})$/i.exec(hex)?.[1] ?? '000000', 16);
  return [n >> 16 & 255, n >> 8 & 255, n & 255];
};
const hex = (c: number[]) => '#' + c.map((v) => Math.round(clamp(v, 0, 255)).toString(16).padStart(2, '0')).join('');
/** Blend `a` toward `b` by t. */
const mix = (a: string, b: string, t: number) => { const x = rgb(a), y = rgb(b); return hex(x.map((v, i) => v + (y[i] - v) * t)); };
export const rgba = (c: string, a: number) => `rgba(${rgb(c).join(',')},${+a.toFixed(3)})`;

export const sameTheme = (a: ShelfTheme | undefined, b: ShelfTheme | undefined) =>
  (a ?? GRAPHITE).bg === (b ?? GRAPHITE).bg && (a ?? GRAPHITE).grid === (b ?? GRAPHITE).grid
  && Math.abs((a ?? GRAPHITE).gridAlpha - (b ?? GRAPHITE).gridAlpha) < 0.002 && (a ?? GRAPHITE).accent === (b ?? GRAPHITE).accent;

export const presetName = (t: ShelfTheme | undefined) => PRESETS.find((p) => sameTheme(p, t))?.name ?? 'Custom';

/** CSS variables for a theme (none for Graphite, so the stylesheet defaults apply). */
export function themeVars(t: ShelfTheme | undefined): Record<string, string> {
  if (!t || sameTheme(t, GRAPHITE)) return {};
  return {
    '--cv': t.bg,
    '--grid': rgba(t.grid, t.gridAlpha),
    '--sel': t.accent,
    '--card': mix(t.bg, '#ffffff', 0.03),
    '--card2': mix(t.bg, '#ffffff', 0.05),
    '--card-ln': mix(t.bg, '#ffffff', 0.1),
    '--card-ln2': mix(t.bg, '#ffffff', 0.14),
  };
}

const VARS = ['--cv', '--grid', '--sel', '--card', '--card2', '--card-ln', '--card-ln2'];

/** Theme an element (the canvas, a library card). */
export function applyTheme(el: HTMLElement, t: ShelfTheme | undefined) {
  const v = themeVars(t);
  for (const k of VARS) { if (v[k]) el.style.setProperty(k, v[k]); else el.style.removeProperty(k); }
}

/** Little canvas preview for a preset tile. */
function mini(t: ShelfTheme, cls = 'th-mini'): HTMLElement {
  const el = h('div', { class: cls }, h('div', { class: 'th-n' }), h('div', { class: 'th-n2' }));
  el.style.backgroundColor = t.bg;
  el.style.backgroundImage = `radial-gradient(${rgba(t.grid, Math.min(1, t.gridAlpha * 2.4))} 1px, transparent 1.3px)`;
  applyTheme(el, t);
  return el;
}

let open: { close: () => void } | null = null;

/**
 * The Canvas theme popover anchored to `anchor`. `onChange` fires live (undefined = Graphite);
 * `onDone` once when it closes.
 */
export function themePicker(anchor: HTMLElement, current: ShelfTheme | undefined, onChange: (t: ShelfTheme | undefined) => void, onDone?: () => void) {
  open?.close();
  let t: ShelfTheme = { ...(current ?? GRAPHITE) };
  const grid = h('div', { class: 'th-grid' });
  const custom = h('div', { class: 'th-custom' });
  const pop = h('div', { class: 'th-pop' },
    h('div', { class: 'th-head' }, h('span', { class: 'th-title' }, 'Canvas theme'), h('span', { class: 'chip' }, 'this shelf only')),
    grid,
    h('div', { class: 'th-sep' }),
    h('div', { class: 'lbl' }, 'Custom'),
    custom,
    h('div', { class: 'th-note' }, 'Node cards and frames pick up a tint of the background. Strip, frame and link colours stay as they are.'),
    h('div', { class: 'th-actions' },
      h('button', { class: 'btn sm', onclick: () => set({ ...GRAPHITE }) }, 'Reset to Graphite'),
      h('div', { class: 'grow' }),
      h('button', { class: 'btn pri sm', onclick: () => close() }, 'Done')),
  );
  const set = (next: ShelfTheme) => {
    t = next;
    onChange(sameTheme(t, GRAPHITE) ? undefined : { bg: t.bg, grid: t.grid, gridAlpha: t.gridAlpha, accent: t.accent });
    paint();
  };
  const row = (label: string, swatch: HTMLElement, value: string, pick: (c: string) => void, initial: string, extra?: HTMLElement) => {
    const sw = h('button', { class: 'th-sw', title: 'Pick a colour' }, swatch);
    sw.addEventListener('click', () => colorPopover(sw, initial, pick));
    return h('div', { class: 'th-row' }, h('span', { class: 'th-k' }, label), sw, h('span', { class: 'th-hex mono' }, value), extra ?? null);
  };
  function paint() {
    grid.replaceChildren(...PRESETS.map((p) => h('button', { class: 'th-pre' + (sameTheme(p, t) ? ' on' : ''), onclick: () => set({ ...p }) },
      mini(p), h('span', { class: 'th-nm' }, p.name))));
    const alpha = h('input', { type: 'range', class: 'th-range', min: '2', max: '40', step: '1', value: String(Math.round(t.gridAlpha * 100)), title: 'Dot strength' });
    alpha.addEventListener('input', () => set({ ...t, gridAlpha: +alpha.value / 100 }));
    const dots = h('span', { class: 'th-dots' });
    dots.style.backgroundColor = t.bg;
    dots.style.backgroundImage = `radial-gradient(${rgba(t.grid, Math.min(1, t.gridAlpha * 3))} 1.2px, transparent 1.5px)`;
    custom.replaceChildren(
      row('Background', h('span', { class: 'th-fill', style: { background: t.bg } }), t.bg, (c) => set({ ...t, bg: c }), t.bg),
      row('Grid dots', dots, `${t.grid} · ${Math.round(t.gridAlpha * 100)}%`, (c) => set({ ...t, grid: c }), t.grid, alpha),
      row('Accent', h('span', { class: 'th-fill', style: { background: t.accent } }), t.accent, (c) => set({ ...t, accent: c }), t.accent),
    );
  }
  paint();
  document.body.append(pop);
  const a = anchor.getBoundingClientRect(), r = pop.getBoundingClientRect();
  pop.style.left = clamp(a.left + a.width / 2 - r.width / 2, 8, innerWidth - r.width - 8) + 'px';
  pop.style.top = (a.bottom + 10 + r.height < innerHeight ? a.bottom + 10 : Math.max(8, a.top - r.height - 10)) + 'px';
  requestAnimationFrame(() => pop.classList.add('in'));
  // clicks inside the colour popover (appended to body) must not close the theme picker
  const off = (e: Event) => {
    const el = e.target as HTMLElement | null;
    if (el && (pop.contains(el) || anchor.contains(el) || el.closest('.cp-pop'))) return;
    close();
  };
  const esc = (e: KeyboardEvent) => { if (e.key === 'Escape' && !document.querySelector('.cp-pop')) { e.stopPropagation(); close(); } };
  function close() {
    pop.remove();
    window.removeEventListener('pointerdown', off, true);
    window.removeEventListener('keydown', esc, true);
    document.querySelector('.cp-pop')?.remove();
    if (open === handle) open = null;
    onDone?.();
  }
  const handle = { close };
  open = handle;
  setTimeout(() => {
    window.addEventListener('pointerdown', off, true);
    window.addEventListener('keydown', esc, true);
  });
}
