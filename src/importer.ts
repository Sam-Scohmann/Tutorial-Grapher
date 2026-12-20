import { listen } from '@tauri-apps/api/event';
import { api, type Probe } from './api';
import { store } from './store';
import type { Doc, GFrame, GNode, Source } from './types';
import { docFormat } from './reader/view';
import { PALETTE, h, hash, uid } from './util';
import { toast } from './ui';

const NODE_W = 260;
const GAP = 44;
const PAD = 28;
const FOOT = 48;
const FRAME_GAP = 120;
const ROW_LIMIT = 2600;

let pill: HTMLElement | null = null;
function scanPill(text: string | null) {
  if (text === null) { pill?.remove(); pill = null; return; }
  if (!pill) { pill = h('div', { class: 'scan-pill' }); document.body.append(pill); }
  pill.textContent = text;
}

/**
 * Scan dropped/chosen paths and lay them out on the canvas at `at` (world coords) in `scope`.
 * Folders become chapter frames, loose files plain nodes. Returns the new node ids.
 */
export async function importPaths(paths: string[], at: { x: number; y: number }, scope: string | null): Promise<string[]> {
  const p = store.p;
  if (!p || !paths.length) return [];
  scanPill('Scanning…');
  const un = await listen<{ done: number; total: number }>('scan-progress', (e) => scanPill(`Scanning ${e.payload.done} / ${e.payload.total}`));
  let chapters;
  try {
    chapters = await api.scanPaths(paths);
  } catch (e) {
    toast(String(e), 'error');
    return [];
  } finally {
    un();
    scanPill(null);
  }

  const created: string[] = [];
  let skipped = 0;
  let cx = at.x;
  let cy = at.y;
  let rowH = 0;
  let colorIdx = p.graph.frames.length;
  let changed = false;

  for (const ch of chapters) {
    type Item = { src?: Source; img?: Probe; doc?: Doc; aspect: number; foot: number };
    const fresh: Item[] = [];
    for (const v of ch.videos) {
      const id = hash(v.path.toLowerCase());
      if (store.sourceNode(id)) { skipped++; continue; }
      const src: Source = { id, path: v.path, name: v.name, duration: v.duration, width: v.width, height: v.height, chapter: ch.name, subs: v.subs ?? [] };
      fresh.push({ src, aspect: aspectOf(v), foot: FOOT });
    }
    for (const d of ch.docs ?? []) {
      const format = docFormat(d.path);
      if (!format) continue;
      const id = hash(d.path.toLowerCase());
      if (p.graph.nodes.some((n) => n.kind === 'doc' && n.docId === id && n.parent === scope)) { skipped++; continue; }
      const doc: Doc = p.docs?.[id] ?? { id, path: d.path, name: d.name, format, chapter: ch.name };
      fresh.push({ doc, aspect: doc.aspect ?? 0.72, foot: FOOT });
    }
    for (const im of ch.images ?? []) {
      if (p.graph.nodes.some((n) => n.kind === 'image' && n.parent === scope && n.path === im.path)) { skipped++; continue; }
      fresh.push({ img: im, aspect: aspectOf(im), foot: 0 });
    }
    if (!fresh.length) continue;
    if (!changed) { store.checkpoint(); changed = true; }

    const n = fresh.length;
    const cols = Math.min(n, n <= 4 ? 2 : n <= 9 ? 3 : 4);
    const rows = Math.ceil(n / cols);
    const heights: number[] = [];
    for (let r = 0; r < rows; r++) {
      let m = 0;
      for (let c = 0; c < cols; c++) {
        const it = fresh[r * cols + c];
        if (it) m = Math.max(m, NODE_W / it.aspect + it.foot);
      }
      heights.push(m);
    }
    const framed = ch.name !== '';
    const pad = framed ? PAD : 0;
    const fw = pad * 2 + cols * NODE_W + (cols - 1) * GAP;
    const fh = pad * 2 + heights.reduce((a, b) => a + b, 0) + (rows - 1) * GAP;
    if (cx > at.x && cx + fw > at.x + ROW_LIMIT) {
      cx = at.x;
      cy += rowH + FRAME_GAP;
      rowH = 0;
    }

    let frame: GFrame | null = null;
    if (framed) {
      frame = { id: uid(), parent: scope, x: cx, y: cy, w: fw, h: fh, color: PALETTE[colorIdx++ % (PALETTE.length - 1)], title: ch.name };
      p.graph.frames.push(frame);
    }
    let y = cy + pad;
    const videos: string[] = [];
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const it = fresh[r * cols + c];
        if (!it) continue;
        const base = { id: uid(), parent: scope, x: cx + pad + c * (NODE_W + GAP), y, w: NODE_W, h: NODE_W / it.aspect, aspect: it.aspect, frameId: frame?.id ?? null };
        let node: GNode;
        if (it.doc) {
          p.docs ??= {};
          p.docs[it.doc.id] = it.doc;
          node = { ...base, kind: 'doc', docId: it.doc.id, w: NODE_W * 0.7, h: (NODE_W * 0.7) / it.aspect };
        } else if (it.src) {
          p.sources[it.src.id] = it.src;
          node = { ...base, kind: 'source', sourceId: it.src.id };
          videos.push(node.id);
        } else {
          node = { ...base, kind: 'image', path: it.img!.path, name: it.img!.name };
        }
        p.graph.nodes.push(node);
        created.push(node.id);
      }
      y += heights[r] + GAP;
    }
    // a folder's videos are a sequence: link them in order (chapters stay separate)
    if (framed) for (let i = 1; i < videos.length; i++) p.graph.links.push({ id: uid(), from: videos[i - 1], to: videos[i] });
    cx += fw + FRAME_GAP;
    rowH = Math.max(rowH, fh);
  }

  // a shelf that only ever received documents is a document shelf
  if (changed && !p.kind) p.kind = Object.keys(p.sources).length ? 'video' : p.docs && Object.keys(p.docs).length ? 'docs' : undefined;
  if (changed) store.commit('import');
  if (created.length) toast(`Added ${created.length} item${created.length > 1 ? 's' : ''}${skipped ? ` · ${skipped} already on canvas` : ''}`, 'ok');
  else if (skipped) toast(`${skipped} item${skipped > 1 ? 's are' : ' is'} already on the canvas`);
  else toast('No videos or images found there', 'error');
  return created;
}

function aspectOf(s: { width: number; height: number }): number {
  return s.width && s.height ? s.width / s.height : 16 / 9;
}
