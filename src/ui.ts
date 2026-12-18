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
