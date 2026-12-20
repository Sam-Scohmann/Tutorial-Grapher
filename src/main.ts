import '@fontsource-variable/inter';
import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/jetbrains-mono/500.css';
import './style.css';

import { getCurrentWebview } from '@tauri-apps/api/webview';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { api } from './api';
import { CanvasView } from './canvas';
import { Reader } from './reader/reader';
import { MarkerEditor } from './editor';
import { LibraryView } from './library';
import { onRenderState, renderState, queueRenders } from './render';
import { store } from './store';
import { onPanelsMoved, panelsMoved, resetPanels } from './panels';
import { promptBox, toast } from './ui';
import { openSettings } from './settings';
import { GRAPHITE, presetName, themePicker } from './theme';
import { h, icon, isTyping } from './util';

const win = getCurrentWindow();

// ── shell ──
const crumbs = h('div', { class: 'tb-crumbs' });
const renderPill = h('div', { class: 'render-pill' });
const saveDot = h('span', { class: 'save-dot', title: 'All changes saved' });
const layoutBtn = h('button', { class: 'ib layout-reset' + (panelsMoved() ? ' moved' : ''), title: 'Reset panel layout: put every panel back in its default place', onclick: () => resetPanels() }, icon('layout', 16));
onPanelsMoved((moved) => layoutBtn.classList.toggle('moved', moved));
const titlebar = h('div', { class: 'titlebar', 'data-tauri-drag-region': true },
  h('div', { class: 'tb-logo' }, icon('logo', 18, 1.2)),
  h('span', { class: 'tb-app' }, 'Tutorial Grapher'),
  crumbs,
  h('div', { class: 'grow', 'data-tauri-drag-region': true }),
  renderPill,
  saveDot,
  layoutBtn,
  h('button', { class: 'ib', title: 'Settings', onclick: () => showSettings() }, icon('gear', 16)),
  h('div', { class: 'wc' },
    h('button', { class: 'wc-btn', onclick: () => win.minimize() }, icon('min', 14, 1.2)),
    h('button', { class: 'wc-btn', onclick: () => win.toggleMaximize() }, icon('max', 14, 1.2)),
    h('button', { class: 'wc-btn close', onclick: async () => { await store.flush(); win.close(); } }, icon('close', 14, 1.2)),
  ),
);
const stage = h('div', { class: 'stage-root' });
document.getElementById('app')!.append(titlebar, stage);

const library = new LibraryView();
const canvas = new CanvasView();
const editor = new MarkerEditor();
const work = h('div', { class: 'work' }, canvas.el, editor.el);
const reader = new Reader(work);

// reader ⇄ canvas
canvas.onOpenDoc = (ref) => reader.open(ref, ref.page || ref.cfi ? { page: ref.page, cfi: ref.cfi } : undefined);
canvas.onToggleReader = () => reader.toggle();
// trace mode: strokes render above a see-through PDF, and pen input passes through it
reader.onTrace = (on) => canvas.setTrace(on);
canvas.onAnnotate = (on) => reader.setPassThrough(on);
canvas.readerRect = () => (reader.isOpen ? reader.el.getBoundingClientRect() : null);
reader.onSnip = (s) => canvas.addSnippet(s.path, s.width, s.height, s.ref);
reader.onProgress = (ref, loc) => {
  const doc = Object.values(store.p?.docs ?? {}).find((d) => d.path.toLowerCase() === ref.path.toLowerCase());
  if (!doc) return;
  doc.progress = { page: loc.page, cfi: loc.cfi, pct: loc.pct };
  store.touch();
  store.emit('docs');
};
new MutationObserver(() => canvas.setReaderOpen(reader.isOpen)).observe(reader.el, { attributes: true, attributeFilter: ['class'] });

/** Keys go to whichever surface was clicked last: the canvas or the editor drawer. */
let surface: 'canvas' | 'editor' | 'reader' = 'canvas';
window.addEventListener('pointerdown', (e) => {
  surface = reader.contains(e.target) ? 'reader' : editor.el.contains(e.target as Node) ? 'editor' : 'canvas';
}, true);

canvas.onEditMarkers = (sourceId, stripId) => {
  surface = 'editor';
  editor.open(sourceId, stripId);
  canvas.revealFor(sourceId, stripId, editor.el.offsetHeight);
};
editor.onClose = () => canvas.el.focus({ preventScroll: true });
editor.onNavigate = (sourceId, stripId) => canvas.revealFor(sourceId, stripId, editor.el.offsetHeight);
editor.onStill = (sourceId, path, time, w, hgt) => canvas.addStill(sourceId, path, time, w, hgt);

let mode: 'library' | 'canvas' = 'library';

function setCrumbs() {
  crumbs.replaceChildren();
  if (mode === 'library' || !store.p) {
    crumbs.append(h('span', { class: 'sep' }, '/'), h('span', { class: 'cur' }, 'Shelves'));
    return;
  }
  const name = h('span', { class: 'cur', title: 'Double-click to rename' }, store.p.name);
  name.addEventListener('dblclick', async () => {
    const n = await promptBox('Rename shelf', store.p!.name, 'Rename');
    if (n && store.p) { store.p.name = n; store.touch(); setCrumbs(); }
  });
  crumbs.append(
    h('span', { class: 'sep' }, '/'),
    h('button', { class: 'crumb-link', onclick: () => goLibrary() }, 'Shelves'),
    h('span', { class: 'sep' }, '/'),
    name,
    themeDot(),
  );
}

/** Title-bar dot showing the shelf's canvas theme; opens the theme picker. */
function themeDot(): HTMLElement {
  const dot = h('span');
  const paint = () => {
    const t = store.p?.theme ?? GRAPHITE;
    dot.style.background = `conic-gradient(${t.bg} 0 50%, ${t.accent} 0 100%)`;
    btn.title = `Canvas theme: ${presetName(store.p?.theme)}`;
  };
  const btn: HTMLElement = h('button', {
    class: 'tb-theme',
    onclick: () => {
      if (!store.p) return;
      btn.classList.add('on');
      themePicker(btn, store.p.theme, (t) => {
        if (!store.p) return;
        store.p.theme = t;
        canvas.themeChanged();
        paint();
        store.touch();
      }, () => btn.classList.remove('on'));
    },
  }, dot);
  paint();
  return btn;
}

async function goLibrary() {
  editor.close();
  canvas.hide();
  await store.close();
  mode = 'library';
  stage.replaceChildren(library.el);
  setCrumbs();
  library.refresh();
}

async function openProject(id: string, importPaths?: string[]) {
  try {
    const p = await api.loadProject(id);
    store.open(p);
    // shelves made before subtitle support: look for sidecar .srt/.vtt once
    const missing = Object.values(p.sources).filter((s) => s.subs === undefined);
    if (missing.length) {
      api.findSubtitles(missing.map((s) => s.path)).then((r) => {
        missing.forEach((s, i) => { s.subs = r[i] ?? []; });
        store.touch();
      }).catch(() => {});
    }
  } catch (e) {
    toast(`Could not open shelf: ${e}`, 'error');
    return;
  }
  mode = 'canvas';
  canvas.scope = null;
  stage.replaceChildren(work);
  setCrumbs();
  canvas.show();
  queueRenders();
  if (importPaths?.length) {
    const r = canvas.el.getBoundingClientRect();
    canvas.dropPaths(importPaths, r.left + 80, r.top + 120);
  }
}

library.onOpen = (id, paths) => openProject(id, paths);

const showSettings = () => openSettings(() => { if (mode === 'library') library.refresh(); });

// ── render + save status ──
onRenderState(() => {
  renderPill.classList.toggle('on', renderState.active);
  renderPill.replaceChildren(
    h('span', { class: 'rp-dot' }),
    h('span', null, 'Rendering clips'),
    h('div', { class: 'rp-bar' }, h('div', { class: 'rp-fill' })),
    h('span', { class: 'mono dim' }, `${renderState.left} left`),
  );
});
store.on((r) => {
  if (r === 'save-state') {
    saveDot.className = 'save-dot ' + store.saveState;
    saveDot.title = store.saveState === 'saved' ? 'All changes saved' : 'Saving…';
  }
});

// ── keyboard ──
window.addEventListener('keydown', (e) => {
  if (mode !== 'canvas' || !store.p) return;
  const k = e.key.toLowerCase();
  if (e.ctrlKey && !isTyping(e)) {
    if (k === 'z' && !e.shiftKey) { e.preventDefault(); store.undo(); return; }
    if (k === 'y' || (k === 'z' && e.shiftKey)) { e.preventDefault(); store.redo(); return; }
  }
  if (e.ctrlKey && k === 's' && e.shiftKey) { e.preventDefault(); canvas.exportSelection(); return; }
  if (e.ctrlKey && k === 's') { e.preventDefault(); store.flush(); toast('Saved', 'ok', 1200); return; }
  if (isTyping(e)) return;
  const handled = reader.isOpen && surface === 'reader' ? reader.onKey(e)
    : editor.isOpen && surface === 'editor' ? editor.onKey(e)
    : canvas.onKey(e);
  if (handled) e.preventDefault();
});
window.addEventListener('keyup', (e) => canvas.onKeyUp(e));

// ── paste screenshots ──
window.addEventListener('paste', (e) => {
  if (mode !== 'canvas' || !store.p || isTyping(e)) return;
  const file = [...(e.clipboardData?.items ?? [])].find((i) => i.kind === 'file' && i.type.startsWith('image/'))?.getAsFile();
  if (!file) return;
  e.preventDefault();
  canvas.pasteImage(file);
});

// ── OS drag & drop ──
getCurrentWebview().onDragDropEvent((ev) => {
  const t = ev.payload.type;
  if (t === 'enter' || t === 'over') document.body.classList.add('drag-over');
  else if (t === 'leave') document.body.classList.remove('drag-over');
  else if (t === 'drop') {
    document.body.classList.remove('drag-over');
    const paths = ev.payload.paths;
    if (!paths.length) return;
    const dpr = devicePixelRatio || 1;
    const x = ev.payload.position.x / dpr;
    const y = ev.payload.position.y / dpr;
    const shelves = paths.filter((p) => p.toLowerCase().endsWith('.tgshelf'));
    const rest = paths.filter((p) => !p.toLowerCase().endsWith('.tgshelf'));
    if (shelves.length) {
      (async () => {
        if (mode === 'canvas') await goLibrary();
        for (const f of shelves) await library.importFile(f);
      })();
      return;
    }
    // a lone document opens in the reader; anything else lands on the canvas
    if (mode === 'canvas' && rest.length === 1 && /\.(pdf|epub|cbz)$/i.test(rest[0]) && reader.contains(document.elementFromPoint(x, y))) {
      const f = rest[0];
      reader.open({ path: f, name: f.split(/[\\/]/).pop()!.replace(/\.[^.]+$/, ''), format: f.split('.').pop()!.toLowerCase() as 'pdf' });
      return;
    }
    if (mode === 'canvas') canvas.dropPaths(rest, x, y);
    else library.fromFolder(rest[0]).then(() => { if (rest.length > 1) toast('Created a shelf from the first item; drop the rest onto its canvas'); });
  }
});

win.onCloseRequested(async () => { await store.flush(); });
window.addEventListener('contextmenu', (e) => { if (!isTyping(e)) e.preventDefault(); });

if (import.meta.env.DEV) (window as any).__tg = { store, library, canvas, editor, reader, openProject, goLibrary };

goLibrary();
