export const uid = (): string =>
  Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-5);

export const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));

export const PALETTE = ['#ff5c5c', '#ff9f43', '#feca57', '#3ddc84', '#2ed1c4', '#4d9fff', '#a66cff', '#ff6bcb', '#b4b4bc'];

/** Stable alphanumeric hash (two FNV-1a passes). */
export function hash(s: string): string {
  const f = (seed: number) => {
    let h = seed >>> 0;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(36);
  };
  return f(0x811c9dc5) + f(0x01000193 ^ 0x5bd1e995);
}

const pad = (n: number, l = 2) => String(n).padStart(l, '0');

/** 01:02.3 / 1:02:03 style timestamps. */
export function fmt(t: number, precise = false): string {
  if (!isFinite(t) || t < 0) t = 0;
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = t % 60;
  const ss = precise ? s.toFixed(1).padStart(4, '0') : pad(Math.floor(s));
  return (h ? `${h}:${pad(m)}` : pad(m)) + ':' + ss;
}

/** Compact duration: 0:28, 12:40, 1:02:03. */
export function dur(t: number): string {
  if (!isFinite(t) || t < 0) t = 0;
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = Math.floor(t % 60);
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

type Child = Node | string | number | null | undefined | false;
type Props = Record<string, unknown>;

/** Tiny hyperscript helper. */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props?: Props | null,
  ...kids: (Child | Child[])[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') el.className = String(v);
      else if (k === 'style') {
        if (typeof v === 'string') el.style.cssText = v;
        else for (const [sk, sv] of Object.entries(v as Record<string, string>)) {
          if (sk.startsWith('--')) el.style.setProperty(sk, sv);
          else (el.style as any)[sk] = sv;
        }
      } else if (k === 'dataset') Object.assign(el.dataset, v);
      else if (k.startsWith('on') && typeof v === 'function') {
        el.addEventListener(k.slice(2).toLowerCase(), v as EventListener);
      } else if (k === 'html') el.innerHTML = String(v);
      else if (k in el && typeof v !== 'string') (el as any)[k] = v;
      else el.setAttribute(k, v === true ? '' : String(v));
    }
  }
  for (const c of kids.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : String(c));
  }
  return el;
}

const ICONS: Record<string, string> = {
  logo: '<circle cx="4" cy="4" r="2.4" fill="currentColor" stroke="none"/><circle cx="14" cy="6" r="2.4" fill="currentColor" stroke="none"/><circle cx="7" cy="14" r="2.4" fill="currentColor" stroke="none"/><path d="M4 4L14 6M4 4L7 14M14 6L7 14" opacity=".55"/>',
  plus: '<path d="M9 4v10M4 9h10"/>',
  folder: '<path d="M2.5 5h4.5l1.6 1.6h6.9v7.4H2.5z"/>',
  text: '<path d="M4 4h10M9 4v10"/>',
  frame: '<rect x="3" y="3" width="12" height="12" rx="2"/><path d="M3 6.5h12"/>',
  play: '<path d="M6 3.5l8.5 5.5L6 14.5z" fill="currentColor"/>',
  pause: '<rect x="4.5" y="3.5" width="3" height="11" rx="1" fill="currentColor"/><rect x="10.5" y="3.5" width="3" height="11" rx="1" fill="currentColor"/>',
  fit: '<path d="M3 7V3h4M11 3h4v4M15 11v4h-4M7 15H3v-4"/>',
  layout: '<rect x="2.5" y="3" width="13" height="12" rx="2"/><path d="M2.5 7h13M7 7v8"/>',
  opacity: '<circle cx="9" cy="9" r="6.5"/><path d="M9 2.5a6.5 6.5 0 0 1 0 13z" fill="currentColor"/>',
  gear: '<circle cx="9" cy="9" r="2.4"/><path d="M9 2.2v2.2M9 13.6v2.2M2.2 9h2.2M13.6 9h2.2M4.2 4.2l1.5 1.5M12.3 12.3l1.5 1.5M4.2 13.8l1.5-1.5M12.3 5.7l1.5-1.5"/>',
  min: '<path d="M4 9h10"/>',
  max: '<rect x="4.5" y="4.5" width="9" height="9"/>',
  close: '<path d="M4.5 4.5l9 9M13.5 4.5l-9 9"/>',
  back: '<path d="M11 4L6 9l5 5"/>',
  markers: '<path d="M3 5h12M3 9h8M3 13h10"/>',
  enter: '<path d="M4 4v6h10M10 7l3 3-3 3"/>',
  explode: '<path d="M9 2.5v4M9 11.5v4M2.5 9h4M11.5 9h4M4.4 4.4l1.8 1.8M11.8 11.8l1.8 1.8M13.6 4.4l-1.8 1.8M6.2 11.8l-1.8 1.8"/>',
  regroup: '<rect x="5" y="5" width="8" height="8" rx="1.5"/><path d="M2.5 2.5l2.5 2.5M15.5 2.5L13 5M2.5 15.5L5 13M15.5 15.5L13 13"/>',
  loop: '<path d="M3.5 9a5.5 5.5 0 0 1 9.5-3.8M14.5 9A5.5 5.5 0 0 1 5 12.8M13.5 2.5v3h-3M4.5 15.5v-3h3"/>',
  trash: '<path d="M3.5 5h11M7 5V3.5h4V5M5 5l.8 9.5h6.4L13 5"/>',
  crop: '<path d="M5 2v11h11M2 5h11v11"/>',
  link: '<path d="M7.5 10.5l3-3M6 8L4.5 9.5a2.5 2.5 0 0 0 3.5 3.5L9.5 11.5M12 10l1.5-1.5A2.5 2.5 0 0 0 10 5L8.5 6.5"/>',
  search: '<circle cx="8" cy="8" r="4.5"/><path d="M11.5 11.5L15 15"/>',
  note: '<path d="M4 3h10v12H4zM6.5 6.5h5M6.5 9h5M6.5 11.5h3"/>',
  render: '<path d="M4 3.5l10 5.5-10 5.5z"/>',
  dots: '<circle cx="4.5" cy="9" r="1.2" fill="currentColor"/><circle cx="9" cy="9" r="1.2" fill="currentColor"/><circle cx="13.5" cy="9" r="1.2" fill="currentColor"/>',
  film: '<rect x="3" y="3.5" width="12" height="11" rx="1.5"/><path d="M6 3.5v11M12 3.5v11M3 7h3M3 11h3M12 7h3M12 11h3"/>',
  edit: '<path d="M3.5 14.5l1-3.5 7.5-7.5 2.5 2.5-7.5 7.5zM10.5 5l2.5 2.5"/>',
  eye: '<path d="M2 9s2.5-5 7-5 7 5 7 5-2.5 5-7 5-7-5-7-5z"/><circle cx="9" cy="9" r="2"/>',
  speaker: '<path d="M3 7h3l4-3v10l-4-3H3zM12.5 6.5a3.5 3.5 0 0 1 0 5"/>',
  mute: '<path d="M3 7h3l4-3v10l-4-3H3zM12.5 7l3 4M15.5 7l-3 4"/>',
  eyeoff: '<path d="M3 3l12 12M7.2 4.6C7.8 4.2 8.4 4 9 4c4.5 0 7 5 7 5s-.9 1.7-2.6 3.1M5 6.1C3 7.5 2 9 2 9s2.5 5 7 5c1.2 0 2.2-.3 3.1-.8"/>',
  lock: '<rect x="4" y="8" width="10" height="7" rx="1.2"/><path d="M6.2 8V5.8a2.8 2.8 0 0 1 5.6 0V8"/>',
  pencil: '<path d="M3.5 14.5l1-3.8 8-8 2.8 2.8-8 8z"/><path d="M11 4l2.8 2.8"/>',
  chevron: '<path d="M4.5 7l4.5 4.5L13.5 7"/>',
  save: '<path d="M9 3v8.5M5.5 8L9 11.5 12.5 8M3.5 12.5v2h11v-2"/>',
  book: '<path d="M2.5 4c2.2-1.1 4.4-1.1 6.5.5 2.1-1.6 4.3-1.6 6.5-.5v10c-2.2-1.1-4.4-1.1-6.5.5-2.1-1.6-4.3-1.6-6.5-.5z"/><path d="M9 4.5v10"/>',
  snip: '<rect x="2.5" y="3.5" width="13" height="11" rx="1" stroke-dasharray="2.5 2"/>',
};

export function icon(name: keyof typeof ICONS | string, size = 16, sw = 1.5): SVGSVGElement {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('viewBox', '0 0 18 18');
  s.setAttribute('width', String(size));
  s.setAttribute('height', String(size));
  s.setAttribute('fill', 'none');
  s.setAttribute('stroke', 'currentColor');
  s.setAttribute('stroke-width', String(sw));
  s.setAttribute('stroke-linecap', 'round');
  s.setAttribute('stroke-linejoin', 'round');
  s.classList.add('ico');
  s.innerHTML = ICONS[name] ?? '';
  return s;
}

export function textOf(html: string): string {
  const d = document.createElement('div');
  d.innerHTML = html.replace(/<\/(h1|h2|p|div|li)>|<br\s*\/?>/gi, ' ');
  return (d.textContent ?? '').replace(/\s+/g, ' ').trim();
}

export function rafThrottle<A extends unknown[]>(fn: (...a: A) => void): (...a: A) => void {
  let queued = false;
  let args: A;
  return (...a: A) => {
    args = a;
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      fn(...args);
    });
  };
}

export function isTyping(e: Event): boolean {
  const t = e.target as HTMLElement | null;
  if (!t) return false;
  // a focused drop-down only needs the keys that drive it; shortcuts like [ ] still work
  if (t.tagName === 'SELECT') return !(e instanceof KeyboardEvent) || ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Enter', ' ', 'Home', 'End', 'PageUp', 'PageDown', 'Tab'].includes(e.key);
  return t.isContentEditable || t.tagName === 'INPUT' || t.tagName === 'TEXTAREA';
}

export function basename(p: string): string {
  return p.split(/[\\/]/).filter(Boolean).pop() ?? p;
}
