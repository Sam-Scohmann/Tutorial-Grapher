import { clamp, h } from './util';

/** User-draggable UI panels. Positions are px from the container's top-left, remembered per panel id. */
type Pos = { x: number; y: number };

const KEY = 'tg.panels';
const panels = new Map<string, HTMLElement>();
const listeners = new Set<(moved: boolean) => void>();

function load(): Record<string, Pos> {
  try { return JSON.parse(localStorage.getItem(KEY) ?? '{}'); } catch { return {}; }
}
let saved = load();

function persist() {
  try { localStorage.setItem(KEY, JSON.stringify(saved)); } catch { /* storage unavailable */ }
  const moved = Object.keys(saved).length > 0;
  for (const fn of listeners) fn(moved);
}

/** Keep a moved panel inside its container (after a resize, or when it reappears). */
function place(el: HTMLElement, p: Pos) {
  const box = el.offsetParent as HTMLElement | null;
  const w = el.offsetWidth, hgt = el.offsetHeight;
  const x = box && w ? clamp(p.x, 0, Math.max(0, box.clientWidth - w)) : p.x;
  const y = box && hgt ? clamp(p.y, 0, Math.max(0, box.clientHeight - hgt)) : p.y;
  el.classList.add('floated');
  el.style.left = x + 'px';
  el.style.top = y + 'px';
}

/**
 * Make `el` (absolutely positioned inside its container) draggable by a dotted grip.
 * The grip survives `el.replaceChildren(...)`, so panels can keep re-rendering themselves.
 */
export function floatPanel(el: HTMLElement, id: string, dir: 'h' | 'v' = 'h') {
  const grip = h('span', { class: `grip ${dir}`, title: 'Drag to move · title-bar button resets' });
  const replace = el.replaceChildren.bind(el);
  el.replaceChildren = (...nodes: (Node | string)[]) => replace(grip, ...nodes);
  el.prepend(grip);
  panels.set(id, el);

  grip.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const box = el.offsetParent as HTMLElement | null;
    if (!box) return;
    const br = box.getBoundingClientRect(), r = el.getBoundingClientRect();
    const dx = e.clientX - r.left, dy = e.clientY - r.top;
    grip.setPointerCapture(e.pointerId);
    el.classList.add('panel-dragging');
    const mv = (ev: PointerEvent) => {
      saved[id] = { x: ev.clientX - br.left - dx, y: ev.clientY - br.top - dy };
      place(el, saved[id]);
    };
    const up = () => {
      grip.removeEventListener('pointermove', mv);
      grip.removeEventListener('pointerup', up);
      grip.removeEventListener('pointercancel', up);
      el.classList.remove('panel-dragging');
      if (saved[id]) { saved[id] = { x: parseFloat(el.style.left), y: parseFloat(el.style.top) }; persist(); }
    };
    grip.addEventListener('pointermove', mv);
    grip.addEventListener('pointerup', up);
    grip.addEventListener('pointercancel', up);
  });

  const p = saved[id];
  if (p) requestAnimationFrame(() => place(el, p));
  // re-clamp when the panel changes size or (re)appears
  new ResizeObserver(() => { const q = saved[id]; if (q) place(el, q); }).observe(el);
}

/** Container resized: pull moved panels back inside. */
export function clampPanels() {
  for (const [id, el] of panels) { const p = saved[id]; if (p) place(el, p); }
}

/** Put every panel back in its default place. */
export function resetPanels() {
  saved = {};
  for (const el of panels.values()) {
    el.classList.remove('floated');
    el.style.left = '';
    el.style.top = '';
  }
  persist();
}

export function panelsMoved(): boolean { return Object.keys(saved).length > 0; }

export function onPanelsMoved(fn: (moved: boolean) => void) { listeners.add(fn); }
