import '@fontsource-variable/inter';
import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/jetbrains-mono/500.css';
import './style.css';

import { getCurrentWebview } from '@tauri-apps/api/webview';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { api } from './api';
import { CanvasView } from './canvas';
import { MarkerEditor } from './editor';
import { LibraryView } from './library';
import { onRenderState, renderState, queueRenders } from './render';
import { store } from './store';
import { promptBox, toast } from './ui';
import { openSettings } from './settings';
import { h, icon, isTyping } from './util';

const win = getCurrentWindow();

// ── shell ──
const crumbs = h('div', { class: 'tb-crumbs' });
const renderPill = h('div', { class: 'render-pill' });
const saveDot = h('span', { class: 'save-dot', title: 'All changes saved' });
const titlebar = h('div', { class: 'titlebar', 'data-tauri-drag-region': true },
  h('div', { class: 'tb-logo' }, icon('logo', 18, 1.2)),
  h('span', { class: 'tb-app' }, 'Tutorial Grapher'),
  crumbs,
  h('div', { class: 'grow', 'data-tauri-drag-region': true }),
  renderPill,
  saveDot,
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

/** Keys go to whichever surface was clicked last: the canvas or the editor drawer. */
let surface: 'canvas' | 'editor' = 'canvas';
window.addEventListener('pointerdown', (e) => { surface = editor.el.contains(e.target as Node) ? 'editor' : 'canvas'; }, true);

canvas.onEditMarkers = (sourceId, stripId) => {
  surface = 'editor';
  editor.open(sourceId, stripId);
  canvas.revealFor(sourceId, stripId, editor.el.offsetHeight);
};
editor.onClose = () => canvas.el.focus({ preventScroll: true });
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
  );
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

const showSettings = () => openSettings();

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
  if (e.ctrlKey && k === 's') { e.preventDefault(); store.flush(); toast('Saved', 'ok', 1200); return; }
  if (isTyping(e)) return;
  const handled = editor.isOpen && surface === 'editor' ? editor.onKey(e) : canvas.onKey(e);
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
    if (mode === 'canvas') canvas.dropPaths(paths, x, y);
    else library.fromFolder(paths[0]).then(() => { if (paths.length > 1) toast('Created a shelf from the first item; drop the rest onto its canvas'); });
  }
});

win.onCloseRequested(async () => { await store.flush(); });
window.addEventListener('contextmenu', (e) => { if (!isTyping(e)) e.preventDefault(); });

if (import.meta.env.DEV) (window as any).__tg = { store, library, canvas, editor, openProject, goLibrary };

goLibrary();
