import { store } from './store';
import type { GNode } from './types';

/** Linked playback: the canvas links between video nodes are the "what's next" graph. */

const isVideo = (n: GNode | undefined): n is GNode => n?.kind === 'source' || n?.kind === 'clip';

/** The canvas node that stands for what the editor shows: the strip's clip node, else the source node. */
export function videoNodeFor(sourceId: string, stripId?: string): GNode | undefined {
  const nodes = store.p?.graph.nodes ?? [];
  if (stripId) {
    const clip = nodes.find((n) => n.kind === 'clip' && n.stripId === stripId);
    if (clip) return clip;
  }
  return nodes.find((n) => n.kind === 'source' && n.sourceId === sourceId && !n.ref);
}

function linked(id: string, dir: 'out' | 'in'): GNode[] {
  const p = store.p;
  if (!p) return [];
  // a source and its in-group copies are one video: links on either count
  const me = store.node(id);
  const same = new Set([id]);
  if (me?.kind === 'source') for (const n of p.graph.nodes) if (n.kind === 'source' && n.sourceId === me.sourceId) same.add(n.id);
  const seen = new Set<string>();
  const out: GNode[] = [];
  for (const l of p.graph.links) {
    const other = dir === 'out' ? (same.has(l.from) ? l.to : null) : (same.has(l.to) ? l.from : null);
    if (!other || same.has(other)) continue;
    let n = store.node(other);
    if (n?.ref) n = store.sourceNode(n.sourceId!) ?? n;
    if (!isVideo(n) || same.has(n.id) || seen.has(n.id)) continue;
    seen.add(n.id);
    out.push(n);
  }
  return out;
}

/** Video nodes this one links to, in the order the links were made. */
export const nextOf = (id: string | null) => (id ? linked(id, 'out') : []);
/** Video nodes that link to this one. */
export const prevOf = (id: string | null) => (id ? linked(id, 'in') : []);

/** Display name of a video node. */
export function nodeLabel(n: GNode): string {
  const src = store.source(n.sourceId);
  if (n.kind === 'clip') return store.strip(n.stripId)?.label || `${src?.name ?? 'Clip'}`;
  return src?.name ?? 'Video';
}

/** Length in seconds of what the node plays. */
export function nodeLength(n: GNode): number {
  if (n.kind === 'clip') { const s = store.strip(n.stripId); return s ? s.end - s.start : 0; }
  return store.source(n.sourceId)?.duration ?? 0;
}
