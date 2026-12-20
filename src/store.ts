import { api } from './api';
import type { GNode, Project, Source, Strip } from './types';
import { hash, uid } from './util';

type Listener = (reason: string) => void;

/**
 * Holds the open project. Mutations happen in place; callers bracket them with
 * `checkpoint()` (undo snapshot, before) and `commit()` (save + notify, after).
 */
class Store {
  p: Project | null = null;
  saveState: 'saved' | 'saving' | 'dirty' = 'saved';
  private subs = new Set<Listener>();
  private undoStack: string[] = [];
  private redoStack: string[] = [];
  private timer = 0;

  open(p: Project) {
    this.p = normalize(p);
    this.undoStack = [];
    this.redoStack = [];
    this.emit('open');
  }

  async close() {
    await this.flush();
    this.p = null;
    this.emit('close');
  }

  on(fn: Listener): () => void {
    this.subs.add(fn);
    return () => this.subs.delete(fn);
  }

  emit(reason: string) {
    for (const fn of this.subs) fn(reason);
  }

  checkpoint() {
    if (!this.p) return;
    this.undoStack.push(JSON.stringify(this.p));
    if (this.undoStack.length > 150) this.undoStack.shift();
    this.redoStack = [];
  }

  /** Persist + notify listeners. */
  commit(reason = 'edit') {
    this.touch();
    this.emit(reason);
  }

  /** Persist without notifying (view changes, render results). */
  touch() {
    if (!this.p) return;
    this.saveState = 'dirty';
    this.emit('save-state');
    clearTimeout(this.timer);
    this.timer = window.setTimeout(() => this.flush(), 500);
  }

  async flush() {
    clearTimeout(this.timer);
    if (!this.p || this.saveState === 'saved') return;
    this.saveState = 'saving';
    try {
      await api.saveProject(this.p);
      this.saveState = 'saved';
    } catch (e) {
      console.error('save failed', e);
      this.saveState = 'dirty';
    }
    this.emit('save-state');
  }

  undo() { this.swap(this.undoStack, this.redoStack); }
  redo() { this.swap(this.redoStack, this.undoStack); }

  private swap(from: string[], to: string[]) {
    if (!this.p || !from.length) return;
    const views = this.p.graph.views;
    to.push(JSON.stringify(this.p));
    this.p = JSON.parse(from.pop()!) as Project;
    this.p.graph.views = views;
    this.touch();
    this.emit('reset');
  }

  // ── lookups ──
  source(id: string | undefined): Source | undefined { return id ? this.p?.sources[id] : undefined; }
  strip(id: string | undefined): Strip | undefined { return id ? this.p?.strips.find((s) => s.id === id) : undefined; }
  node(id: string | undefined | null): GNode | undefined { return id ? this.p?.graph.nodes.find((n) => n.id === id) : undefined; }
  stripsOf(sourceId: string): Strip[] {
    return (this.p?.strips ?? []).filter((s) => s.sourceId === sourceId).sort((a, b) => a.start - b.start);
  }
  sourceNode(sourceId: string): GNode | undefined {
    return this.p?.graph.nodes.find((n) => n.kind === 'source' && n.sourceId === sourceId && !n.ref);
  }
}

export const store = new Store();

export function clipKey(strip: Strip, src: Source): string {
  const c = strip.crop;
  return hash(
    [src.path, strip.start.toFixed(3), strip.end.toFixed(3), c ? [c.x, c.y, c.w, c.h].map((v) => v.toFixed(4)).join(',') : '-'].join('|'),
  );
}

export function stripAspect(strip: Strip, src: Source): number {
  const W = src.width || 16;
  const H = src.height || 9;
  const c = strip.crop;
  return c ? (c.w * W) / (c.h * H) : W / H;
}

export function newProject(name: string): Project {
  return normalize({ version: 1, id: uid(), name, created: Date.now() } as Project);
}

function normalize(p: Project): Project {
  p.sources ??= {};
  p.strips ??= [];
  p.clips ??= {};
  p.graph ??= {} as Project['graph'];
  p.graph.nodes ??= [];
  p.graph.links ??= [];
  p.graph.frames ??= [];
  p.graph.views ??= {};
  p.graph.dismissed ??= [];
  return p;
}
