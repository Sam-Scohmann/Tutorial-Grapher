import { listen } from '@tauri-apps/api/event';
import { open as openDialog, save as saveDialog } from '@tauri-apps/plugin-dialog';
import { api } from './api';
import { parseSubs, subtitles } from './subs';
import { store } from './store';
import type { Crop, GNode, Source } from './types';
import { modal, toast } from './ui';
import { basename, clamp, h, icon, uid } from './util';

/** Saving canvas items to files the user picks: clips, source videos, images, documents, notes, annotation PNGs. */

interface VideoOpts { audio: boolean; subs: boolean; annos: boolean }

/** Annotation strokes lying over an image node, renderable at the image's own pixel size. */
export interface ImageOverlay { count: number; w: number; h: number; svg: (w: number, h: number) => string }

/** What one canvas item becomes on disk, once the video options are known. */
interface Plan { name: string; ext: string; run: (dest: string, onPct: (pct: number) => void) => Promise<void> }

interface Item {
  label: string;
  video?: { src: Source; hasSubs: boolean };
  annotated?: boolean;
  plan: (o: VideoOpts) => Plan;
}

// ── helpers ──

const stem = (name: string) => name.replace(/\.[^.\\/]+$/, '');
const extOf = (p: string) => (/\.([^.\\/]+)$/.exec(p)?.[1] ?? '').toLowerCase();
const dirOf = (p: string) => p.replace(/[\\/][^\\/]*$/, '');
/** Windows-safe file name. */
const safe = (s: string) => s.replace(/[<>:"/\\|?*\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/[. ]+$/, '').slice(0, 120) || 'untitled';
const stamp = (t: number) => {
  const m = Math.floor(t / 60), s = Math.floor(t % 60);
  return `${m}m${String(s).padStart(2, '0')}s`;
};

let lastDir = '';
try { lastDir = localStorage.getItem('tg.exportDir') ?? ''; } catch { /* storage unavailable */ }
function rememberDir(path: string) {
  lastDir = dirOf(path);
  try { localStorage.setItem('tg.exportDir', lastDir); } catch { /* ignore */ }
}
/** Default Save-as path: in the last folder, numbered past files already there (always numbered when `always`). */
async function suggest(name: string, always = false): Promise<string> {
  if (!lastDir) return always ? name.replace(/(\.[^.]+)$/, ' 001$1') : name;
  try { return await api.freePath(lastDir, name, always); } catch { return `${lastDir}\\${name}`; }
}

/** SRT for `start..end`, re-timed so the clip starts at 0. */
async function srtFor(src: Source, start: number, end: number): Promise<string | null> {
  const path = src.subs?.[0];
  if (!path) return null;
  const cues = parseSubs(await api.readSubtitle(path));
  const ts = (t: number) => {
    const ms = Math.max(0, Math.round(t * 1000));
    const p = (n: number, l = 2) => String(n).padStart(l, '0');
    return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
  };
  const out = cues
    .filter((c) => c.e > start && c.s < end)
    .map((c, i) => `${i + 1}\n${ts(c.s - start)} --> ${ts(Math.min(end, c.e) - start)}\n${c.text}\n`);
  return out.length ? out.join('\n') : null;
}

/** Note HTML → plain text with its line breaks. */
function noteText(html: string): string {
  const d = document.createElement('div');
  d.innerHTML = html.replace(/<br\s*\/?>/gi, '\n').replace(/<\/(h1|h2|h3|p|div|li|blockquote|pre)>/gi, '$&\n');
  return (d.textContent ?? '').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

function videoPlan(src: Source, start: number, end: number, crop: Crop | null, name: string, o: VideoOpts): Plan {
  const full = start <= 0.01 && end >= src.duration - 0.05;
  // the whole video, untouched: a plain copy is faster and lossless
  if (full && !crop && o.audio && !(o.subs && src.subs?.length)) {
    const ext = extOf(src.path) || 'mp4';
    return { name: `${stem(name)}.${ext}`, ext, run: (dest) => api.copyFile(src.path, dest) };
  }
  return {
    name: `${stem(name)}.mp4`,
    ext: 'mp4',
    run: async (dest, onPct) => {
      const id = uid();
      const srt = o.subs ? await srtFor(src, start, end).catch(() => null) : null;
      progressListeners.set(id, onPct);
      current = id;
      try {
        await api.exportVideo({ id, src: src.path, start, end, full, crop, srcW: src.width, srcH: src.height, srt, audio: o.audio, dest });
      } finally {
        progressListeners.delete(id);
        if (current === id) current = null;
      }
    },
  };
}

function itemFor(n: GNode, overlay?: ImageOverlay): Item | null {
  if (n.kind === 'source' || n.kind === 'clip') {
    const src = store.source(n.sourceId);
    if (!src) return null;
    const hasSubs = !!src.subs?.length;
    if (n.kind === 'source') {
      return { label: src.name, video: { src, hasSubs }, plan: (o) => videoPlan(src, 0, src.duration, null, safe(stem(src.name)), o) };
    }
    const s = store.strip(n.stripId);
    if (!s) return null;
    const name = safe(`${stem(src.name)} - ${s.label || stamp(s.start)}`);
    return { label: s.label || `${src.name} · ${stamp(s.start)}`, video: { src, hasSubs }, plan: (o) => videoPlan(src, s.start, s.end, s.crop, name, o) };
  }
  if (n.kind === 'image' && n.path) {
    const path = n.path;
    const ext = extOf(path) || 'png';
    const base = n.sourceId && n.time !== undefined ? `${stem(store.source(n.sourceId)?.name ?? 'still')} @ ${stamp(n.time)}`
      : n.docRef ? `${n.docRef.name}${n.docRef.page ? ' p' + n.docRef.page : ''}`
      : n.name ? stem(n.name) : 'image';
    return {
      label: base,
      annotated: !!overlay,
      plan: (o) => {
        if (!overlay || !o.annos) return { name: `${safe(base)}.${ext}`, ext, run: (dest) => api.copyFile(path, dest) };
        // strokes drawn onto the picture at its full resolution
        const out = ext === 'jpg' || ext === 'jpeg' ? 'jpg' : 'png';
        return {
          name: `${safe(base)} - annotated.${out}`,
          ext: out,
          run: async (dest) => api.composeImage(path, await svgToPng(overlay.svg(overlay.w, overlay.h), overlay.w, overlay.h), dest),
        };
      },
    };
  }
  if (n.kind === 'doc') {
    const d = store.p?.docs?.[n.docId!];
    if (!d) return null;
    const ext = extOf(d.path) || d.format;
    return { label: d.name, plan: () => ({ name: `${safe(stem(basename(d.path)))}.${ext}`, ext, run: (dest) => api.copyFile(d.path, dest) }) };
  }
  if (n.kind === 'text') {
    const text = noteText(n.html ?? '');
    if (!text.trim()) return null;
    const first = safe(text.split('\n')[0].slice(0, 40));
    return {
      label: first,
      plan: () => ({ name: `${first}.txt`, ext: 'txt', run: (dest) => api.writeFile(dest, new TextEncoder().encode(text.replace(/\n/g, '\r\n'))) }),
    };
  }
  return null;
}

// ── progress ──

const progressListeners = new Map<string, (pct: number) => void>();
let current: string | null = null;
listen<{ id: string; pct: number }>('export-progress', ({ payload }) => progressListeners.get(payload.id)?.(payload.pct));

/** Bottom-right card showing a running export, with Cancel. */
function progressCard(title: string) {
  let host = document.querySelector<HTMLElement>('.exports');
  if (!host) { host = h('div', { class: 'exports' }); document.body.append(host); }
  let cancelled = false;
  const nm = h('span', { class: 'ex-name' });
  const pct = h('span', { class: 'ex-pct mono' });
  const fill = h('div', { class: 'ex-fill' });
  const card = h('div', { class: 'ex-card' },
    h('div', { class: 'ex-row' }, icon('save', 14, 1.7), h('span', { class: 'ex-title' }, title),
      h('button', { class: 'btn xs ghost', onclick: () => { cancelled = true; if (current) api.cancelExport(current); } }, 'Cancel')),
    h('div', { class: 'ex-row' }, nm, pct),
    h('div', { class: 'ex-bar' }, fill),
  );
  host.append(card);
  requestAnimationFrame(() => card.classList.add('in'));
  return {
    get cancelled() { return cancelled; },
    step(name: string, p: number | null) {
      nm.textContent = name;
      pct.textContent = p === null ? '' : `${Math.round(p)}%`;
      fill.style.width = (p ?? 0) + '%';
      fill.classList.toggle('busy', p === null);
    },
    done() { card.classList.remove('in'); setTimeout(() => card.remove(), 200); },
  };
}

// ── dialogs ──

/** Audio / subtitle / annotation choices. Null = cancelled. */
async function saveOptions(items: Item[]): Promise<VideoOpts | null> {
  const videos = items.filter((i) => i.video);
  const drawn = items.filter((i) => i.annotated);
  const anySubs = videos.some((i) => i.video!.hasSubs);
  const audio = h('input', { type: 'checkbox', checked: true });
  const subs = h('input', { type: 'checkbox', checked: anySubs && subtitles.on, disabled: !anySubs });
  const annos = h('input', { type: 'checkbox', checked: true });
  const what = items.length === 1 ? items[0].label
    : [videos.length && `${videos.length} video${videos.length > 1 ? 's' : ''}`, items.length - videos.length && `${items.length - videos.length} other item${items.length - videos.length > 1 ? 's' : ''}`].filter(Boolean).join(' and ');
  const r = await modal((close) => {
    const ok = h('button', { class: 'btn pri', onclick: () => close({ audio: audio.checked, subs: subs.checked, annos: annos.checked }) }, items.length > 1 ? 'Choose folder…' : 'Save as…');
    setTimeout(() => ok.focus(), 30);
    return h('div', { class: 'modal' },
      h('div', { class: 'modal-title' }, items.length > 1 ? `Save ${items.length} items` : videos.length ? 'Save video' : 'Save image'),
      h('div', { class: 'modal-body' }, what, '.', videos.length ? ' Videos are rendered at full resolution with their crop.' : ''),
      videos.length ? h('label', { class: 'ex-opt' }, audio, 'Include audio') : null,
      videos.length ? h('label', { class: 'ex-opt' + (anySubs ? '' : ' off'), title: anySubs ? '' : 'No subtitle file was found next to the video' }, subs,
        'Burn in subtitles', anySubs ? null : h('span', { class: 'dim' }, ' · none found')) : null,
      drawn.length ? h('label', { class: 'ex-opt' }, annos, 'Draw annotations onto ' + (drawn.length > 1 ? `${drawn.length} images` : 'the image'), h('span', { class: 'dim' }, ' · full resolution')) : null,
      h('div', { class: 'modal-actions' }, h('button', { class: 'btn', onclick: () => close(null) }, 'Cancel'), ok),
    );
  });
  return (r as VideoOpts | null) ?? null;
}

/** Run plans one after another with a progress card. */
async function runAll(jobs: { plan: Plan; dest: string; label: string }[]) {
  const card = progressCard(jobs.length > 1 ? `Saving ${jobs.length} items` : 'Saving');
  let ok = 0, failed = 0;
  for (const [i, j] of jobs.entries()) {
    if (card.cancelled) break;
    const prefix = jobs.length > 1 ? `${i + 1}/${jobs.length} · ` : '';
    card.step(prefix + j.label, j.plan.ext === 'mp4' ? 0 : null);
    try {
      await j.plan.run(j.dest, (p) => card.step(prefix + j.label, p));
      ok++;
    } catch (e) {
      if (String(e) === 'cancelled' || card.cancelled) break;
      failed++;
      toast(`Could not save ${j.label}: ${e}`, 'error', 6000);
    }
  }
  card.done();
  if (card.cancelled) toast('Save cancelled');
  else if (ok) toast(jobs.length > 1 ? `Saved ${ok} item${ok > 1 ? 's' : ''}${failed ? `, ${failed} failed` : ''}` : `Saved ${basename(jobs[0].dest)}`, failed ? 'error' : 'ok');
}

/** Save the given canvas nodes: one item → Save-as dialog, several → into a folder. */
export async function exportNodes(nodes: GNode[], overlays = new Map<string, ImageOverlay>()) {
  const items = nodes.map((n) => itemFor(n, overlays.get(n.id))).filter(Boolean) as Item[];
  if (!items.length) { toast(nodes.length ? 'Nothing in the selection can be saved' : 'Select something to save'); return; }
  let opts: VideoOpts = { audio: true, subs: subtitles.on, annos: true };
  if (items.some((i) => i.video || i.annotated)) {
    const o = await saveOptions(items);
    if (!o) return;
    opts = o;
  }
  const plans = items.map((i) => ({ plan: i.plan(opts), label: i.label }));
  if (plans.length === 1) {
    const { plan, label } = plans[0];
    const dest = await saveDialog({ defaultPath: await suggest(plan.name), filters: [{ name: plan.ext.toUpperCase(), extensions: [plan.ext] }] });
    if (!dest) return;
    rememberDir(dest);
    await runAll([{ plan, dest, label }]);
    return;
  }
  const dir = await openDialog({ directory: true, defaultPath: lastDir || undefined, title: `Save ${plans.length} items to…` });
  if (!dir || Array.isArray(dir)) return;
  rememberDir(dir + '\\x');
  const jobs = [];
  const taken = new Set<string>();
  for (const { plan, label } of plans) {
    // names unique within the batch as well as on disk
    let name = plan.name, k = 2;
    while (taken.has(name.toLowerCase())) name = `${stem(plan.name)} ${String(k++).padStart(3, '0')}.${plan.ext}`;
    taken.add(name.toLowerCase());
    jobs.push({ plan, label, dest: await api.freePath(dir, name) });
  }
  await runAll(jobs);
}

// ── annotations → transparent PNG ──

/** Ask for the output size (suggested `w`×`h`, aspect locked). Null = cancelled. */
async function pngSize(worldW: number, worldH: number, count: number): Promise<{ w: number; h: number } | null> {
  const MAX = 16384;
  const long = Math.max(worldW, worldH);
  const sugK = clamp(2, 1024 / long, 4096 / long);
  const aspect = worldW / worldH;
  const W = h('input', { class: 'field ex-num', type: 'number', min: 1, max: MAX });
  const H = h('input', { class: 'field ex-num', type: 'number', min: 1, max: MAX });
  const warn = h('div', { class: 'ex-warn' });
  const presets = h('div', { class: 'ex-presets' });
  const set = (w: number) => {
    w = Math.round(clamp(w, 1, MAX));
    let hh = Math.round(w / aspect);
    if (hh > MAX) { hh = MAX; w = Math.round(hh * aspect); }
    W.value = String(w);
    H.value = String(Math.max(1, hh));
    check();
  };
  const check = () => {
    const w = +W.value, hh = +H.value;
    const bad = !(w >= 1 && hh >= 1) || w * hh > 268_000_000;
    warn.textContent = bad ? 'Too large — keep it under about 16000 × 16000.' : '';
    for (const b of presets.children) b.classList.toggle('on', Math.abs(+(b as HTMLElement).dataset.k! * worldW - w) < 1);
    return !bad;
  };
  for (const [label, k] of [['1×', 1], ['2×', 2], ['4×', 4], ['Suggested', sugK]] as [string, number][]) {
    presets.append(h('button', { class: 'btn xs', dataset: { k: String(k) }, onclick: () => set(worldW * k) }, label));
  }
  W.addEventListener('input', () => { if (+W.value > 0) { H.value = String(Math.max(1, Math.round(+W.value / aspect))); check(); } });
  H.addEventListener('input', () => { if (+H.value > 0) { W.value = String(Math.max(1, Math.round(+H.value * aspect))); check(); } });
  set(worldW * sugK);
  const sugW = W.value, sugH = H.value;
  const r = await modal((close) => {
    const submit = () => { if (check()) close({ w: +W.value, h: +H.value }); };
    for (const f of [W, H]) f.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') submit(); });
    setTimeout(() => { W.focus(); W.select(); }, 30);
    return h('div', { class: 'modal' },
      h('div', { class: 'modal-title' }, 'Save annotations as PNG'),
      h('div', { class: 'modal-body' }, `${count} stroke${count > 1 ? 's' : ''} on a transparent background. Suggested size ${sugW} × ${sugH} px — keep it or type your own.`),
      h('div', { class: 'ex-size' }, W, h('span', { class: 'dim' }, '×'), H, h('span', { class: 'dim' }, 'px')),
      presets,
      warn,
      h('div', { class: 'modal-actions' }, h('button', { class: 'btn', onclick: () => close(null) }, 'Cancel'), h('button', { class: 'btn pri', onclick: submit }, 'Save PNG…')),
    );
  });
  return (r as { w: number; h: number } | null) ?? null;
}

/** Rasterise an SVG document to PNG bytes. */
async function svgToPng(svg: string, w: number, hgt: number): Promise<Uint8Array> {
  const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = w;
    c.height = hgt;
    const g = c.getContext('2d');
    if (!g) throw new Error('image too large');
    g.drawImage(img, 0, 0, w, hgt);
    const blob = await new Promise<Blob | null>((res) => c.toBlob(res, 'image/png'));
    if (!blob) throw new Error('image too large');
    return new Uint8Array(await blob.arrayBuffer());
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Ask for a size and a file, then write the strokes as a transparent PNG. `svg(w, h)` builds the document. */
export async function exportAnnotations(svg: (w: number, h: number) => string, worldW: number, worldH: number, count: number) {
  const size = await pngSize(worldW, worldH, count);
  if (!size) return;
  const name = safe(`${store.p?.name ?? 'Annotations'} - annotations`) + '.png';
  const dest = await saveDialog({ defaultPath: await suggest(name, true), filters: [{ name: 'PNG image', extensions: ['png'] }] });
  if (!dest) return;
  rememberDir(dest);
  const card = progressCard('Saving PNG');
  card.step(`${size.w} × ${size.h}`, null);
  try {
    await api.writeFile(dest, await svgToPng(svg(size.w, size.h), size.w, size.h));
    toast(`Saved ${basename(dest)}`, 'ok');
  } catch (e) {
    toast(`Could not save the PNG: ${e}`, 'error', 6000);
  } finally {
    card.done();
  }
}
