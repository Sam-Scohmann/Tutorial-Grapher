import { floatPanel } from './panels';
import { exportAnnotations } from './export';
import { colorPopover, promptBox, toast } from './ui';
import { store } from './store';
import type { Anno, AnnoLayer, AnnoTool, GNode, View } from './types';
import { clamp, h, icon, uid } from './util';

/** What the annotator needs from the canvas. */
export interface AnnoHost {
  el: HTMLElement;
  world: HTMLElement;
  /** Layer above the reader with the world's transform (trace mode). */
  top: HTMLElement;
  view: () => View;
  scope: () => string | null;
  toWorld: (cx: number, cy: number) => { x: number; y: number };
  /** Topmost node in the current scope under a world point. */
  nodeAt: (x: number, y: number) => GNode | null;
  /** Node by id, if it's on the current canvas. */
  node: (id: string) => GNode | null;
  /** Annotation mode turned on/off (from inside, e.g. Esc). */
  onMode: (on: boolean) => void;
}

type Tool = 'select' | AnnoTool | 'eraser';
interface Box { x: number; y: number; w: number; h: number }

const SVGNS = 'http://www.w3.org/2000/svg';
const COLORS = ['#ececef', '#ff5c5c', '#ff9f43', '#feca57', '#3ddc84', '#2ed1c4', '#4d9fff', '#a66cff', '#ff6bcb', '#0a0a0b'];
const TOOLS: { id: Tool; key: string; label: string; icon: string }[] = [
  { id: 'select', key: 'v', label: 'Select', icon: '<path d="M4 2.5l10 5.5-4.5 1.3L7.5 14z"/>' },
  { id: 'pen', key: 'p', label: 'Pen', icon: '<path d="M3.5 14.5l1-3.8 8-8 2.8 2.8-8 8z"/>' },
  { id: 'brush', key: 'b', label: 'Brush', icon: '<path d="M11 3l4 4-5.5 5.5-4-4z"/><path d="M5.5 8.5C3 9 2.5 11 2.5 15c3.5 0 5.5-1 6-3.5"/>' },
  { id: 'marker', key: 'm', label: 'Marker', icon: '<path d="M4.5 13.5l7-9.5 3.5 2.8-7 9.5H4.5z"/><path d="M3 16h12" opacity=".5"/>' },
  { id: 'shape', key: 'g', label: 'Fill shape', icon: '<path d="M4.5 12.5c-1.8-3.5 0-8 4.5-8.5s6.2 3.5 4.5 6.8-5.7 4-9 1.7z" fill="currentColor" fill-opacity=".25"/>' },
  { id: 'eraser', key: 'e', label: 'Eraser (whole strokes)', icon: '<path d="M7 15h8M4 11l6.5-7 4.5 4-6.5 7H6.5z"/>' },
];

interface ToolPrefs { color: string; size: number; opacity: number; pressure: boolean; fill: string; fillOpacity: number; outline: boolean }
const DEFAULTS: Record<AnnoTool, ToolPrefs> = {
  pen: { color: '#ececef', size: 4, opacity: 1, pressure: false, fill: '', fillOpacity: 0, outline: true },
  brush: { color: '#4d9fff', size: 12, opacity: 0.95, pressure: true, fill: '', fillOpacity: 0, outline: true },
  marker: { color: '#feca57', size: 20, opacity: 0.35, pressure: false, fill: '', fillOpacity: 0, outline: true },
  shape: { color: '#3ddc84', size: 3, opacity: 1, pressure: false, fill: '#3ddc84', fillOpacity: 0.3, outline: true },
};

function loadPrefs(): Record<AnnoTool, ToolPrefs> {
  try {
    const saved = JSON.parse(localStorage.getItem('tg.annoPrefs') ?? '{}');
    return { pen: { ...DEFAULTS.pen, ...saved.pen }, brush: { ...DEFAULTS.brush, ...saved.brush }, marker: { ...DEFAULTS.marker, ...saved.marker }, shape: { ...DEFAULTS.shape, ...saved.shape } };
  } catch { return structuredClone(DEFAULTS); }
}

// ───────────────────────── geometry ─────────────────────────

/** Smooth path through points (quadratic curves via midpoints). */
function smooth(xs: number[], ys: number[], closed: boolean): string {
  const n = xs.length;
  if (!n) return '';
  if (n === 1) return `M${xs[0]} ${ys[0]}l0.01 0`;
  if (n === 2) return `M${xs[0]} ${ys[0]}L${xs[1]} ${ys[1]}${closed ? 'Z' : ''}`;
  let d = closed ? `M${(xs[0] + xs[n - 1]) / 2} ${(ys[0] + ys[n - 1]) / 2}` : `M${xs[0]} ${ys[0]}`;
  const end = closed ? n : n - 1;
  for (let i = closed ? 0 : 1; i < end; i++) {
    const j = (i + 1) % n;
    d += `Q${xs[i]} ${ys[i]} ${(xs[i] + xs[j]) / 2} ${(ys[i] + ys[j]) / 2}`;
  }
  return closed ? d + 'Z' : d + `L${xs[n - 1]} ${ys[n - 1]}`;
}

function split(pts: number[]) {
  const xs: number[] = [], ys: number[] = [], ps: number[] = [];
  for (let i = 0; i < pts.length; i += 3) { xs.push(pts[i]); ys.push(pts[i + 1]); ps.push(pts[i + 2]); }
  return { xs, ys, ps };
}

/** Filled outline for a tapered, pressure-sensitive brush stroke. */
function brushOutline(pts: number[], size: number, pressure: boolean): string {
  const { xs, ys, ps } = split(pts);
  const n = xs.length;
  if (n < 2) return `M${xs[0] - size / 2} ${ys[0]}a${size / 2} ${size / 2} 0 1 0 ${size} 0a${size / 2} ${size / 2} 0 1 0 ${-size} 0`;
  const L: [number, number][] = [], R: [number, number][] = [];
  let total = 0;
  const acc = [0];
  for (let i = 1; i < n; i++) { total += Math.hypot(xs[i] - xs[i - 1], ys[i] - ys[i - 1]); acc.push(total); }
  const taper = Math.min(total * 0.18, size * 3);
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - 1), b = Math.min(n - 1, i + 1);
    let dx = xs[b] - xs[a], dy = ys[b] - ys[a];
    const len = Math.hypot(dx, dy) || 1;
    dx /= len; dy /= len;
    let w = size * (pressure ? 0.3 + 0.7 * clamp(ps[i], 0, 1) : 1);
    if (taper > 0) w *= clamp(Math.min(acc[i], total - acc[i]) / taper, 0.15, 1);
    L.push([xs[i] - dy * w / 2, ys[i] + dx * w / 2]);
    R.push([xs[i] + dy * w / 2, ys[i] - dx * w / 2]);
  }
  const ring = [...L, ...R.reverse()];
  return smooth(ring.map((p) => p[0]), ring.map((p) => p[1]), true);
}

function distSeg(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax, dy = by - ay;
  const t = dx || dy ? clamp(((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy), 0, 1) : 0;
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function inPoly(px: number, py: number, xs: number[], ys: number[]): boolean {
  let inside = false;
  for (let i = 0, j = xs.length - 1; i < xs.length; j = i++) {
    if ((ys[i] > py) !== (ys[j] > py) && px < ((xs[j] - xs[i]) * (py - ys[i])) / (ys[j] - ys[i]) + xs[i]) inside = !inside;
  }
  return inside;
}

/** Vector annotations: strokes on 3 layers above everything on the canvas. */
export class Annotator {
  active = false;
  tool: Tool = 'pen';
  layer = 1;
  private svg: SVGSVGElement;
  private layerGs: SVGGElement[] = [];
  private selG: SVGGElement;
  private paths = new Map<string, SVGGElement>();
  private sel = new Set<string>();
  private prefs = loadPrefs();
  private rail: HTMLElement;
  private bar: HTMLElement;
  private layersEl: HTMLElement;
  private inspector: HTMLElement;
  private hint: HTMLElement;
  /** Which colour the swatches set for the shape tool. */
  private shapeTarget: 'fill' | 'outline' = 'fill';

  constructor(private host: AnnoHost) {
    this.svg = document.createElementNS(SVGNS, 'svg');
    this.svg.classList.add('annos');
    for (let i = 0; i < 3; i++) {
      const g = document.createElementNS(SVGNS, 'g');
      this.layerGs.push(g);
      this.svg.append(g);
    }
    this.selG = document.createElementNS(SVGNS, 'g');
    this.svg.append(this.selG);
    host.world.append(this.svg);

    this.rail = h('div', { class: 'anno-rail cv-ui' });
    this.bar = h('div', { class: 'anno-bar cv-ui' });
    this.layersEl = h('div', { class: 'anno-layers cv-ui' });
    this.inspector = h('div', { class: 'anno-inspector cv-ui' });
    this.hint = h('div', { class: 'anno-hint' });
    host.el.append(this.rail, this.bar, this.layersEl, this.inspector, this.hint);
    floatPanel(this.rail, 'annoRail', 'v');
    floatPanel(this.bar, 'annoBar');
    floatPanel(this.layersEl, 'annoLayers', 'v');
    this.buildRail();
  }

  // ───────────────────────── data ─────────────────────────

  private get annos(): Anno[] {
    const g = store.p!.graph;
    return (g.annos ??= []);
  }

  private get layers(): AnnoLayer[] {
    const g = store.p!.graph;
    if (!g.annoLayers || g.annoLayers.length !== 3) {
      g.annoLayers = [
        { name: 'Highlights', visible: true, locked: false, opacity: 1 },
        { name: 'Diagram', visible: true, locked: false, opacity: 1 },
        { name: 'Notes', visible: true, locked: false, opacity: 1 },
      ];
    }
    return g.annoLayers;
  }

  /** Strokes on the current canvas (anchored ones follow their node across groups). */
  private inScope(a: Anno): boolean {
    if (a.anchor) return !!this.host.node(a.anchor);
    return a.scope === this.host.scope();
  }

  /** local → world transform for a stroke. */
  private xf(a: Anno): { tx: number; ty: number; k: number } {
    const n = a.anchor ? this.host.node(a.anchor) : null;
    if (!n) return { tx: 0, ty: 0, k: 1 };
    return { tx: n.x, ty: n.y, k: n.w / (a.aw || n.w) };
  }

  private worldPts(a: Anno): number[] {
    const { tx, ty, k } = this.xf(a);
    if (!tx && !ty && k === 1) return a.pts;
    const out = a.pts.slice();
    for (let i = 0; i < out.length; i += 3) { out[i] = tx + out[i] * k; out[i + 1] = ty + out[i + 1] * k; }
    return out;
  }

  /** Store world points back, local to the stroke's anchor. */
  private setWorldPts(a: Anno, pts: number[]) {
    const { tx, ty, k } = this.xf(a);
    a.pts = pts.slice();
    for (let i = 0; i < a.pts.length; i += 3) { a.pts[i] = (a.pts[i] - tx) / k; a.pts[i + 1] = (a.pts[i + 1] - ty) / k; }
  }

  /** Pin to the node under the stroke's centre (or un-pin), keeping it where it is on screen. */
  private reanchor(a: Anno) {
    const world = this.worldPts(a);
    const worldSize = a.size * this.xf(a).k;
    const b = this.bounds([a]);
    const n = this.host.nodeAt(b.x + b.w / 2, b.y + b.h / 2) ?? this.host.nodeAt(world[0], world[1]);
    if ((n?.id ?? null) === (a.anchor ?? null)) return;
    a.anchor = n?.id ?? null;
    a.aw = n?.w;
    a.scope = this.host.scope();
    a.size = worldSize; // anchor scale is 1 at (re)attach time
    this.setWorldPts(a, world);
  }

  /** Nodes are about to be deleted: leave their strokes where they are, un-pinned. */
  detach(ids: Set<string>) {
    for (const a of store.p?.graph.annos ?? []) {
      if (!a.anchor || !ids.has(a.anchor)) continue;
      const world = this.worldPts(a);
      a.size *= this.xf(a).k;
      a.anchor = null;
      a.aw = undefined;
      a.scope = this.host.scope();
      a.pts = world;
    }
  }

  // ───────────────────────── rendering ─────────────────────────

  private pathFor(a: Anno): SVGGElement {
    const g = document.createElementNS(SVGNS, 'g');
    g.dataset.id = a.id;
    const p = document.createElementNS(SVGNS, 'path');
    if (a.tool === 'brush') {
      p.setAttribute('d', brushOutline(a.pts, a.size, a.pressure !== false));
      p.setAttribute('fill', a.color);
      p.setAttribute('fill-opacity', String(a.opacity));
    } else if (a.tool === 'shape') {
      const { xs, ys } = split(a.pts);
      p.setAttribute('d', smooth(xs, ys, true));
      p.setAttribute('fill', a.fill || 'none');
      p.setAttribute('fill-opacity', String(a.fillOpacity ?? 0.3));
      if (a.outline !== false) {
        p.setAttribute('stroke', a.color);
        p.setAttribute('stroke-width', String(a.size));
        p.setAttribute('stroke-opacity', String(a.opacity));
      }
      p.setAttribute('stroke-linejoin', 'round');
    } else {
      const { xs, ys } = split(a.pts);
      p.setAttribute('d', smooth(xs, ys, false));
      p.setAttribute('fill', 'none');
      p.setAttribute('stroke', a.color);
      p.setAttribute('stroke-width', String(a.size));
      p.setAttribute('stroke-opacity', String(a.opacity));
      p.setAttribute('stroke-linecap', a.tool === 'marker' ? 'square' : 'round');
      p.setAttribute('stroke-linejoin', 'round');
    }
    g.append(p);
    return g;
  }

  /** Full redraw (scope change, undo, open). */
  render() {
    if (!store.p) return;
    this.paths.clear();
    this.layerGs.forEach((g) => g.replaceChildren());
    for (const a of this.annos) {
      if (!this.inScope(a)) continue;
      const g = this.pathFor(a);
      this.paths.set(a.id, g);
      this.layerGs[clamp(a.layer, 0, 2)].append(g);
    }
    for (const id of [...this.sel]) if (!this.paths.has(id)) this.sel.delete(id);
    this.applyLayers();
    this.updateAnchors();
    this.renderLayersPanel();
  }

  private redrawOne(a: Anno) {
    const old = this.paths.get(a.id);
    const g = this.pathFor(a);
    this.paths.set(a.id, g);
    if (old?.parentNode === this.layerGs[a.layer]) old.replaceWith(g);
    else { old?.remove(); this.layerGs[clamp(a.layer, 0, 2)].append(g); }
    this.placeOne(a, g);
  }

  private placeOne(a: Anno, g: SVGGElement) {
    if (!a.anchor) { g.removeAttribute('transform'); return; }
    const { tx, ty, k } = this.xf(a);
    g.setAttribute('transform', `translate(${tx} ${ty}) scale(${k})`);
  }

  /** Nodes moved or resized: keep pinned strokes on them. */
  updateAnchors() {
    if (!store.p) return;
    for (const a of this.annos) {
      const g = this.paths.get(a.id);
      if (g && a.anchor) this.placeOne(a, g);
    }
    if (this.sel.size) this.drawSelection();
  }

  private applyLayers() {
    this.layers.forEach((l, i) => {
      this.layerGs[i].style.display = l.visible ? '' : 'none';
      this.layerGs[i].setAttribute('opacity', String(l.opacity));
    });
  }

  /** Zoom / pan changed. */
  onView() {
    if (this.sel.size) this.drawSelection();
  }

  /** Draw strokes above the reader (trace mode) or back inside the world. */
  lift(on: boolean) {
    (on ? this.host.top : this.host.world).append(this.svg);
  }

  // ───────────────────────── mode + UI ─────────────────────────

  setActive(on: boolean) {
    this.active = on;
    this.host.el.classList.toggle('annotating', on);
    this.host.onMode(on);
    if (!on) { this.sel.clear(); this.drawSelection(); }
    this.syncUI();
  }

  private setTool(t: Tool) {
    this.tool = t;
    if (t !== 'select') { this.sel.clear(); this.drawSelection(); }
    this.syncUI();
  }

  private buildRail() {
    this.rail.replaceChildren(
      ...TOOLS.map((t) => {
        const s = document.createElementNS(SVGNS, 'svg');
        s.setAttribute('viewBox', '0 0 18 18');
        s.setAttribute('width', '17');
        s.setAttribute('height', '17');
        s.setAttribute('fill', 'none');
        s.setAttribute('stroke', 'currentColor');
        s.setAttribute('stroke-width', '1.5');
        s.setAttribute('stroke-linejoin', 'round');
        s.setAttribute('stroke-linecap', 'round');
        s.innerHTML = t.icon;
        return h('button', { class: 'anno-tool', dataset: { tool: t.id }, title: `${t.label} (${t.key.toUpperCase()})`, onclick: () => this.setTool(t.id) }, s, h('span', { class: 'k' }, t.key.toUpperCase()));
      }),
      h('div', { class: 'anno-rail-sep' }),
      h('button', { class: 'anno-tool', title: 'Undo (Ctrl+Z)', onclick: () => store.undo() }, icon('back', 16, 1.6)),
      h('button', { class: 'anno-tool', title: 'Save as transparent PNG: the selection, or every visible stroke (Ctrl+Shift+S)', onclick: () => this.exportPng() }, icon('save', 16, 1.6)),
      h('button', { class: 'anno-tool', title: 'Done annotating (Esc)', onclick: () => this.setActive(false) }, icon('close', 15, 1.6)),
    );
  }

  private syncUI() {
    this.rail.querySelectorAll<HTMLElement>('.anno-tool[data-tool]').forEach((b) => b.classList.toggle('on', b.dataset.tool === this.tool));
    this.renderBar();
    this.renderLayersPanel();
    const L = store.p ? this.layers[this.layer] : null;
    const t = TOOLS.find((x) => x.id === this.tool)!;
    this.hint.replaceChildren(
      h('span', { class: 'anno-hint-on' }, h('span', { class: 'dot' }), `${t.label} · on “${L?.name ?? ''}”${L?.locked ? ' (locked)' : ''}`),
      h('span', null, 'Esc · back to canvas'), h('span', null, 'Space-drag · pan'), h('span', null, '[ ] · size'), h('span', null, 'Ctrl+Z · undo'),
    );
  }

  private savePrefs() {
    try { localStorage.setItem('tg.annoPrefs', JSON.stringify(this.prefs)); } catch { /* ignore */ }
  }

  private slider(value: number, min: number, max: number, step: number, fmt: (v: number) => string, onInput: (v: number) => void): HTMLElement {
    const out = h('span', { class: 'chip anno-val' }, fmt(value));
    const r = h('input', { type: 'range', class: 'anno-range', min: String(min), max: String(max), step: String(step), value: String(value) });
    r.addEventListener('input', () => { out.textContent = fmt(+r.value); onInput(+r.value); });
    r.addEventListener('keydown', (e) => e.stopPropagation());
    return h('span', { class: 'anno-slider' }, r, out);
  }

  /** Preset swatches plus a custom colour button; `live` = still dragging in the colour popover. */
  private swatches(current: string, pick: (c: string, live: boolean) => void): HTMLElement {
    const preset = COLORS.some((c) => c.toLowerCase() === current.toLowerCase());
    const custom: HTMLElement = h('button', {
      class: 'sw round rainbow' + (preset ? '' : ' on'), title: 'Custom colour',
      onclick: () => colorPopover(custom, /^#[0-9a-f]{6}$/i.test(current) ? current : '#ffffff', (c) => pick(c, true)),
    }, preset ? '+' : h('span', { class: 'sw-cur', style: { background: current } }));
    return h('span', { class: 'anno-swatches' },
      ...COLORS.map((c) => h('button', { class: 'sw round' + (c.toLowerCase() === current.toLowerCase() ? ' on' : ''), style: { background: c }, onclick: () => pick(c, false) })),
      custom);
  }

  private renderBar() {
    const t = this.tool;
    this.bar.style.display = this.active && t !== 'select' && t !== 'eraser' ? '' : 'none';
    if (t === 'select' || t === 'eraser') return;
    const pr = this.prefs[t];
    const kids: (HTMLElement | null)[] = [h('span', { class: 'lbl' }, TOOLS.find((x) => x.id === t)!.label)];
    if (t === 'shape') {
      const fillSq = h('button', { class: 'shape-sq fill' + (this.shapeTarget === 'fill' ? ' on' : ''), title: 'Fill colour', style: { background: pr.fill + Math.round(pr.fillOpacity * 255).toString(16).padStart(2, '0') }, onclick: () => { this.shapeTarget = 'fill'; this.renderBar(); } });
      const lineSq = h('button', { class: 'shape-sq line' + (this.shapeTarget === 'outline' ? ' on' : ''), title: 'Outline colour', style: { borderColor: pr.color }, onclick: () => { this.shapeTarget = 'outline'; this.renderBar(); } });
      kids.push(h('span', { class: 'shape-pair' }, fillSq, lineSq),
        this.swatches(this.shapeTarget === 'fill' ? pr.fill : pr.color, (c) => { if (this.shapeTarget === 'fill') pr.fill = c; else pr.color = c; this.savePrefs(); this.renderBar(); }),
        h('span', { class: 'sep' }),
        h('span', { class: 'anno-k' }, 'Fill'), this.slider(pr.fillOpacity, 0, 1, 0.05, (v) => `${Math.round(v * 100)}%`, (v) => { pr.fillOpacity = v; this.savePrefs(); fillSq.style.background = pr.fill + Math.round(v * 255).toString(16).padStart(2, '0'); }),
        h('span', { class: 'anno-k' }, 'Outline'), this.slider(pr.size, 0.5, 24, 0.5, (v) => `${v} px`, (v) => { pr.size = v; this.savePrefs(); }),
        this.slider(pr.opacity, 0.05, 1, 0.05, (v) => `${Math.round(v * 100)}%`, (v) => { pr.opacity = v; this.savePrefs(); }),
        h('label', { class: 'anno-toggle' }, h('input', { type: 'checkbox', checked: pr.outline, onchange: (e: Event) => { pr.outline = (e.target as HTMLInputElement).checked; this.savePrefs(); } }), 'Outline'));
    } else {
      kids.push(
        this.swatches(pr.color, (c) => { pr.color = c; this.savePrefs(); this.renderBar(); }),
        h('span', { class: 'sep' }),
        h('span', { class: 'anno-k' }, 'Size'), this.slider(pr.size, 1, t === 'marker' ? 60 : 40, 0.5, (v) => `${v} px`, (v) => { pr.size = v; this.savePrefs(); this.sizeDot(); }),
        h('span', { class: 'anno-dot' }),
        h('span', { class: 'sep' }),
        h('span', { class: 'anno-k' }, 'Opacity'), this.slider(pr.opacity, 0.05, 1, 0.05, (v) => `${Math.round(v * 100)}%`, (v) => { pr.opacity = v; this.savePrefs(); this.sizeDot(); }),
        t === 'brush' ? h('label', { class: 'anno-toggle' }, h('input', { type: 'checkbox', checked: pr.pressure, onchange: (e: Event) => { pr.pressure = (e.target as HTMLInputElement).checked; this.savePrefs(); } }), 'Pressure') : null,
      );
    }
    this.bar.replaceChildren(...(kids.filter(Boolean) as HTMLElement[]));
    this.sizeDot();
  }

  private sizeDot() {
    const d = this.bar.querySelector<HTMLElement>('.anno-dot');
    if (!d || this.tool === 'select' || this.tool === 'eraser' || this.tool === 'shape') return;
    const pr = this.prefs[this.tool];
    const s = clamp(pr.size * this.host.view().z, 2, 28);
    Object.assign(d.style, { width: s + 'px', height: s + 'px', background: pr.color, opacity: String(pr.opacity) });
  }

  private renderLayersPanel() {
    this.layersEl.style.display = this.active ? '' : 'none';
    if (!this.active || !store.p) return;
    const counts = [0, 0, 0];
    for (const a of this.annos) if (this.inScope(a)) counts[clamp(a.layer, 0, 2)]++;
    const rows = [2, 1, 0].map((i) => {
      const L = this.layers[i];
      const row = h('div', { class: 'anno-layer' + (i === this.layer ? ' on' : '') + (L.visible ? '' : ' hidden'), onclick: () => { this.layer = i; this.syncUI(); } },
        h('button', { class: 'layer-eye', title: L.visible ? 'Hide layer' : 'Show layer', onclick: (e: Event) => { e.stopPropagation(); L.visible = !L.visible; this.applyLayers(); store.touch(); this.renderLayersPanel(); } }, icon(L.visible ? 'eye' : 'eyeoff', 15, 1.4)),
        h('span', { class: 'layer-name', title: 'Double-click to rename' }, L.name),
        h('span', { class: 'chip' }, String(counts[i])),
        h('button', { class: 'layer-lock' + (L.locked ? ' on' : ''), title: L.locked ? 'Unlock layer' : 'Lock layer', onclick: (e: Event) => { e.stopPropagation(); L.locked = !L.locked; store.touch(); this.syncUI(); } }, icon('lock', 13, 1.5)),
      );
      row.querySelector('.layer-name')!.addEventListener('dblclick', async () => {
        const n = await promptBox('Rename layer', L.name, 'Rename');
        if (n) { L.name = n; store.touch(); this.syncUI(); }
      });
      return row;
    });
    const L = this.layers[this.layer];
    this.layersEl.replaceChildren(
      h('div', { class: 'anno-layers-head' }, h('span', { class: 'lbl grow' }, 'Annotation layers'), h('span', { class: 'chip' }, `${counts.reduce((a, b) => a + b, 0)}`)),
      rows[0], rows[1], rows[2],
      h('div', { class: 'anno-layer-op' }, h('span', { class: 'anno-k' }, 'Opacity'),
        this.slider(L.opacity, 0.05, 1, 0.05, (v) => `${Math.round(v * 100)}%`, (v) => { L.opacity = v; this.applyLayers(); store.touch(); })),
    );
  }

  // ───────────────────────── input ─────────────────────────

  /** Pointer down on the canvas while annotating (left button, not panning). */
  onDown(e: PointerEvent) {
    e.preventDefault();
    // the eraser end of a pen erases whatever tool is selected
    if (e.button === 5 || (e.buttons & 32)) return this.eraseDrag(e);
    if (this.tool === 'select') return this.selectDown(e);
    if (this.tool === 'eraser') return this.eraseDrag(e);
    if (this.layers[this.layer].locked) { this.flashHint(); return; }
    this.draw(e);
  }

  private flashHint() {
    this.hint.classList.remove('flash');
    void this.hint.offsetWidth;
    this.hint.classList.add('flash');
  }

  private draw(e: PointerEvent) {
    const tool = this.tool as AnnoTool;
    const pr = this.prefs[tool];
    const el = this.host.el;
    el.setPointerCapture(e.pointerId);
    const pts: number[] = [];
    const z = this.host.view().z;
    let lastT = performance.now(), sim = 0.6;
    const live = this.pathFor({ id: 'live', scope: null, layer: this.layer, tool, pts: [], color: pr.color, size: pr.size, opacity: pr.opacity, fill: pr.fill, fillOpacity: pr.fillOpacity, outline: pr.outline, pressure: pr.pressure });
    this.layerGs[this.layer].append(live);
    const closer = document.createElementNS(SVGNS, 'path');
    closer.classList.add('anno-closer');
    if (tool === 'shape') this.selG.append(closer);
    const add = (ev: PointerEvent) => {
      const p = this.host.toWorld(ev.clientX, ev.clientY);
      const n = pts.length;
      if (n && Math.hypot(p.x - pts[n - 3], p.y - pts[n - 2]) * z < 1.6) return;
      let pressure = 0.6;
      if (ev.pointerType === 'pen' && ev.pressure > 0) pressure = ev.pressure;
      else if (n) {
        // mouse / touch: simulate pressure from speed (fast = thinner)
        const now = performance.now();
        const speed = (Math.hypot(p.x - pts[n - 3], p.y - pts[n - 2]) * z) / Math.max(1, now - lastT);
        lastT = now;
        sim += (clamp(1.05 - speed * 0.35, 0.25, 1) - sim) * 0.35;
        pressure = sim;
      }
      pts.push(+p.x.toFixed(2), +p.y.toFixed(2), +pressure.toFixed(3));
      const path = live.firstChild as SVGPathElement;
      if (tool === 'brush') path.setAttribute('d', brushOutline(pts, pr.size, pr.pressure));
      else { const s = split(pts); path.setAttribute('d', smooth(s.xs, s.ys, tool === 'shape')); }
      if (tool === 'shape' && pts.length >= 6) closer.setAttribute('d', `M${pts[pts.length - 3]} ${pts[pts.length - 2]}L${pts[0]} ${pts[1]}`);
    };
    add(e);
    const mv = (ev: PointerEvent) => {
      const evs = (ev as PointerEvent & { getCoalescedEvents?: () => PointerEvent[] }).getCoalescedEvents?.() ?? [ev];
      for (const c of evs) add(c);
    };
    const up = () => {
      el.removeEventListener('pointermove', mv);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      live.remove();
      closer.remove();
      if (tool === 'shape' && pts.length < 9) return; // needs at least 3 points
      const a: Anno = {
        id: uid(), scope: this.host.scope(), layer: this.layer, tool, pts,
        color: pr.color, size: pr.size, opacity: pr.opacity,
        ...(tool === 'shape' ? { fill: pr.fill, fillOpacity: pr.fillOpacity, outline: pr.outline } : {}),
        ...(tool === 'brush' ? { pressure: pr.pressure } : {}),
      };
      store.checkpoint();
      this.annos.push(a);
      this.reanchor(a);
      const g = this.pathFor(a);
      this.paths.set(a.id, g);
      this.layerGs[a.layer].append(g);
      this.placeOne(a, g);
      store.commit('annos');
      this.renderLayersPanel();
    };
    el.addEventListener('pointermove', mv);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  }

  /** Topmost editable stroke under a client point. */
  private hit(cx: number, cy: number, includeLocked = false): Anno | null {
    const p = this.host.toWorld(cx, cy);
    const z = this.host.view().z;
    for (let li = 2; li >= 0; li--) {
      const L = this.layers[li];
      if (!L.visible || (L.locked && !includeLocked)) continue;
      for (let i = this.annos.length - 1; i >= 0; i--) {
        const a = this.annos[i];
        if (a.layer !== li || !this.inScope(a)) continue;
        const w = this.worldPts(a);
        const k = this.xf(a).k;
        const { xs, ys } = split(w);
        const tol = Math.max((a.size * k) / 2, 7 / z);
        if (a.tool === 'shape' && inPoly(p.x, p.y, xs, ys)) return a;
        for (let j = 0; j < xs.length; j++) {
          const jn = Math.min(j + 1, xs.length - 1);
          if (distSeg(p.x, p.y, xs[j], ys[j], xs[jn], ys[jn]) <= tol) return a;
        }
        if (a.tool === 'shape' && xs.length > 2 && distSeg(p.x, p.y, xs[xs.length - 1], ys[ys.length - 1], xs[0], ys[0]) <= tol) return a;
      }
    }
    return null;
  }

  private eraseDrag(e: PointerEvent) {
    const el = this.host.el;
    el.setPointerCapture(e.pointerId);
    let cp = false;
    const erase = (ev: PointerEvent) => {
      const a = this.hit(ev.clientX, ev.clientY);
      if (!a) return;
      if (!cp) { store.checkpoint(); cp = true; }
      store.p!.graph.annos = this.annos.filter((x) => x !== a);
      this.paths.get(a.id)?.remove();
      this.paths.delete(a.id);
      this.sel.delete(a.id);
    };
    erase(e);
    const up = () => {
      el.removeEventListener('pointermove', erase);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      if (cp) { store.commit('annos'); this.renderLayersPanel(); this.drawSelection(); }
    };
    el.addEventListener('pointermove', erase);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  }

  // ───────────────────────── selection ─────────────────────────

  private selected(): Anno[] { return this.annos.filter((a) => this.sel.has(a.id)); }

  private bounds(list: Anno[]): Box {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const a of list) {
      const w = this.worldPts(a);
      const pad = (a.size * this.xf(a).k) / 2;
      for (let i = 0; i < w.length; i += 3) {
        x0 = Math.min(x0, w[i] - pad); y0 = Math.min(y0, w[i + 1] - pad);
        x1 = Math.max(x1, w[i] + pad); y1 = Math.max(y1, w[i + 1] + pad);
      }
    }
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }

  private drawSelection() {
    this.selG.replaceChildren();
    const list = this.selected();
    this.inspector.style.display = list.length && this.active ? '' : 'none';
    if (!list.length) return;
    const b = this.bounds(list);
    const z = this.host.view().z;
    const hs = 9 / z;
    const mk = (tag: string, attrs: Record<string, string | number>) => {
      const el = document.createElementNS(SVGNS, tag);
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
      this.selG.append(el);
      return el;
    };
    mk('rect', { x: b.x, y: b.y, width: b.w, height: b.h, class: 'anno-selbox' });
    mk('line', { x1: b.x + b.w / 2, y1: b.y, x2: b.x + b.w / 2, y2: b.y - 26 / z, class: 'anno-selbox' });
    mk('circle', { cx: b.x + b.w / 2, cy: b.y - 26 / z, r: 6 / z, class: 'anno-handle rot', 'data-h': 'rot' });
    const H: [string, number, number][] = [['nw', 0, 0], ['n', 0.5, 0], ['ne', 1, 0], ['e', 1, 0.5], ['se', 1, 1], ['s', 0.5, 1], ['sw', 0, 1], ['w', 0, 0.5]];
    for (const [id, fx, fy] of H) mk('rect', { x: b.x + b.w * fx - hs / 2, y: b.y + b.h * fy - hs / 2, width: hs, height: hs, class: 'anno-handle', 'data-h': id });
    this.renderInspector(list, b);
  }

  private renderInspector(list: Anno[], b: Box) {
    const a = list[0];
    const v = this.host.view();
    const r = this.host.el.getBoundingClientRect();
    const layerSel = h('select', { class: 'anno-select' }, ...this.layers.map((L, i) => h('option', { value: String(i), selected: i === a.layer }, `Layer: ${L.name}`)));
    layerSel.addEventListener('change', () => this.mutate((x) => { x.layer = +layerSel.value; }, true));
    layerSel.addEventListener('keydown', (e) => e.stopPropagation());
    const isShape = list.every((x) => x.tool === 'shape');
    this.inspector.replaceChildren(
      this.swatches(isShape ? a.fill ?? a.color : a.color, (c, live) => this.mutate((x) => { if (x.tool === 'shape') { x.fill = c; x.color = c; } else x.color = c; }, !live)),
      h('span', { class: 'sep' }),
      h('span', { class: 'anno-k' }, isShape ? 'Outline' : 'Size'), this.slider(+(a.size * this.xf(a).k).toFixed(1), 0.5, 60, 0.5, (x) => String(x), (val) => this.mutate((x) => { x.size = val / this.xf(x).k; }, false)),
      h('span', { class: 'anno-k' }, 'Opacity'), this.slider(isShape ? a.fillOpacity ?? 0.3 : a.opacity, 0.05, 1, 0.05, (x) => `${Math.round(x * 100)}%`, (val) => this.mutate((x) => { if (x.tool === 'shape') x.fillOpacity = val; else x.opacity = val; }, false)),
      h('span', { class: 'sep' }),
      layerSel,
      h('button', { class: 'btn xs', title: 'Duplicate (Ctrl+D)', onclick: () => this.duplicate() }, '⧉'),
      h('button', { class: 'btn xs', title: 'Save as transparent PNG (Ctrl+Shift+S)', onclick: () => this.exportPng() }, icon('save', 13, 1.6)),
      h('button', { class: 'btn xs danger', title: 'Delete (Del)', onclick: () => this.deleteSelected() }, icon('trash', 13, 1.6)),
      ...(a.anchor ? [h('span', { class: 'chip', title: 'Moves with the node beneath it' }, 'pinned')] : []),
    );
    // below the selection, in screen space
    const sx = r.left + b.x * v.z + v.x, sy = r.top + (b.y + b.h) * v.z + v.y + 14;
    this.inspector.style.left = clamp(sx - r.left, 8, r.width - 560) + 'px';
    this.inspector.style.top = clamp(sy - r.top, 60, r.height - 60) + 'px';
  }

  /** Change selected strokes; `cp` = record an undo step first (sliders record once on first input). */
  private mutate(fn: (a: Anno) => void, cp: boolean) {
    if (cp || !this.mutating) store.checkpoint();
    this.mutating = true;
    clearTimeout(this.mutTimer);
    this.mutTimer = window.setTimeout(() => { this.mutating = false; }, 600);
    for (const a of this.selected()) { fn(a); this.redrawOne(a); }
    this.drawSelection();
    store.commit('annos');
    this.renderLayersPanel();
  }
  private mutating = false;
  private mutTimer = 0;

  /** Any visible strokes on this canvas? */
  hasStrokes(): boolean {
    return !!store.p && this.visible().length > 0;
  }

  private visible(): Anno[] {
    return this.annos.filter((a) => this.inScope(a) && this.layers[clamp(a.layer, 0, 2)].visible);
  }

  /** SVG document of `list` showing world box `b`, sized w×h (layer opacity applied). */
  private svgDoc(list: Anno[], b: Box, w: number, hgt: number): string {
    const ser = new XMLSerializer();
    const body = [0, 1, 2].map((i) => {
      const own = list.filter((a) => clamp(a.layer, 0, 2) === i);
      if (!own.length) return '';
      const strokes = own.map((a) => { const g = this.pathFor(a); this.placeOne(a, g); return ser.serializeToString(g); });
      return `<g opacity="${this.layers[i].opacity}">${strokes.join('')}</g>`;
    }).join('');
    return `<svg xmlns="${SVGNS}" width="${w}" height="${hgt}" viewBox="${b.x} ${b.y} ${b.w} ${b.h}" preserveAspectRatio="none">${body}</svg>`;
  }

  /** Visible strokes touching world rect `r` (e.g. an image), rendered over exactly that rect; null if none. */
  overlay(r: Box): { count: number; svg: (w: number, hgt: number) => string } | null {
    const list = this.visible().filter((a) => {
      const b = this.bounds([a]);
      return b.x < r.x + r.w && b.x + b.w > r.x && b.y < r.y + r.h && b.y + b.h > r.y;
    });
    return list.length ? { count: list.length, svg: (w, hgt) => this.svgDoc(list, r, w, hgt) } : null;
  }

  /** Save the selected strokes (or every visible one on this canvas) as a transparent PNG. */
  exportPng() {
    let list = this.selected();
    if (!list.length) list = this.visible();
    if (!list.length) { toast('No annotations to save on this canvas'); return; }
    const b0 = this.bounds(list);
    const pad = 4;
    const b = { x: b0.x - pad, y: b0.y - pad, w: b0.w + pad * 2, h: b0.h + pad * 2 };
    exportAnnotations((w, hgt) => this.svgDoc(list, b, w, hgt), b.w, b.h, list.length);
  }

  private duplicate() {
    const list = this.selected();
    if (!list.length) return;
    store.checkpoint();
    const off = 24 / this.host.view().z;
    this.sel.clear();
    for (const a of list) {
      const c: Anno = structuredClone(a);
      c.id = uid();
      const w = this.worldPts(a);
      for (let i = 0; i < w.length; i += 3) { w[i] += off; w[i + 1] += off; }
      this.setWorldPts(c, w);
      this.annos.push(c);
      this.sel.add(c.id);
    }
    store.commit('annos');
    this.render();
  }

  deleteSelected(): boolean {
    if (!this.sel.size) return false;
    store.checkpoint();
    store.p!.graph.annos = this.annos.filter((a) => !this.sel.has(a.id));
    this.sel.clear();
    store.commit('annos');
    this.render();
    this.drawSelection();
    return true;
  }

  private selectDown(e: PointerEvent) {
    const t = e.target as Element;
    const handle = t.getAttribute?.('data-h');
    if (handle && this.sel.size) return this.transformDrag(e, handle);
    const a = this.hit(e.clientX, e.clientY);
    if (a) {
      if (e.shiftKey) { if (this.sel.has(a.id)) this.sel.delete(a.id); else this.sel.add(a.id); }
      else if (!this.sel.has(a.id)) this.sel = new Set([a.id]);
      this.drawSelection();
      if (this.sel.has(a.id)) this.transformDrag(e, 'move');
      return;
    }
    // inside the current selection box also moves it
    if (this.sel.size) {
      const b = this.bounds(this.selected());
      const p = this.host.toWorld(e.clientX, e.clientY);
      if (p.x >= b.x && p.x <= b.x + b.w && p.y >= b.y && p.y <= b.y + b.h) return this.transformDrag(e, 'move');
    }
    if (!e.shiftKey) this.sel.clear();
    this.marquee(e);
  }

  private marquee(e: PointerEvent) {
    const el = this.host.el;
    el.setPointerCapture(e.pointerId);
    const p0 = this.host.toWorld(e.clientX, e.clientY);
    const box = document.createElementNS(SVGNS, 'rect');
    box.classList.add('anno-marquee');
    this.selG.append(box);
    const base = new Set(this.sel);
    const mv = (ev: PointerEvent) => {
      const p = this.host.toWorld(ev.clientX, ev.clientY);
      const b = { x: Math.min(p0.x, p.x), y: Math.min(p0.y, p.y), w: Math.abs(p.x - p0.x), h: Math.abs(p.y - p0.y) };
      for (const [k, v] of Object.entries({ x: b.x, y: b.y, width: b.w, height: b.h })) box.setAttribute(k, String(v));
      this.sel = new Set(base);
      for (const a of this.annos) {
        if (!this.inScope(a) || this.layers[a.layer].locked || !this.layers[a.layer].visible) continue;
        const ab = this.bounds([a]);
        if (ab.x >= b.x && ab.y >= b.y && ab.x + ab.w <= b.x + b.w && ab.y + ab.h <= b.y + b.h) this.sel.add(a.id);
      }
    };
    const up = () => {
      el.removeEventListener('pointermove', mv);
      el.removeEventListener('pointerup', up);
      box.remove();
      this.drawSelection();
    };
    el.addEventListener('pointermove', mv);
    el.addEventListener('pointerup', up);
  }

  /** Move / scale / rotate the selection. */
  private transformDrag(e: PointerEvent, mode: string) {
    const el = this.host.el;
    el.setPointerCapture(e.pointerId);
    const list = this.selected();
    const orig = list.map((a) => ({ a, pts: this.worldPts(a), size: a.size }));
    const b0 = this.bounds(list);
    const cx = b0.x + b0.w / 2, cy = b0.y + b0.h / 2;
    const p0 = this.host.toWorld(e.clientX, e.clientY);
    const a0 = Math.atan2(p0.y - cy, p0.x - cx);
    let cp = false;
    const mv = (ev: PointerEvent) => {
      const p = this.host.toWorld(ev.clientX, ev.clientY);
      if (!cp) { if (Math.hypot(p.x - p0.x, p.y - p0.y) * this.host.view().z < 2) return; store.checkpoint(); cp = true; }
      let map: (x: number, y: number) => [number, number];
      let sizeK = 1;
      if (mode === 'move') {
        const dx = p.x - p0.x, dy = p.y - p0.y;
        map = (x, y) => [x + dx, y + dy];
      } else if (mode === 'rot') {
        const ang = Math.atan2(p.y - cy, p.x - cx) - a0;
        const snap = ev.shiftKey ? Math.round(ang / (Math.PI / 12)) * (Math.PI / 12) : ang;
        const c = Math.cos(snap), s = Math.sin(snap);
        map = (x, y) => [cx + (x - cx) * c - (y - cy) * s, cy + (x - cx) * s + (y - cy) * c];
      } else {
        // scale from the opposite edge/corner
        const ax = mode.includes('w') ? b0.x + b0.w : mode.includes('e') ? b0.x : cx;
        const ay = mode.includes('n') ? b0.y + b0.h : mode.includes('s') ? b0.y : cy;
        let sx = mode.includes('w') || mode.includes('e') ? (p.x - ax) / (p0.x - ax || 1) : 1;
        let sy = mode.includes('n') || mode.includes('s') ? (p.y - ay) / (p0.y - ay || 1) : 1;
        if (mode.length === 2 && !ev.shiftKey) { const k = Math.max(Math.abs(sx), Math.abs(sy)); sx = Math.sign(sx || 1) * k; sy = Math.sign(sy || 1) * k; }
        sizeK = Math.sqrt(Math.abs(sx * sy)) || 1;
        map = (x, y) => [ax + (x - ax) * sx, ay + (y - ay) * sy];
      }
      for (const o of orig) {
        const w = o.pts.slice();
        for (let i = 0; i < w.length; i += 3) { const [x, y] = map(w[i], w[i + 1]); w[i] = x; w[i + 1] = y; }
        o.a.size = o.size * sizeK;
        this.setWorldPts(o.a, w);
        this.redrawOne(o.a);
      }
      this.drawSelection();
    };
    const up = () => {
      el.removeEventListener('pointermove', mv);
      el.removeEventListener('pointerup', up);
      if (!cp) return;
      if (mode === 'move') for (const o of orig) { this.reanchor(o.a); this.redrawOne(o.a); }
      store.commit('annos');
      this.drawSelection();
    };
    el.addEventListener('pointermove', mv);
    el.addEventListener('pointerup', up);
  }

  // ───────────────────────── keys ─────────────────────────

  /** Keys while annotating. Returns true when handled. */
  onKey(e: KeyboardEvent): boolean {
    if (e.key === 'Escape') {
      if (this.sel.size) { this.sel.clear(); this.drawSelection(); } else this.setActive(false);
      return true;
    }
    if ((e.key === 'Delete' || e.key === 'Backspace') && this.sel.size) return this.deleteSelected();
    if (e.ctrlKey && (e.key === 'd' || e.key === 'D')) { this.duplicate(); return true; }
    if (e.ctrlKey || e.altKey || e.metaKey) return false;
    const t = TOOLS.find((x) => x.key === e.key.toLowerCase());
    if (t) { this.setTool(t.id); return true; }
    if (e.key === '[' || e.key === ']') {
      if (this.tool === 'select' || this.tool === 'eraser') return true;
      const pr = this.prefs[this.tool];
      pr.size = clamp(+(pr.size * (e.key === ']' ? 1.25 : 0.8)).toFixed(1), 0.5, 60);
      this.savePrefs();
      this.renderBar();
      return true;
    }
    if (e.key >= '1' && e.key <= '3') { this.layer = +e.key - 1; this.syncUI(); return true; }
    return false;
  }

}
