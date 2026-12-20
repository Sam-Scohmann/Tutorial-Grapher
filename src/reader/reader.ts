import { invoke } from '@tauri-apps/api/core';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { api } from '../api';
import { store } from '../store';
import type { DocRef } from '../types';
import { toast } from '../ui';
import { basename, clamp, h, icon, uid } from '../util';
import { CbzView } from './cbz';
import { EpubView } from './epub';
import { PdfView } from './pdf';
import { docFormat, type DocLocation, type DocView } from './view';

interface Tab { id: string; doc: DocRef; view: DocView | null; loc: DocLocation; btn: HTMLElement }

export interface SnipResult { path: string; width: number; height: number; ref: DocRef }

const BADGE: Record<string, string> = { pdf: 'PDF', epub: 'EPUB', cbz: 'CBZ' };

function loadState(): { rect?: { x: number; y: number; w: number; h: number }; tabs?: { doc: DocRef; loc: DocLocation }[]; active?: number; opacity?: number } {
  try { return JSON.parse(localStorage.getItem('tg.reader') ?? '{}'); } catch { return {}; }
}

/** Floating in-app reader for PDF / EPUB / CBZ with a region screenshot tool. */
export class Reader {
  el: HTMLElement;
  pill: HTMLElement;
  isOpen = false;
  /** A snip is ready: put it on the canvas. */
  onSnip: (s: SnipResult) => void = () => {};
  /** Reading position moved (to save progress on the doc). */
  onProgress: (doc: DocRef, loc: DocLocation) => void = () => {};
  /** Trace mode on/off: a PDF shown below 100% opacity. */
  onTrace: (on: boolean) => void = () => {};

  private tabsEl: HTMLElement;
  private body: HTMLElement;
  private scroller: HTMLElement;
  private side: HTMLElement;
  private pageInput: HTMLInputElement;
  private pageTotal: HTMLElement;
  private zoomLabel: HTMLElement;
  private snipBtn: HTMLButtonElement;
  private status: HTMLElement;
  private overlay: HTMLElement;
  private box: HTMLElement;
  private empty: HTMLElement;
  private tabs: Tab[] = [];
  private active: Tab | null = null;
  private snipping = false;
  private saveTimer = 0;
  private progressTimer = 0;
  /** Page opacity for PDFs; below 1 the reader is in trace mode. */
  private opacity = 1;
  private tracing = false;
  private opCtl: HTMLElement;

  constructor(private host: HTMLElement) {
    this.tabsEl = h('div', { class: 'rd-tabs' });
    const title = h('div', { class: 'rd-title' },
      h('div', { class: 'rd-brand' }, icon('book', 14), h('span', null, 'READER')),
      this.tabsEl,
      h('button', { class: 'rd-tab add', title: 'Open a document', onclick: (e: MouseEvent) => this.openMenu(e.currentTarget as HTMLElement) }, '+'),
      h('span', { class: 'rd-trace-chip', title: 'Trace mode: the page is see-through; with Annotate on, strokes go onto the canvas' }, 'TRACE'),
      h('div', { class: 'grow rd-drag' }),
      h('button', { class: 'ib sm', title: 'Minimise', onclick: () => this.minimise() }, icon('min', 13, 1.4)),
      h('button', { class: 'ib sm', title: 'Close reader (R)', onclick: () => this.hide() }, icon('close', 13, 1.4)),
    );
    title.addEventListener('pointerdown', (e) => this.dragWindow(e));

    this.pageInput = h('input', { class: 'rd-page mono', value: '1', spellcheck: false });
    this.pageInput.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') { this.active?.view?.goTo(+this.pageInput.value || 1); this.pageInput.blur(); }
    });
    this.pageTotal = h('span', { class: 'mono dim' });
    this.zoomLabel = h('span', { class: 'chip rd-zoom' }, '100%');
    this.snipBtn = h('button', { class: 'tool', title: 'Screenshot a region onto the canvas (S)', onclick: () => this.setSnip(!this.snipping) },
      icon('snip', 13, 1.6), 'Screenshot', h('span', { class: 'kbd-l' }, 'S'));
    const opLabel = h('span', { class: 'chip rd-op-val' }, '100%');
    const opRange = h('input', { type: 'range', class: 'anno-range', min: '0.1', max: '1', step: '0.05', value: '1' });
    opRange.addEventListener('input', () => this.setOpacity(+opRange.value));
    opRange.addEventListener('keydown', (e) => e.stopPropagation());
    this.opCtl = h('span', { class: 'rd-op', title: 'Page opacity: below 100% the page turns see-through, so you can trace it with Annotate' }, icon('opacity', 14, 1.4), opRange, opLabel);
    const toolbar = h('div', { class: 'rd-toolbar' },
      h('button', { class: 'tool', onclick: (e: MouseEvent) => this.openMenu(e.currentTarget as HTMLElement) }, icon('folder', 13, 1.5), 'Open ▾'),
      h('span', { class: 'sep' }),
      h('button', { class: 'ib sm', title: 'Previous', onclick: () => this.active?.view?.prev() }, '‹'),
      this.pageInput, this.pageTotal,
      h('button', { class: 'ib sm', title: 'Next', onclick: () => this.active?.view?.next() }, '›'),
      h('span', { class: 'sep' }),
      h('button', { class: 'ib sm', title: 'Zoom out', onclick: () => this.zoomBy(1 / 1.2) }, '−'),
      this.zoomLabel,
      h('button', { class: 'ib sm', title: 'Zoom in', onclick: () => this.zoomBy(1.2) }, '+'),
      h('button', { class: 'tool ghost', onclick: () => this.active?.view?.fitWidth() }, 'Fit width'),
      this.opCtl,
      h('div', { class: 'grow' }),
      this.snipBtn,
    );

    this.scroller = h('div', { class: 'rd-scroll' });
    this.side = h('div', { class: 'rd-side' });
    this.box = h('div', { class: 'snip-box' });
    this.overlay = h('div', { class: 'snip-overlay' }, this.box);
    this.overlay.addEventListener('pointerdown', (e) => this.dragSnip(e));
    this.empty = h('div', { class: 'rd-empty' },
      h('div', { class: 'rd-empty-title' }, 'No document open'),
      h('div', { class: 'dim' }, 'Open a PDF, EPUB or CBZ from any shelf, or from disk.'),
      h('button', { class: 'btn pri sm', onclick: (e: MouseEvent) => this.openMenu(e.currentTarget as HTMLElement) }, icon('folder', 13, 1.5), 'Open…'),
    );
    this.body = h('div', { class: 'rd-body' }, this.side, h('div', { class: 'rd-main' }, this.scroller, this.overlay, this.empty));
    this.status = h('div', { class: 'rd-status' });
    const grip = h('div', { class: 'rd-resize' });
    grip.addEventListener('pointerdown', (e) => this.resizeWindow(e));

    this.el = h('div', { class: 'reader' }, title, toolbar, this.body, this.status, grip);
    this.el.addEventListener('keydown', (e) => this.onKey(e));
    this.el.tabIndex = -1;
    this.scroller.addEventListener('wheel', (e) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      this.zoomBy(Math.exp(-e.deltaY * 0.002));
    }, { passive: false });

    this.pill = h('button', { class: 'reader-pill', onclick: () => this.show() });
    host.append(this.el, this.pill);

    const st = loadState();
    const r = st.rect;
    if (r) Object.assign(this.el.style, { left: r.x + 'px', top: r.y + 'px', width: r.w + 'px', height: r.h + 'px' });
    this.setOpacity(clamp(st.opacity ?? 1, 0.1, 1));
    for (const t of st.tabs ?? []) this.addTab(t.doc, t.loc, false);
    if (this.tabs.length) this.activate(this.tabs[clamp(st.active ?? 0, 0, this.tabs.length - 1)]);
    this.syncChrome();
  }

  // ───────────────────────── window ─────────────────────────

  show() {
    this.isOpen = true;
    this.el.classList.add('open');
    this.pill.classList.remove('on');
    this.keepInside();
    this.syncTrace();
    this.el.focus({ preventScroll: true });
  }

  hide() {
    this.isOpen = false;
    this.setSnip(false);
    this.el.classList.remove('open');
    this.pill.classList.remove('on');
    this.syncTrace();
  }

  toggle() { if (this.isOpen) this.hide(); else this.show(); }

  minimise() {
    this.hide();
    if (this.tabs.length) this.pill.classList.add('on');
    this.syncChrome();
  }

  private keepInside() {
    const H = this.host.clientHeight, W = this.host.clientWidth;
    if (!this.el.style.width) {
      Object.assign(this.el.style, { width: Math.min(760, W * 0.5) + 'px', height: H - 90 + 'px', left: W - Math.min(760, W * 0.5) - 24 + 'px', top: '64px' });
    }
    const r = this.el.getBoundingClientRect(), hr = this.host.getBoundingClientRect();
    const x = clamp(r.left - hr.left, -r.width + 120, W - 120), y = clamp(r.top - hr.top, 0, H - 60);
    this.el.style.left = x + 'px';
    this.el.style.top = y + 'px';
  }

  private dragWindow(e: PointerEvent) {
    const t = e.target as HTMLElement;
    if (t.closest('button, input')) return;
    const sx = e.clientX, sy = e.clientY, x0 = this.el.offsetLeft, y0 = this.el.offsetTop;
    const tgt = e.currentTarget as HTMLElement;
    tgt.setPointerCapture(e.pointerId);
    const mv = (ev: PointerEvent) => {
      this.el.style.left = x0 + ev.clientX - sx + 'px';
      this.el.style.top = clamp(y0 + ev.clientY - sy, 0, this.host.clientHeight - 40) + 'px';
    };
    const up = () => { tgt.removeEventListener('pointermove', mv); tgt.removeEventListener('pointerup', up); this.save(); };
    tgt.addEventListener('pointermove', mv);
    tgt.addEventListener('pointerup', up);
  }

  private resizeWindow(e: PointerEvent) {
    const sx = e.clientX, sy = e.clientY, w0 = this.el.offsetWidth, h0 = this.el.offsetHeight;
    const tgt = e.currentTarget as HTMLElement;
    tgt.setPointerCapture(e.pointerId);
    const mv = (ev: PointerEvent) => {
      this.el.style.width = Math.max(420, w0 + ev.clientX - sx) + 'px';
      this.el.style.height = Math.max(320, h0 + ev.clientY - sy) + 'px';
    };
    const up = () => { tgt.removeEventListener('pointermove', mv); tgt.removeEventListener('pointerup', up); this.save(); };
    tgt.addEventListener('pointermove', mv);
    tgt.addEventListener('pointerup', up);
  }

  private save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => {
      try {
        localStorage.setItem('tg.reader', JSON.stringify({
          rect: { x: this.el.offsetLeft, y: this.el.offsetTop, w: this.el.offsetWidth, h: this.el.offsetHeight },
          tabs: this.tabs.map((t) => ({ doc: t.doc, loc: t.view?.location() ?? t.loc })),
          active: this.active ? this.tabs.indexOf(this.active) : 0,
          opacity: this.opacity,
        }));
      } catch { /* storage unavailable */ }
    }, 300);
  }

  // ───────────────────────── tabs ─────────────────────────

  /** Open a document (or focus its tab) and show the reader. */
  open(doc: DocRef, loc?: DocLocation) {
    let tab = this.tabs.find((t) => t.doc.path.toLowerCase() === doc.path.toLowerCase());
    if (!tab) tab = this.addTab(doc, loc ?? {}, true);
    else if (loc) { tab.loc = loc; tab.view?.restore(loc); }
    this.activate(tab);
    this.show();
  }

  private addTab(doc: DocRef, loc: DocLocation, save: boolean): Tab {
    const btn = h('div', { class: 'rd-tab', title: doc.path },
      h('span', { class: `badge ${doc.format}` }, BADGE[doc.format] ?? '?'),
      h('span', { class: 'rd-tab-name' }, doc.name),
      h('button', { class: 'rd-x', title: 'Close tab', onclick: (e: MouseEvent) => { e.stopPropagation(); this.closeTab(tab); } }, '✕'),
    );
    const tab: Tab = { id: uid(), doc, view: null, loc, btn };
    btn.addEventListener('pointerdown', (e) => { if (!(e.target as HTMLElement).closest('.rd-x')) this.activate(tab); });
    this.tabs.push(tab);
    this.tabsEl.append(btn);
    if (save) this.save();
    return tab;
  }

  private closeTab(tab: Tab) {
    tab.view?.destroy();
    tab.btn.remove();
    const i = this.tabs.indexOf(tab);
    this.tabs.splice(i, 1);
    if (this.active === tab) {
      this.active = null;
      const next = this.tabs[Math.min(i, this.tabs.length - 1)];
      if (next) this.activate(next); else { this.scroller.replaceChildren(); this.side.replaceChildren(); }
    }
    this.syncChrome();
    this.save();
  }

  private activate(tab: Tab) {
    if (this.active && this.active !== tab && this.active.view) {
      this.active.loc = this.active.view.location();
      this.active.view.destroy();
      this.active.view = null;
    }
    this.active = tab;
    for (const t of this.tabs) t.btn.classList.toggle('on', t === tab);
    if (!tab.view) {
      this.scroller.replaceChildren();
      this.side.replaceChildren();
      this.scroller.scrollTop = 0;
      const View = tab.doc.format === 'pdf' ? PdfView : tab.doc.format === 'cbz' ? CbzView : EpubView;
      const view = new View(tab.doc.path, this.scroller);
      tab.view = view;
      this.scroller.append(view.el);
      this.side.append(view.sidebar);
      this.el.classList.toggle('epub', tab.doc.format === 'epub');
      view.onChange = () => { if (this.active === tab) this.syncChrome(); this.reportProgress(tab); };
      this.status.textContent = 'Opening…';
      view.ready.then(() => {
        if (tab.loc && (tab.loc.page || tab.loc.cfi)) view.restore(tab.loc);
        this.syncChrome();
      }).catch((e) => {
        this.status.textContent = `Couldn't open this file: ${e?.message ?? e}`;
      });
    }
    this.syncChrome();
    this.save();
  }

  private reportProgress(tab: Tab) {
    clearTimeout(this.progressTimer);
    this.progressTimer = window.setTimeout(() => {
      if (tab.view) this.onProgress(tab.doc, tab.view.location());
      this.save();
    }, 600);
  }

  private setOpacity(v: number) {
    this.opacity = v;
    this.el.style.setProperty('--rd-op', String(v));
    this.opCtl.querySelector<HTMLInputElement>('input')!.value = String(v);
    this.opCtl.querySelector('.rd-op-val')!.textContent = Math.round(v * 100) + '%';
    this.opCtl.classList.toggle('on', v < 1);
    this.syncTrace();
    this.save();
  }

  /** Trace mode = the reader is showing a PDF below 100% opacity. */
  private syncTrace() {
    const pdf = this.active?.doc.format === 'pdf';
    this.opCtl.style.display = pdf ? '' : 'none';
    const on = this.isOpen && pdf && this.opacity < 1;
    this.el.classList.toggle('trace', on);
    if (on !== this.tracing) { this.tracing = on; this.onTrace(on); }
  }

  /** Annotation mode is on: while tracing, pointer input passes through the page to the canvas. */
  setPassThrough(on: boolean) { this.el.classList.toggle('pass', on); }

  private syncChrome() {
    this.syncTrace();
    const v = this.active?.view;
    this.empty.style.display = this.tabs.length ? 'none' : '';
    this.el.classList.toggle('has-doc', !!this.tabs.length);
    if (v) {
      const lbl = v.label();
      const [a, b] = lbl.includes(' / ') ? lbl.split(' / ') : [String(v.page()), String(v.pageCount())];
      if (document.activeElement !== this.pageInput) this.pageInput.value = a;
      this.pageTotal.textContent = this.active!.doc.format === 'epub' ? lbl : `/ ${b}`;
      this.pageInput.style.display = this.active!.doc.format === 'epub' ? 'none' : '';
      this.zoomLabel.textContent = Math.round(v.zoom * 100) + '%';
      this.status.textContent = this.snipping
        ? 'Drag a box on the page · release to drop it on the canvas · Esc to stop'
        : `${this.active!.doc.shelfName ? 'From ' + this.active!.doc.shelfName + ' · ' : ''}${this.active!.doc.name}`;
    }
    const a = this.active;
    this.pill.replaceChildren(icon('book', 15), h('span', { class: 'pill-title' }, 'Reader'),
      ...(a ? [h('span', { class: 'chip' }, `${a.doc.name}${a.view && a.doc.format !== 'epub' ? ' · p. ' + a.view.page() : ''}`)] : []),
      ...(this.tabs.length > 1 ? [h('span', { class: 'chip' }, `+${this.tabs.length - 1} tab${this.tabs.length > 2 ? 's' : ''}`)] : []),
      h('span', { class: 'pill-restore' }, 'Restore'));
  }

  private zoomBy(k: number) {
    const v = this.active?.view;
    if (v) v.setZoom(v.zoom * k);
  }

  // ───────────────────────── open menu ─────────────────────────

  private async openMenu(anchor: HTMLElement) {
    document.querySelector('.rd-menu')?.remove();
    const list = h('div', { class: 'rd-menu-list' });
    const search = h('input', { class: 'rd-menu-search', placeholder: 'Search documents', spellcheck: false });
    const menu = h('div', { class: 'rd-menu menu' },
      h('button', { class: 'menu-item', onclick: () => { close(); this.openFromDisk(); } }, icon('folder', 15), h('span', { class: 'menu-label' }, 'Open file from disk…')),
      h('div', { class: 'menu-sep' }), search, list);
    const close = () => { menu.remove(); window.removeEventListener('pointerdown', outside, true); };
    const outside = (e: PointerEvent) => { if (!menu.contains(e.target as Node)) close(); };
    document.body.append(menu);
    const r = anchor.getBoundingClientRect();
    menu.style.left = Math.min(r.left, innerWidth - 340) + 'px';
    menu.style.top = r.bottom + 6 + 'px';
    setTimeout(() => window.addEventListener('pointerdown', outside, true));
    let shelves: { shelfId: string; shelfName: string; docs: { path: string; name: string; format: string; id: string }[] }[] = [];
    try { shelves = await invoke('list_all_docs'); } catch { /* none */ }
    const cur = store.p;
    // the open shelf's in-memory docs are fresher than what's saved on disk
    if (cur?.docs && Object.keys(cur.docs).length) {
      shelves = shelves.filter((s) => s.shelfId !== cur.id);
      shelves.unshift({ shelfId: cur.id, shelfName: cur.name, docs: Object.values(cur.docs) });
    }
    const render = () => {
      const q = search.value.toLowerCase();
      list.replaceChildren();
      for (const s of shelves) {
        const docs = s.docs.filter((d) => !q || d.name.toLowerCase().includes(q));
        if (!docs.length) continue;
        list.append(h('div', { class: 'rd-menu-shelf' }, s.shelfName));
        for (const d of docs) {
          list.append(h('button', { class: 'menu-item', onclick: () => {
            close();
            this.open({ path: d.path, name: d.name, format: d.format as DocRef['format'], docId: d.id, shelfId: s.shelfId, shelfName: s.shelfName });
          } }, h('span', { class: `badge ${d.format}` }, BADGE[d.format]), h('span', { class: 'menu-label' }, d.name)));
        }
      }
      if (!list.childElementCount) list.append(h('div', { class: 'rd-menu-empty dim' }, shelves.length ? 'No match' : 'No documents in any shelf yet. Scan a folder of PDFs, EPUBs or CBZs into a shelf, or open a file from disk.'));
    };
    search.addEventListener('input', render);
    search.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Escape') close(); });
    render();
    search.focus();
  }

  private async openFromDisk() {
    const r = await openDialog({ multiple: true, filters: [{ name: 'Documents', extensions: ['pdf', 'epub', 'cbz'] }] });
    const paths = !r ? [] : Array.isArray(r) ? r : [r];
    for (const path of paths) {
      const format = docFormat(path);
      if (format) this.open({ path, name: basename(path).replace(/\.[^.]+$/, ''), format });
    }
  }

  // ───────────────────────── screenshot tool ─────────────────────────

  setSnip(on: boolean) {
    this.snipping = on && !!this.active?.view;
    this.el.classList.toggle('snipping', this.snipping);
    this.snipBtn.classList.toggle('on', this.snipping);
    this.box.style.display = 'none';
    this.syncChrome();
  }

  private dragSnip(e: PointerEvent) {
    if (!this.snipping || e.button !== 0) return;
    e.preventDefault();
    const r = this.overlay.getBoundingClientRect();
    const sx = e.clientX, sy = e.clientY;
    this.overlay.setPointerCapture(e.pointerId);
    const rect = () => new DOMRect(Math.min(sx, lx), Math.min(sy, ly), Math.abs(lx - sx), Math.abs(ly - sy));
    let lx = sx, ly = sy;
    const mv = (ev: PointerEvent) => {
      lx = clamp(ev.clientX, r.left, r.right);
      ly = clamp(ev.clientY, r.top, r.bottom);
      const q = rect();
      Object.assign(this.box.style, { display: 'block', left: q.left - r.left + 'px', top: q.top - r.top + 'px', width: q.width + 'px', height: q.height + 'px' });
      this.box.dataset.size = `${Math.round(q.width)} × ${Math.round(q.height)}`;
    };
    const up = async () => {
      this.overlay.removeEventListener('pointermove', mv);
      this.overlay.removeEventListener('pointerup', up);
      const q = rect();
      if (q.width < 8 || q.height < 8) { this.box.style.display = 'none'; return; }
      await this.capture(q);
    };
    this.overlay.addEventListener('pointermove', mv);
    this.overlay.addEventListener('pointerup', up);
  }

  private async capture(rect: DOMRect) {
    const tab = this.active, view = tab?.view, p = store.p;
    if (!tab || !view || !p) return;
    this.status.textContent = 'Capturing…';
    try {
      const s = await view.snip(rect);
      if (!s) { toast('Drag the box over a page'); return; }
      let out: { path: string; width: number; height: number };
      if (s.kind === 'blob') {
        const path = await api.saveAsset(p.id, new Uint8Array(await s.blob.arrayBuffer()), 'png');
        out = { path, width: s.width, height: s.height };
      } else {
        // hide our own overlay so it isn't in the picture, then have WebView2 render the region at 2×
        this.box.style.display = 'none';
        this.overlay.style.visibility = 'hidden';
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 40))));
        try {
          out = await invoke('capture_region', { projectId: p.id, x: s.rect.left, y: s.rect.top, w: s.rect.width, h: s.rect.height, scale: 2 });
        } finally {
          this.overlay.style.visibility = '';
        }
      }
      this.onSnip({ ...out, ref: { ...tab.doc, page: s.loc.page, cfi: s.loc.cfi } });
      this.box.classList.add('done');
      setTimeout(() => { this.box.classList.remove('done'); this.box.style.display = 'none'; }, 350);
    } catch (e) {
      toast(`Screenshot failed: ${e}`, 'error');
    } finally {
      this.syncChrome();
    }
  }

  // ───────────────────────── keys ─────────────────────────

  /** Keys while the reader has focus. */
  onKey(e: KeyboardEvent): boolean {
    if ((e.target as HTMLElement).tagName === 'INPUT') return false;
    const v = this.active?.view;
    let done = true;
    switch (e.key) {
      case 'Escape': if (this.snipping) this.setSnip(false); else this.hide(); break;
      case 's': case 'S': this.setSnip(!this.snipping); break;
      case 'ArrowRight': case 'PageDown': v?.next(); break;
      case 'ArrowLeft': case 'PageUp': v?.prev(); break;
      case '+': case '=': this.zoomBy(1.2); break;
      case '-': this.zoomBy(1 / 1.2); break;
      default: done = false;
    }
    if (done) { e.preventDefault(); e.stopPropagation(); }
    return done;
  }

  /** Is this event inside the reader window? */
  contains(t: EventTarget | null): boolean {
    return !!t && this.el.contains(t as Node);
  }
}
