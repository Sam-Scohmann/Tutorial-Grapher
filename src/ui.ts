import { PALETTE, h, icon } from './util';

// ── toasts ──
let toastHost: HTMLElement | null = null;
export function toast(msg: string, kind: 'info' | 'error' | 'ok' = 'info', ms = 3200) {
  if (!toastHost) {
    toastHost = h('div', { class: 'toasts' });
    document.body.append(toastHost);
  }
  const t = h('div', { class: `toast ${kind}` }, h('span', { class: 'toast-dot' }), msg);
  toastHost.append(t);
  requestAnimationFrame(() => t.classList.add('in'));
  setTimeout(() => {
    t.classList.remove('in');
    setTimeout(() => t.remove(), 250);
  }, ms);
}

// ── modal dialogs ──
export function modal(build: (close: (v: unknown) => void) => HTMLElement): Promise<unknown> {
  return new Promise((resolve) => {
    const back = h('div', { class: 'modal-back' });
    const close = (v: unknown) => {
      back.classList.remove('in');
      setTimeout(() => back.remove(), 160);
      document.removeEventListener('keydown', onKey, true);
      resolve(v);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopPropagation(); close(null); }
    };
    back.addEventListener('pointerdown', (e) => { if (e.target === back) close(null); });
    back.append(build(close));
    document.body.append(back);
    document.addEventListener('keydown', onKey, true);
    requestAnimationFrame(() => back.classList.add('in'));
  });
}

export async function confirmBox(title: string, body: string, ok = 'Delete', danger = true): Promise<boolean> {
  const r = await modal((close) => {
    const okBtn = h('button', { class: `btn ${danger ? 'danger' : 'pri'}`, onclick: () => close(true) }, ok);
    setTimeout(() => okBtn.focus(), 30);
    return h('div', { class: 'modal' },
      h('div', { class: 'modal-title' }, title),
      h('div', { class: 'modal-body' }, body),
      h('div', { class: 'modal-actions' }, h('button', { class: 'btn', onclick: () => close(false) }, 'Cancel'), okBtn),
    );
  });
  return r === true;
}

export async function promptBox(title: string, value = '', ok = 'Save'): Promise<string | null> {
  const r = await modal((close) => {
    const input = h('input', { class: 'field', value, spellcheck: false });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') close(input.value.trim() || null); });
    setTimeout(() => { input.focus(); input.select(); }, 30);
    return h('div', { class: 'modal' },
      h('div', { class: 'modal-title' }, title),
      input,
      h('div', { class: 'modal-actions' },
        h('button', { class: 'btn', onclick: () => close(null) }, 'Cancel'),
        h('button', { class: 'btn pri', onclick: () => close(input.value.trim() || null) }, ok),
      ),
    );
  });
  return typeof r === 'string' ? r : null;
}

export function infoBox(title: string, lines: string[]) {
  return modal((close) =>
    h('div', { class: 'modal' },
      h('div', { class: 'modal-title' }, title),
      ...lines.map((l) => h('div', { class: 'modal-body mono' }, l)),
      h('div', { class: 'modal-actions' }, h('button', { class: 'btn pri', onclick: () => close(null) }, 'Close')),
    ),
  );
}

// ── context menu ──
export type MenuItem =
  | { label: string; icon?: string; kbd?: string; danger?: boolean; disabled?: boolean; act: () => void }
  | { swatches: true; current?: string; pick: (c: string) => void }
  | '-';

let openMenu: HTMLElement | null = null;
export function closeMenu() {
  openMenu?.remove();
  openMenu = null;
}

export function contextMenu(x: number, y: number, items: MenuItem[]) {
  closeMenu();
  const m = h('div', { class: 'menu' });
  for (const it of items) {
    if (it === '-') { m.append(h('div', { class: 'menu-sep' })); continue; }
    if ('swatches' in it) {
      const row = h('div', { class: 'menu-swatches' });
      for (const c of PALETTE) {
        row.append(h('button', {
          class: 'sw' + (c === it.current ? ' on' : ''),
          style: { background: c },
          onclick: () => { closeMenu(); it.pick(c); },
        }));
      }
      m.append(row);
      continue;
    }
    m.append(h('button', {
      class: 'menu-item' + (it.danger ? ' danger' : ''),
      disabled: it.disabled,
      onclick: () => { closeMenu(); it.act(); },
    }, it.icon ? icon(it.icon, 15) : h('span', { class: 'ico-sp' }), h('span', { class: 'menu-label' }, it.label), it.kbd ? h('span', { class: 'kbd' }, it.kbd) : null));
  }
  document.body.append(m);
  const r = m.getBoundingClientRect();
  m.style.left = Math.min(x, innerWidth - r.width - 8) + 'px';
  m.style.top = Math.min(y, innerHeight - r.height - 8) + 'px';
  openMenu = m;
  const off = (e: Event) => {
    if (openMenu && e.target instanceof Node && openMenu.contains(e.target)) return;
    closeMenu();
    window.removeEventListener('pointerdown', off, true);
    window.removeEventListener('keydown', esc, true);
  };
  const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); off(e); } };
  setTimeout(() => {
    window.addEventListener('pointerdown', off, true);
    window.addEventListener('keydown', esc, true);
  });
}

// ── colour popover ──
function hexToHsv(hex: string): [number, number, number] {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  const n = m ? parseInt(m[1], 16) : 0xffffff;
  const r = (n >> 16 & 255) / 255, g = (n >> 8 & 255) / 255, b = (n & 255) / 255;
  const max = Math.max(r, g, b), d = max - Math.min(r, g, b);
  let hue = 0;
  if (d) hue = max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [hue * 60, max ? d / max : 0, max];
}

function hsvToHex(hue: number, s: number, v: number): string {
  const f = (k: number) => {
    const x = (k + hue / 60) % 6;
    return Math.round((v - v * s * Math.max(0, Math.min(x, 4 - x, 1))) * 255).toString(16).padStart(2, '0');
  };
  return `#${f(5)}${f(3)}${f(1)}`;
}

let openColor: { close: () => void } | null = null;

/** In-app colour picker anchored to `anchor`; `onInput` fires live while dragging. */
export function colorPopover(anchor: HTMLElement, initial: string, onInput: (c: string) => void) {
  openColor?.close();
  let [hue, sat, val] = hexToHsv(initial);
  const sv = h('div', { class: 'cp-sv' }, h('div', { class: 'cp-knob' }));
  const hueBar = h('div', { class: 'cp-hue' }, h('div', { class: 'cp-knob' }));
  const hex = h('input', { class: 'cp-hex', spellcheck: false, maxlength: 7 });
  const prev = h('span', { class: 'cp-prev' });
  const pop = h('div', { class: 'cp-pop' }, sv, hueBar, h('div', { class: 'cp-row' }, prev, hex));
  const paint = (emit: boolean) => {
    const c = hsvToHex(hue, sat, val);
    sv.style.background = `linear-gradient(to top, #000, transparent), linear-gradient(to right, #fff, ${hsvToHex(hue, 1, 1)})`;
    Object.assign((sv.firstChild as HTMLElement).style, { left: sat * 100 + '%', top: (1 - val) * 100 + '%', background: c });
    Object.assign((hueBar.firstChild as HTMLElement).style, { left: (hue / 360) * 100 + '%', background: hsvToHex(hue, 1, 1) });
    prev.style.background = c;
    if (document.activeElement !== hex) hex.value = c;
    if (emit) onInput(c);
  };
  const track = (el: HTMLElement, set: (fx: number, fy: number) => void) => {
    el.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      el.setPointerCapture(e.pointerId);
      const go = (ev: PointerEvent) => {
        const r = el.getBoundingClientRect();
        set(Math.min(1, Math.max(0, (ev.clientX - r.left) / r.width)), Math.min(1, Math.max(0, (ev.clientY - r.top) / r.height)));
        paint(true);
      };
      go(e);
      const up = () => { el.removeEventListener('pointermove', go); el.removeEventListener('pointerup', up); };
      el.addEventListener('pointermove', go);
      el.addEventListener('pointerup', up);
    });
  };
  track(sv, (fx, fy) => { sat = fx; val = 1 - fy; });
  track(hueBar, (fx) => { hue = fx * 359.9; });
  hex.addEventListener('input', () => {
    const v = hex.value.trim().replace(/^#?/, '#');
    if (/^#[0-9a-f]{6}$/i.test(v)) { [hue, sat, val] = hexToHsv(v); paint(true); }
  });
  hex.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter' || e.key === 'Escape') close(); });
  document.body.append(pop);
  const a = anchor.getBoundingClientRect(), r = pop.getBoundingClientRect();
  const below = a.bottom + 8 + r.height < innerHeight;
  pop.style.left = Math.max(8, Math.min(a.left + a.width / 2 - r.width / 2, innerWidth - r.width - 8)) + 'px';
  pop.style.top = (below ? a.bottom + 8 : Math.max(8, a.top - r.height - 8)) + 'px';
  paint(false);
  const off = (e: Event) => { if (!(e.target instanceof Node && (pop.contains(e.target) || anchor.contains(e.target)))) close(); };
  const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
  function close() {
    pop.remove();
    window.removeEventListener('pointerdown', off, true);
    window.removeEventListener('keydown', esc, true);
    if (openColor === handle) openColor = null;
  }
  const handle = { close };
  openColor = handle;
  setTimeout(() => {
    window.addEventListener('pointerdown', off, true);
    window.addEventListener('keydown', esc, true);
  });
}
