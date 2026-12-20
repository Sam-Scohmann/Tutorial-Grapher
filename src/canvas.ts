import { clampPanels, floatPanel } from './panels';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { api, fileUrl } from './api';
import { exportNodes, type ImageOverlay } from './export';
import { applyTheme, GRAPHITE } from './theme';
import { videoNodeFor } from './sequence';
import { cueAt, cuesNow, subtitles } from './subs';
import { canEscalate, ensureProxy, onProxyProgress, playPath } from './playback';
import { ensureCover } from './reader/covers';
import { Annotator } from './annotate';
import { importPaths } from './importer';
import { makeEditable, richToolbar } from './richtext';
import { clipKey, store, stripAspect } from './store';
import type { Doc, DocRef, GFrame, GNode, Project, View } from './types';
import { colorPopover, confirmBox, contextMenu, closeMenu, modal, promptBox, toast, type MenuItem } from './ui';
import { PALETTE, clamp, dur, h, icon, rafThrottle, uid } from './util';

const VIDEO_EXT = ['mp4', 'm4v', 'mkv', 'webm', 'mov', 'avi', 'wmv', 'flv', 'ts', 'mts', 'm2ts', 'mpg', 'mpeg', '3gp', 'ogv'];
const IMAGE_EXT = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'avif', 'svg'];
const CLIP_W = 300;
const GRID = 24;

interface NV {
  n: GNode;
  el: HTMLElement;
  video?: HTMLVideoElement;
  notes?: HTMLElement;
  sub?: HTMLElement;
  body?: HTMLElement;
  bw: number;
  bh: number;
  visible: boolean;
  hover: boolean;
  wantUrl: string;
  range: [number, number] | null;
}

type Placement = 'above' | 'below' | 'left' | 'right' | 'around';

/** Explode: where should the clips and stills go around the video? Null = cancelled. */
async function askPlacement(count: number): Promise<Placement | null> {
  let last: Placement = 'right';
  try { last = (localStorage.getItem('tg.explodeAt') as Placement) || 'right'; } catch { /* storage unavailable */ }
  const pics: Record<Placement, string> = {
    above: '<rect x="22" y="30" width="26" height="16" rx="3" class="v"/><rect x="10" y="6" width="14" height="9" rx="2"/><rect x="28" y="6" width="14" height="9" rx="2"/><rect x="46" y="6" width="14" height="9" rx="2"/>',
    below: '<rect x="22" y="6" width="26" height="16" rx="3" class="v"/><rect x="10" y="33" width="14" height="9" rx="2"/><rect x="28" y="33" width="14" height="9" rx="2"/><rect x="46" y="33" width="14" height="9" rx="2"/>',
    left: '<rect x="40" y="16" width="26" height="16" rx="3" class="v"/><rect x="6" y="6" width="14" height="9" rx="2"/><rect x="22" y="6" width="14" height="9" rx="2"/><rect x="6" y="20" width="14" height="9" rx="2"/><rect x="22" y="20" width="14" height="9" rx="2"/><rect x="6" y="34" width="14" height="9" rx="2"/>',
    right: '<rect x="4" y="16" width="26" height="16" rx="3" class="v"/><rect x="34" y="6" width="14" height="9" rx="2"/><rect x="50" y="6" width="14" height="9" rx="2"/><rect x="34" y="20" width="14" height="9" rx="2"/><rect x="50" y="20" width="14" height="9" rx="2"/><rect x="34" y="34" width="14" height="9" rx="2"/>',
    around: '<rect x="22" y="17" width="26" height="15" rx="3" class="v"/><rect x="28" y="2" width="14" height="9" rx="2"/><rect x="54" y="20" width="14" height="9" rx="2"/><rect x="28" y="38" width="14" height="9" rx="2"/><rect x="2" y="20" width="14" height="9" rx="2"/>',
  };
  const names: Record<Placement, string> = { above: 'Above', below: 'Below', left: 'Left', right: 'Right', around: 'Around' };
  const r = await modal((close) => {
    const opts = (Object.keys(pics) as Placement[]).map((k) => {
      const b = h('button', { class: 'xp-opt' + (k === last ? ' on' : ''), onclick: () => close(k) });
      b.innerHTML = `<svg viewBox="0 0 70 48" width="70" height="48">${pics[k]}</svg>`;
      b.append(h('span', null, names[k]));
      if (k === last) setTimeout(() => b.focus(), 30);
      return b;
    });
    return h('div', { class: 'modal xp-modal' },
      h('div', { class: 'modal-title' }, 'Explode onto the canvas'),
      h('div', { class: 'modal-body' }, `The video stays where it is. Where should its ${count} clip${count > 1 ? 's and stills' : ''} go? Each one gets a link from the video and back to it.`),
      h('div', { class: 'xp-grid' }, ...opts),
      h('div', { class: 'modal-actions' }, h('button', { class: 'btn', onclick: () => close(null) }, 'Cancel')),
    );
  });
  if (!r) return null;
  try { localStorage.setItem('tg.explodeAt', r as string); } catch { /* ignore */ }
  return r as Placement;
}

/** A box that can be shoved; x / y read live so moves are seen immediately. */
interface SBox { readonly x: number; readonly y: number; readonly w: number; readonly h: number; move: (dx: number, dy: number) => void }

const overlaps = (a: SBox, b: SBox, gap: number) =>
  a.x < b.x + b.w + gap && a.x + a.w + gap > b.x && a.y < b.y + b.h + gap && a.y + a.h + gap > b.y;

/**
 * Push `movable` boxes until none overlaps a fixed box or each other. With `dir`, boxes only move that way
 * (so things keep their order); without, each moves out along its shortest way, away from `origin`.
 * Boxes nearest the origin settle first, so pushes cascade outwards.
 */
function settle(fixed: SBox[], movable: SBox[], dir: { x: number; y: number } | null, origin: { x: number; y: number }, gap: number) {
  const dist = (b: SBox) => dir ? (b.x + b.w / 2 - origin.x) * dir.x + (b.y + b.h / 2 - origin.y) * dir.y : Math.hypot(b.x + b.w / 2 - origin.x, b.y + b.h / 2 - origin.y);
  const order = [...movable].sort((a, b) => dist(a) - dist(b));
  const placed = [...fixed];
  for (const b of order) {
    for (let guard = 0; guard < 400; guard++) {
      const a = placed.find((o) => overlaps(o, b, gap));
      if (!a) break;
      if (dir) {
        const dx = dir.x > 0 ? a.x + a.w + gap - b.x : dir.x < 0 ? a.x - gap - (b.x + b.w) : 0;
        const dy = dir.y > 0 ? a.y + a.h + gap - b.y : dir.y < 0 ? a.y - gap - (b.y + b.h) : 0;
        b.move(dx, dy);
      } else {
        // out along the axis that needs the smallest move, on the side facing away from the origin
        const right = a.x + a.w + gap - b.x, left = a.x - gap - (b.x + b.w);
        const down = a.y + a.h + gap - b.y, up = a.y - gap - (b.y + b.h);
        const cx = b.x + b.w / 2 - origin.x, cy = b.y + b.h / 2 - origin.y;
        const mx = cx >= 0 ? right : left, my = cy >= 0 ? down : up;
        if (Math.abs(mx) <= Math.abs(my)) b.move(mx, 0); else b.move(0, my);
      }
    }
    placed.push(b);
  }
}

type ArrangeOp = 'left' | 'hcenter' | 'right' | 'top' | 'vcenter' | 'bottom' | 'hspace' | 'vspace' | 'row' | 'column' | 'grid';

const ARRANGE_ICONS: Record<ArrangeOp, string> = {
  left: '<path d="M3 2v14"/><rect x="5" y="4" width="9" height="4" rx="1"/><rect x="5" y="10" width="6" height="4" rx="1"/>',
  hcenter: '<path d="M9 2v14"/><rect x="4" y="4" width="10" height="4" rx="1"/><rect x="5.5" y="10" width="7" height="4" rx="1"/>',
  right: '<path d="M15 2v14"/><rect x="4" y="4" width="9" height="4" rx="1"/><rect x="7" y="10" width="6" height="4" rx="1"/>',
  top: '<path d="M2 3h14"/><rect x="4" y="5" width="4" height="9" rx="1"/><rect x="10" y="5" width="4" height="6" rx="1"/>',
  vcenter: '<path d="M2 9h14"/><rect x="4" y="4" width="4" height="10" rx="1"/><rect x="10" y="5.5" width="4" height="7" rx="1"/>',
  bottom: '<path d="M2 15h14"/><rect x="4" y="4" width="4" height="9" rx="1"/><rect x="10" y="7" width="4" height="6" rx="1"/>',
  hspace: '<path d="M2 3v12M16 3v12"/><rect x="5" y="6" width="3" height="6" rx="1"/><rect x="10" y="6" width="3" height="6" rx="1"/>',
  vspace: '<path d="M3 2h12M3 16h12"/><rect x="6" y="5" width="6" height="3" rx="1"/><rect x="6" y="10" width="6" height="3" rx="1"/>',
  row: '<rect x="2" y="6" width="4" height="6" rx="1"/><rect x="7" y="6" width="4" height="6" rx="1"/><rect x="12" y="6" width="4" height="6" rx="1"/>',
  column: '<rect x="5" y="2" width="8" height="4" rx="1"/><rect x="5" y="7" width="8" height="4" rx="1"/><rect x="5" y="12" width="8" height="4" rx="1"/>',
  grid: '<rect x="2.5" y="2.5" width="5.5" height="5.5" rx="1"/><rect x="10" y="2.5" width="5.5" height="5.5" rx="1"/><rect x="2.5" y="10" width="5.5" height="5.5" rx="1"/><rect x="10" y="10" width="5.5" height="5.5" rx="1"/>',
};

interface Editing { id: string; cleanup: () => void; bar: HTMLElement; cp: boolean }

export class CanvasView {
  el: HTMLElement;
  /** Set by the app: open the marker editor for a source (optionally focusing a strip). */
  onEditMarkers: (sourceId: string, stripId?: string) => void = () => {};
  /** Set by the app: open a document in the floating reader. */
  onOpenDoc: (ref: DocRef) => void = () => {};
  /** Set by the app: show / hide the reader (toolbar button, R). */
  onToggleReader: () => void = () => {};
  /** Annotation mode turned on/off (the reader lets strokes through while tracing). */
  onAnnotate: (on: boolean) => void = () => {};
  /** Set by the app: screen rect of the reader window, so snippets land beside it. */
  readerRect: () => DOMRect | null = () => null;
  private snipCount = 0;

  private world: HTMLElement;
  /** Same transform as the world, stacked above the reader: holds annotations while tracing. */
  private annoTop: HTMLElement;
  private svg: SVGSVGElement;
  private framesL: HTMLElement;
  private nodesL: HTMLElement;
  private marquee: HTMLElement;
  private crumbs: HTMLElement;
  private groupBar: HTMLElement;
  private zoomLabel: HTMLElement;
  private playBtn: HTMLElement;
  private readerBtn!: HTMLElement;
  private annoBtn!: HTMLElement;
  anno!: Annotator;
  private mini: HTMLCanvasElement;
  private empty: HTMLElement;
  private arrangeBar!: HTMLElement;
  private arrangeCount!: HTMLElement;

  scope: string | null = null;
  view: View = { x: 0, y: 0, z: 1 };
  private sel = new Set<string>();
  private selLink: string | null = null;
  private nvs = new Map<string, NV>();
  private fvs = new Map<string, HTMLElement>();
  private playAll = false;
  private active = false;
  private editing: Editing | null = null;
  private spaceDown = false;
  private settle = 0;
  private ro: ResizeObserver;
  private tempLink: SVGPathElement | null = null;

  constructor() {
    this.world = h('div', { class: 'world' });
    this.svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    this.svg.classList.add('links');
    this.framesL = h('div', { class: 'frames' });
    this.nodesL = h('div', { class: 'nodes' });
    this.world.append(this.framesL, this.svg, this.nodesL);
    this.marquee = h('div', { class: 'marquee' });

    this.zoomLabel = h('span', { class: 'zoom-label' }, '100%');
    this.playBtn = h('button', { class: 'ib', title: 'Loop all visible videos (P with nothing selected)', onclick: () => this.togglePlayAll() }, icon('play', 15));
    const toolbar = h('div', { class: 'cv-toolbar cv-ui' },
      h('button', { class: 'btn pri sm', onclick: () => this.addVideosDialog() }, icon('plus', 14, 1.8), 'Add media'),
      h('button', { class: 'btn ghost sm', onclick: () => this.scanFolderDialog() }, icon('folder', 15), 'Scan folder'),
      h('span', { class: 'sep' }),
      (this.annoBtn = h('button', { class: 'btn ghost sm anno-btn', title: 'Draw annotations on top of the canvas (A)', onclick: () => this.toggleAnnotate() }, icon('pencil', 15), 'Annotate')),
      (this.readerBtn = h('button', { class: 'btn ghost sm reader-btn', title: 'PDF / EPUB / CBZ reader with screenshot tool (R)', onclick: () => this.onToggleReader() }, icon('book', 15), 'Reader')),
      h('button', { class: 'ib', title: 'Text note (T · or double-click the canvas)', onclick: () => this.addText() }, icon('text', 15)),
      h('button', { class: 'ib', title: 'Frame selection (F)', onclick: () => this.frameSelection() }, icon('frame', 15)),
      h('span', { class: 'sep' }),
      this.playBtn,
      h('button', { class: 'ib', title: 'Fit all (Home)', onclick: () => this.fit(true) }, icon('fit', 15)),
      h('span', { class: 'sep' }),
      this.zoomLabel,
    );
    this.crumbs = h('div', { class: 'crumbs cv-ui' });
    this.groupBar = h('div', { class: 'group-bar cv-ui' });
    this.mini = h('canvas', { class: 'minimap', width: 380, height: 232 });
    const hint = h('div', { class: 'cv-hint' },
      h('span', null, 'Drop videos or a tutorial folder anywhere'),
      h('span', null, 'Double-click · text note'),
      h('span', null, 'Space-drag · pan'),
      h('span', null, 'F · frame selection'),
    );
    this.empty = h('div', { class: 'cv-empty' },
      h('div', { class: 'cv-empty-title' }, 'Drop a tutorial folder here'),
      h('div', { class: 'cv-empty-sub' }, 'Subfolders become chapter frames, videos become nodes.'),
      h('div', { class: 'cv-empty-actions cv-ui' },
        h('button', { class: 'btn pri', onclick: () => this.scanFolderDialog() }, icon('folder', 15), 'Scan folder'),
        h('button', { class: 'btn', onclick: () => this.addVideosDialog() }, icon('plus', 14, 1.8), 'Add videos'),
      ),
    );

    const miniWrap = h('div', { class: 'minimap-wrap cv-ui' }, this.mini);
    this.arrangeBar = this.buildArrangeBar();
    this.annoTop = h('div', { class: 'anno-top' });
    this.el = h('div', { class: 'canvas', tabindex: -1 }, this.world, this.empty, this.marquee, toolbar, this.crumbs, this.groupBar, miniWrap, hint, this.arrangeBar, this.annoTop);
    floatPanel(toolbar, 'toolbar');
    floatPanel(this.crumbs, 'crumbs');
    floatPanel(this.groupBar, 'groupBar');
    floatPanel(miniWrap, 'minimap');

    this.ro = new ResizeObserver((entries) => {
      let any = false;
      for (const e of entries) {
        const id = (e.target as HTMLElement).dataset.id;
        const nv = id && this.nvs.get(id);
        if (!nv) continue;
        const el = e.target as HTMLElement;
        if (nv.bw !== el.offsetWidth || nv.bh !== el.offsetHeight) {
          nv.bw = el.offsetWidth;
          nv.bh = el.offsetHeight;
          any = true;
        }
      }
      if (any) { this.drawLinks(); this.drawMini(); }
    });

    this.anno = new Annotator({
      el: this.el,
      world: this.world,
      top: this.annoTop,
      view: () => this.view,
      scope: () => this.scope,
      toWorld: (cx, cy) => this.toWorld(cx, cy),
      nodeAt: (x, y) => {
        const all = [...this.nvs.values()];
        for (let i = all.length - 1; i >= 0; i--) {
          const nv = all[i];
          if (x >= nv.n.x && x <= nv.n.x + nv.bw && y >= nv.n.y && y <= nv.n.y + nv.bh) return nv.n;
        }
        return null;
      },
      node: (id) => this.nvs.get(id)?.n ?? null,
      onMode: (on) => { this.annoBtn?.classList.toggle('on', on); this.onAnnotate(on); },
    });

    this.el.addEventListener('pointerdown', this.onDown);
    this.el.addEventListener('dblclick', this.onDbl);
    this.el.addEventListener('wheel', this.onWheel, { passive: false });
    this.el.addEventListener('contextmenu', (e) => e.preventDefault());
    this.mini.addEventListener('pointerdown', this.onMini);
    new ResizeObserver(() => { this.applyView(); clampPanels(); }).observe(this.el);

    onProxyProgress((path, audio, pct) => {
      if (audio) return;
      for (const nv of this.nvs.values()) {
        const s = store.source(nv.n.sourceId);
        if (s?.path === path && nv.n.kind === 'source') this.setConv(nv, `Making playable copy… ${Math.round(pct)}%`);
      }
    });
    subtitles.onChange((on) => { if (!on) for (const nv of this.nvs.values()) if (nv.sub) nv.sub.textContent = ''; });

    store.on((r) => {
      if (!this.active || !store.p) return;
      if (r === 'reset' || r === 'open') {
        this.stopEditing(false);
        if (this.scope && !store.node(this.scope)) this.scope = null;
        this.syncClips();
        this.rebuild(false);
      } else if (r === 'strips') this.onStripsChanged();
      else if (r === 'clip') {
        for (const nv of this.nvs.values()) if (nv.n.kind === 'clip') this.setSource(nv);
      } else if (r === 'docs') {
        for (const nv of this.nvs.values()) if (nv.n.kind === 'doc') this.renderNode(nv);
      } else if (r === 'proxy') {
        // only nodes whose playable path actually changed get refreshed
        for (const nv of this.nvs.values()) {
          if (!nv.video) continue;
          const before = nv.wantUrl;
          this.setSource(nv);
          if (nv.wantUrl !== before) this.setConv(nv, null);
        }
      }
    });
  }

  private get p(): Project { return store.p!; }
  private get scopeKey() { return this.scope ?? 'root'; }

  // ───────────────────────── lifecycle ─────────────────────────

  show() {
    this.active = true;
    this.migrateExploded();
    applyTheme(this.el, this.p.theme);
    this.syncClips();
    this.rebuild(false);
    this.el.focus({ preventScroll: true });
  }

  hide() {
    this.active = false;
    this.stopEditing();
    for (const nv of this.nvs.values()) nv.video?.pause();
  }

  /** Enter a node group (or the root with null). */
  enter(scope: string | null) {
    this.stopEditing();
    this.p.graph.views[this.scopeKey] = { ...this.view };
    this.scope = scope;
    this.sel.clear();
    this.selLink = null;
    this.rebuild(false);
    store.touch();
  }

  /** Groups exploded before the video stayed on the canvas: bring the video back beside its clips, linked. */
  private migrateExploded() {
    const p = this.p;
    let changed = false;
    // copies of a video inside its own group (briefly added, then dropped): their links go to the video itself
    const refs = new Map(p.graph.nodes.filter((n) => n.ref).map((n) => [n.id, store.sourceNode(n.sourceId!)?.id]));
    if (refs.size) {
      for (const l of p.graph.links) { if (refs.has(l.from)) l.from = refs.get(l.from) ?? l.from; if (refs.has(l.to)) l.to = refs.get(l.to) ?? l.to; }
      p.graph.links = p.graph.links.filter((l) => l.from !== l.to && !refs.has(l.from) && !refs.has(l.to));
      p.graph.nodes = p.graph.nodes.filter((n) => !n.ref);
      changed = true;
    }
    for (const g of p.graph.nodes) {
      if (g.kind !== 'source' || !g.exploded || g.ref) continue;
      const kids = p.graph.nodes.filter((n) => (n.kind === 'clip' || n.kind === 'image') && n.sourceId === g.sourceId && n.parent === g.parent);
      if (!kids.length || p.graph.links.some((l) => l.auto === 'explode' && (l.from === g.id || l.to === g.id))) continue;
      const minX = Math.min(...kids.map((n) => n.x)), minY = Math.min(...kids.map((n) => n.y));
      g.x = minX - g.w - 120;
      g.y = minY;
      g.frameId = kids[0].frameId ?? g.frameId ?? null;
      for (const n of kids) {
        p.graph.links.push({ id: uid(), from: g.id, to: n.id, auto: 'explode' }, { id: uid(), from: n.id, to: g.id, auto: 'explode' });
      }
      changed = true;
    }
    if (changed) store.touch();
  }

  private inScope = (n: GNode) => n.parent === this.scope;

  rebuild(keepView = true) {
    for (const nv of this.nvs.values()) {
      this.ro.unobserve(nv.el);
      if (nv.video) { nv.video.pause(); nv.video.removeAttribute('src'); nv.video.load(); }
    }
    this.nvs.clear();
    this.fvs.clear();
    this.framesL.replaceChildren();
    this.nodesL.replaceChildren();
    for (const f of this.p.graph.frames) if (f.parent === this.scope) this.framesL.append(this.buildFrame(f));
    for (const n of this.p.graph.nodes) if (this.inScope(n)) this.addNV(n);
    for (const id of [...this.sel]) if (!this.nvs.has(id) && !this.fvs.has(id)) this.sel.delete(id);
    if (!keepView) {
      const v = this.p.graph.views[this.scopeKey];
      if (v) this.view = { ...v };
      else requestAnimationFrame(() => this.fit(false));
    }
    this.updateChrome();
    this.applyView();
    this.drawLinks();
    this.refreshSel();
    this.anno.render();
    // node sizes settle after layout; re-place pinned strokes then
    requestAnimationFrame(() => this.anno.updateAnchors());
  }

  private updateChrome() {
    const g = store.node(this.scope);
    this.crumbs.replaceChildren();
    this.groupBar.replaceChildren();
    this.crumbs.style.display = g ? '' : 'none';
    this.groupBar.style.display = g ? '' : 'none';
    this.empty.style.display = this.nvs.size || this.fvs.size || g ? 'none' : '';
    if (!g) return;
    const trail: GNode[] = [];
    for (let c: GNode | undefined = g; c; c = store.node(c.parent)) trail.unshift(c);
    this.crumbs.append(
      h('button', { class: 'crumb-back', onclick: () => this.enter(g.parent) }, icon('back', 13, 1.8), 'Esc'),
      h('button', { class: 'crumb', onclick: () => this.enter(null) }, 'Canvas'),
    );
    for (const c of trail) {
      const src = store.source(c.sourceId);
      const frame = this.p.graph.frames.find((f) => f.id === c.frameId);
      if (frame && c === trail[0]) this.crumbs.append(h('span', { class: 'crumb-sep' }, '›'), h('span', { class: 'crumb dim' }, frame.title));
      this.crumbs.append(h('span', { class: 'crumb-sep' }, '›'), h('button', { class: 'crumb' + (c === g ? ' cur' : ''), onclick: () => this.enter(c.id) }, src?.name ?? 'Group'));
    }
    this.groupBar.append(
      h('button', { class: 'btn', onclick: () => g.sourceId && this.onEditMarkers(g.sourceId) }, icon('markers', 14), 'Edit markers'),
      h('button', { class: 'btn pri', onclick: () => this.explode(g.id) }, icon('explode', 14), 'Explode onto canvas'),
    );
  }

  // ───────────────────────── clip node sync ─────────────────────────

  /** Make sure every strip has a clip node (unless dismissed) and none dangle. */
  syncClips(): boolean {
    const p = this.p;
    let changed = false;
    const ids = new Set(p.strips.map((s) => s.id));
    const before = p.graph.nodes.length;
    p.graph.nodes = p.graph.nodes.filter((n) => n.kind !== 'clip' || ids.has(n.stripId!));
    if (p.graph.nodes.length !== before) {
      changed = true;
      this.pruneLinks();
    }
    for (const s of p.strips) {
      const src = store.source(s.sourceId);
      if (!src) continue;
      const aspect = stripAspect(s, src);
      const existing = p.graph.nodes.find((n) => n.kind === 'clip' && n.stripId === s.id);
      if (existing) {
        if (Math.abs((existing.aspect ?? 0) - aspect) > 0.001) {
          existing.aspect = aspect;
          existing.h = existing.w / aspect;
          changed = true;
        }
        continue;
      }
      if (p.graph.dismissed.includes(s.id)) continue;
      const g = store.sourceNode(s.sourceId);
      if (!g) continue;
      const scope = g.exploded ? g.parent : g.id;
      const sibs = p.graph.nodes.filter((n) => n.kind === 'clip' && n.parent === scope && n.sourceId === s.sourceId);
      let x: number, y: number;
      if (sibs.length) {
        const bx = Math.min(...sibs.map((n) => n.x));
        const by = Math.min(...sibs.map((n) => n.y));
        x = bx + (sibs.length % 4) * (CLIP_W + 64);
        y = by + Math.floor(sibs.length / 4) * (CLIP_W / (16 / 9) + 280);
      } else if (scope === g.id) {
        x = 0; y = 0;
      } else {
        x = g.x + g.w + 120; y = g.y;
      }
      const clip: GNode = {
        id: uid(), kind: 'clip', parent: scope, stripId: s.id, sourceId: s.sourceId,
        x, y, w: CLIP_W, h: CLIP_W / aspect, aspect, frameId: g.exploded ? g.frameId ?? null : null,
      };
      p.graph.nodes.push(clip);
      // exploded: new clips join the video's loop of links too
      if (g.exploded) p.graph.links.push({ id: uid(), from: g.id, to: clip.id, auto: 'explode' }, { id: uid(), from: clip.id, to: g.id, auto: 'explode' });
      changed = true;
    }
    return changed;
  }

  private onStripsChanged = rafThrottle(() => {
    if (!this.active || !store.p) return;
    const structural = this.syncClips();
    const present = new Set(this.p.graph.nodes.filter(this.inScope).map((n) => n.id));
    if (structural || present.size !== this.nvs.size || [...present].some((id) => !this.nvs.has(id))) {
      this.rebuild();
      return;
    }
    for (const nv of this.nvs.values()) if (nv.n.kind !== 'text') this.renderNode(nv);
    this.drawLinks();
  });

  // ───────────────────────── nodes ─────────────────────────

  private addNV(n: GNode): NV {
    const el = h('div', { class: `node ${n.kind}`, dataset: { id: n.id } });
    const nv: NV = { n, el, bw: n.w, bh: n.h + 50, visible: false, hover: false, wantUrl: '', range: null };
    if (n.kind === 'source' || n.kind === 'clip') {
      const v = h('video', { muted: true, playsInline: true, preload: 'metadata', disablePictureInPicture: true });
      v.muted = true;
      v.addEventListener('timeupdate', () => this.onTime(nv));
      v.addEventListener('loadedmetadata', () => this.onMeta(nv));
      v.addEventListener('error', () => this.onVideoError(nv));
      nv.video = v;
      el.addEventListener('pointerenter', () => { nv.hover = true; this.updatePlay(nv); });
      el.addEventListener('pointerleave', () => { nv.hover = false; this.updatePlay(nv); });
    }
    this.nvs.set(n.id, nv);
    this.renderNode(nv);
    this.place(nv);
    this.nodesL.append(el);
    this.ro.observe(el);
    return nv;
  }

  /** (Re)build a node's inner DOM, reusing its <video>. */
  private renderNode(nv: NV) {
    const n = nv.n;
    const el = nv.el;
    const kids: (HTMLElement | null)[] = [];
    if (n.kind === 'source') {
      const src = store.source(n.sourceId);
      const strips = n.sourceId ? store.stripsOf(n.sourceId) : [];
      const stills = n.sourceId ? this.stillsOf(n.sourceId) : 0;
      const D = src?.duration || Math.max(1, ...strips.map((s) => s.end));
      el.classList.toggle('group', strips.length + stills > 0 && !n.ref && !n.exploded);
      nv.sub = h('div', { class: 'node-sub' });
      const media = h('div', { class: 'media', style: { height: n.h + 'px' } }, nv.video!, nv.sub,
        h('span', { class: 'chip media-chip' }, dur(src?.duration ?? 0)),
        h('div', { class: 'ov' },
          h('button', { class: 'pb', onclick: () => n.sourceId && this.onEditMarkers(n.sourceId) }, icon('markers', 13, 1.7), 'Markers'),
          strips.length + stills && !n.ref && !n.exploded ? h('button', { class: 'pb ghost', onclick: () => this.enter(n.id) }, icon('enter', 13, 1.7), 'Enter') : null,
        ),
      );
      const bar = h('div', { class: 'bar' }, ...strips.map((s) => h('div', {
        class: 'seg', style: { left: (s.start / D) * 100 + '%', width: Math.max(0.6, ((s.end - s.start) / D) * 100) + '%', background: s.color },
      })));
      const foot = h('div', { class: 'foot' },
        h('div', { class: 'foot-row' },
          h('span', { class: 'nm' + (strips.length ? '' : ' dim') }, src?.name ?? 'Missing video'),
          src?.proxyKind === 'preview' ? h('span', { class: 'chip', title: 'This file\'s video stream is damaged, so the canvas plays a short preview of the start. Clips and the editor use the full video.' }, 'preview') : null,
          h('span', { class: 'chip' }, strips.length + stills ? [strips.length && `${strips.length} clip${strips.length > 1 ? 's' : ''}`, stills && `${stills} still${stills > 1 ? 's' : ''}`].filter(Boolean).join(' · ') : 'no markers'),
        ),
        bar,
      );
      kids.push(h('div', { class: 'stack' }), h('div', { class: 'card' }, media, foot));
    } else if (n.kind === 'clip') {
      const s = store.strip(n.stripId);
      const src = store.source(n.sourceId);
      const color = s?.color ?? '#888';
      el.style.setProperty('--c', color);
      const notes = h('div', { class: 'notes' });
      for (const info of s?.infos ?? []) {
        if (!info.html) continue;
        notes.append(h('div', { class: 'note', dataset: { s: String(info.start), e: String(info.end) }, html: info.html }));
      }
      nv.notes = notes;
      kids.push(h('div', { class: 'card' },
        h('div', { class: 'hd' }, h('span', { class: 'dot', style: { background: color } }),
          h('span', { class: 'nm' }, s?.label || src?.name || 'Clip'),
          s?.crop ? h('span', { class: 'chip' }, 'crop') : null,
          h('span', { class: 'chip' }, dur(s ? s.end - s.start : 0))),
        h('div', { class: 'media', style: { height: n.h + 'px' } }, nv.video!, (nv.sub = h('div', { class: 'node-sub' }))),
        notes.childElementCount ? notes : null,
      ));
    } else if (n.kind === 'image') {
      const img = h('img', { src: n.path ? fileUrl(n.path) : '', draggable: false, alt: '' });
      img.addEventListener('load', () => {
        if (!n.aspect && img.naturalWidth) { n.aspect = img.naturalWidth / img.naturalHeight; n.h = n.w / n.aspect; media.style.height = n.h + 'px'; store.touch(); }
      });
      const media = h('div', { class: 'media img', style: { height: n.h + 'px' } }, img,
        n.docRef ? null : h('span', { class: 'chip img-name' }, n.sourceId && n.time !== undefined ? `${store.source(n.sourceId)?.name ?? ''} · ${dur(n.time)}` : n.name ?? ''));
      const ref = n.docRef;
      kids.push(h('div', { class: 'card imgcard' }, media,
        ref ? h('div', { class: 'doc-ref', title: 'Double-click to open the source in the reader' },
          h('span', { class: `badge ${ref.format}` }, ref.format.toUpperCase()),
          h('span', { class: 'nm' }, ref.name),
          ref.page ? h('span', { class: 'chip' }, `p. ${ref.page}`) : null) : null));
    } else if (n.kind === 'doc') {
      const d = this.p.docs?.[n.docId!];
      if (d) ensureCover(d);
      if (d?.aspect && Math.abs((n.aspect ?? 0) - d.aspect) > 0.01) { n.aspect = d.aspect; n.h = n.w / d.aspect; }
      const pct = d?.progress?.pct ?? (d?.progress?.page && d.pages ? d.progress.page / d.pages : 0);
      const where = d?.progress?.page ? `p. ${d.progress.page}${d.pages ? ' / ' + d.pages : ''}` : d?.progress?.pct ? `${Math.round(d.progress.pct * 100)}%` : d?.pages ? `${d.pages} pages` : 'unread';
      kids.push(h('div', { class: 'card doccard' },
        h('div', { class: 'media cover', style: { height: n.h + 'px' } },
          d?.cover ? h('img', { src: fileUrl(d.cover), draggable: false, alt: '' }) : h('div', { class: 'cover-ph' }, d?.name ?? 'Document'),
          h('div', { class: 'ov' }, h('button', { class: 'pb', onclick: () => d && this.onOpenDoc(this.refFor(d)) }, icon('book', 13, 1.7), 'Read'))),
        h('div', { class: 'foot' },
          h('div', { class: 'foot-row' }, h('span', { class: `badge ${d?.format ?? 'pdf'}` }, (d?.format ?? '?').toUpperCase()), h('span', { class: 'nm' }, d?.name ?? 'Missing'), h('span', { class: 'chip' }, where)),
          h('div', { class: 'bar' }, h('div', { class: 'seg', style: { left: '0', width: Math.round(pct * 100) + '%', background: '#ececef' } })))));
    } else {
      const body = h('div', { class: 'tbody', html: n.html || '' });
      nv.body = body;
      kids.push(h('div', { class: 'card textcard', style: n.color ? { '--c': n.color } as any : undefined }, body));
    }
    kids.push(h('div', { class: 'port l' }), h('div', { class: 'port r' }), h('div', { class: 'rs' }));
    if (n.loop) kids.push(h('div', { class: 'loop-badge' }, icon('loop', 11, 1.8)));
    el.replaceChildren(...kids.filter(Boolean) as HTMLElement[]);
    el.classList.toggle('sel', this.sel.has(n.id));
    if (nv.video) this.setSource(nv);
  }

  private place(nv: NV) {
    const s = nv.el.style;
    s.left = nv.n.x + 'px';
    s.top = nv.n.y + 'px';
    s.width = nv.n.w + 'px';
  }

  private setSource(nv: NV) {
    const n = nv.n;
    const v = nv.video!;
    let url = '';
    let range: [number, number] | null = null;
    let crop = null;
    if (n.kind === 'source') {
      const src = store.source(n.sourceId);
      if (src) url = fileUrl(playPath(src, false));
    } else {
      const s = store.strip(n.stripId);
      const src = store.source(n.sourceId);
      if (s && src) {
        const c = this.p.clips[s.id];
        if (c && c.key === clipKey(s, src)) { url = fileUrl(c.path); this.setConv(nv, null); }
        else if (src.proxyKind === 'preview') {
          // damaged source: only a short preview is playable; wait for ffmpeg to render the clip
          this.setConv(nv, 'Rendering clip…');
        } else {
          url = fileUrl(playPath(src, false)) + `#t=${s.start.toFixed(2)}`;
          range = [s.start, s.end];
          crop = s.crop;
        }
      }
    }
    nv.range = range;
    v.loop = !range;
    if (crop) {
      Object.assign(v.style, {
        width: 100 / crop.w + '%', height: 100 / crop.h + '%',
        left: (-crop.x / crop.w) * 100 + '%', top: (-crop.y / crop.h) * 100 + '%', objectFit: 'fill',
      });
    } else Object.assign(v.style, { width: '100%', height: '100%', left: '0', top: '0', objectFit: 'cover' });
    if (nv.wantUrl !== url) {
      nv.wantUrl = url;
      if (v.getAttribute('src')) this.loadVideo(nv);
    }
  }

  private loadVideo(nv: NV) {
    const v = nv.video;
    if (!v || !nv.wantUrl || v.getAttribute('src') === nv.wantUrl) return;
    v.src = nv.wantUrl;
  }

  /** The browser couldn't play this file: make a playable copy and switch to it. */
  private onVideoError(nv: NV) {
    const v = nv.video;
    const src = store.source(nv.n.sourceId);
    if (!v || !src || !v.getAttribute('src')) return;
    const copied = !!(src.proxyAv || src.proxy);
    if (copied && !canEscalate(src, false)) { this.setConv(nv, "Can't play this file"); return; }
    this.setConv(nv, copied ? 'Re-encoding for playback…' : 'Making playable copy…');
    ensureProxy(src, false, copied).then((p) => { if (!p) this.setConv(nv, "Can't play this file"); });
  }

  private setConv(nv: NV, text: string | null) {
    const media = nv.el.querySelector<HTMLElement>('.media');
    if (!media) return;
    let el = media.querySelector<HTMLElement>('.conv');
    if (!text) { el?.remove(); return; }
    if (!el) { el = h('div', { class: 'conv' }); media.append(el); }
    el.textContent = text;
  }

  private onMeta(nv: NV) {
    const n = nv.n;
    const v = nv.video!;
    if (n.kind === 'source' && v.videoWidth) {
      const src = store.source(n.sourceId);
      if (src && (!src.width || !src.duration)) {
        src.width = v.videoWidth;
        src.height = v.videoHeight;
        src.duration = v.duration || src.duration;
        n.aspect = v.videoWidth / v.videoHeight;
        n.h = n.w / n.aspect;
        this.renderNode(nv);
        store.touch();
      }
    }
  }

  private onTime(nv: NV) {
    const v = nv.video!;
    if (nv.sub) {
      let text = '';
      if (subtitles.on) {
        const src = store.source(nv.n.sourceId);
        const base = nv.n.kind === 'clip' && !nv.range ? store.strip(nv.n.stripId)?.start ?? 0 : 0;
        text = cueAt(cuesNow(src), base + v.currentTime);
      }
      if (nv.sub.textContent !== text) nv.sub.textContent = text;
    }
    if (nv.range) {
      const [a, b] = nv.range;
      if (v.currentTime >= b || v.currentTime < a - 0.3) v.currentTime = a;
    }
    if (nv.notes && nv.notes.childElementCount) {
      const s = store.strip(nv.n.stripId);
      if (!s) return;
      const t = nv.range ? v.currentTime : s.start + v.currentTime;
      for (const el of nv.notes.children as HTMLCollectionOf<HTMLElement>) {
        el.classList.toggle('on', t >= +el.dataset.s! && t < +el.dataset.e!);
      }
    }
  }

  private updatePlay(nv: NV) {
    const v = nv.video;
    if (!v) return;
    const want = this.active && nv.visible && (nv.hover || !!nv.n.loop || this.playAll);
    if (want) {
      this.loadVideo(nv);
      if (v.paused) v.play().catch(() => {});
    } else if (!v.paused) v.pause();
  }

  private togglePlayAll() {
    this.playAll = !this.playAll;
    this.playBtn.classList.toggle('on', this.playAll);
    for (const nv of this.nvs.values()) this.updatePlay(nv);
  }

  // ───────────────────────── frames ─────────────────────────

  private buildFrame(f: GFrame): HTMLElement {
    const el = h('div', { class: 'frame', dataset: { id: f.id } },
      h('div', { class: 'frame-title' }, h('span', { class: 'dot' }), h('span', { class: 'ft-text' }, f.title)),
      ...['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'].map((d) => h('div', { class: `fh ${d}`, dataset: { h: d } })),
    );
    this.styleFrame(el, f);
    this.fvs.set(f.id, el);
    return el;
  }

  private styleFrame(el: HTMLElement, f: GFrame) {
    Object.assign(el.style, { left: f.x + 'px', top: f.y + 'px', width: f.w + 'px', height: f.h + 'px' });
    el.style.setProperty('--c', f.color);
    el.classList.toggle('sel', this.sel.has(f.id));
  }

  private frame(id: string) { return this.p.graph.frames.find((f) => f.id === id); }

  /** Smallest frame in scope containing the point. */
  private frameAt(x: number, y: number, exclude?: Set<string>): GFrame | null {
    let best: GFrame | null = null;
    for (const f of this.p.graph.frames) {
      if (f.parent !== this.scope || exclude?.has(f.id)) continue;
      if (x >= f.x && x <= f.x + f.w && y >= f.y && y <= f.y + f.h && (!best || f.w * f.h < best.w * best.h)) best = f;
    }
    return best;
  }

  private nodeCenter(n: GNode) {
    const nv = this.nvs.get(n.id);
    return { x: n.x + (nv?.bw ?? n.w) / 2, y: n.y + Math.min(nv?.bh ?? n.h, n.h + 30) / 2 };
  }

  frameSelection() {
    const nodes = [...this.sel].map((id) => this.nvs.get(id)).filter(Boolean) as NV[];
    if (!nodes.length) { toast('Select some nodes to frame'); return; }
    store.checkpoint();
    const b = this.bounds(nodes);
    const pad = 28;
    const f: GFrame = {
      id: uid(), parent: this.scope, x: b.x - pad, y: b.y - pad, w: b.w + pad * 2, h: b.h + pad * 2,
      color: PALETTE[this.p.graph.frames.length % (PALETTE.length - 1)], title: 'Frame',
    };
    this.p.graph.frames.push(f);
    for (const nv of nodes) nv.n.frameId = f.id;
    this.framesL.append(this.buildFrame(f));
    this.sel = new Set([f.id]);
    this.refreshSel();
    store.commit('graph');
    this.renameFrame(f);
  }

  private async renameFrame(f: GFrame) {
    const t = await promptBox('Frame title', f.title, 'Rename');
    if (!t) return;
    store.checkpoint();
    f.title = t;
    const el = this.fvs.get(f.id);
    el?.querySelector('.ft-text')?.replaceChildren(t);
    store.commit('graph');
  }

  // ───────────────────────── links ─────────────────────────

  private drawLinks = rafThrottle(() => {
    if (!store.p) return;
    const accent = this.accent();
    const colors = new Set<string>(['#8a8a93', accent]);
    const parts: string[] = [];
    for (const l of this.p.graph.links) {
      const a = this.nvs.get(l.from);
      const b = this.nvs.get(l.to);
      if (!a || !b) continue;
      const d = this.linkPath(a, b);
      const sel = this.selLink === l.id;
      const c = sel ? accent : l.color ?? '#8a8a93';
      colors.add(c);
      parts.push(`<g data-link="${l.id}"><path class="link-hit" d="${d}"/><path class="link${sel ? ' sel' : ''}" d="${d}" stroke="${c}" marker-end="url(#ar-${c.slice(1)})"/></g>`);
    }
    const defs = [...colors].map((c) =>
      `<marker id="ar-${c.slice(1)}" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 1L9 5L0 9z" fill="${c}"/></marker>`).join('');
    this.svg.innerHTML = `<defs>${defs}</defs>${parts.join('')}`;
    if (this.tempLink) this.svg.append(this.tempLink);
  });

  private linkPath(a: NV, b: NV): string {
    const A = { x: a.n.x, y: a.n.y, w: a.bw, h: a.bh };
    const B = { x: b.n.x, y: b.n.y, w: b.bw, h: b.bh };
    let x1, y1, x2, y2, n1, n2;
    if (B.x > A.x + A.w) { x1 = A.x + A.w; y1 = A.y + A.h / 2; x2 = B.x; y2 = B.y + B.h / 2; n1 = [1, 0]; n2 = [-1, 0]; }
    else if (B.x + B.w < A.x) { x1 = A.x; y1 = A.y + A.h / 2; x2 = B.x + B.w; y2 = B.y + B.h / 2; n1 = [-1, 0]; n2 = [1, 0]; }
    else if (B.y > A.y + A.h) { x1 = A.x + A.w / 2; y1 = A.y + A.h; x2 = B.x + B.w / 2; y2 = B.y; n1 = [0, 1]; n2 = [0, -1]; }
    else { x1 = A.x + A.w / 2; y1 = A.y; x2 = B.x + B.w / 2; y2 = B.y + B.h; n1 = [0, -1]; n2 = [0, 1]; }
    return this.curve(x1, y1, x2, y2, n1, n2);
  }

  private curve(x1: number, y1: number, x2: number, y2: number, n1: number[], n2: number[]) {
    const c = Math.max(30, Math.hypot(x2 - x1, y2 - y1) * 0.38);
    return `M${x1} ${y1} C${x1 + n1[0] * c} ${y1 + n1[1] * c} ${x2 + n2[0] * c} ${y2 + n2[1] * c} ${x2} ${y2}`;
  }

  private pruneLinks() {
    const ids = new Set(this.p.graph.nodes.map((n) => n.id));
    this.p.graph.links = this.p.graph.links.filter((l) => ids.has(l.from) && ids.has(l.to));
  }

  // ───────────────────────── view ─────────────────────────

  private applyView = () => {
    const { x, y, z } = this.view;
    this.world.style.transform = `translate3d(${x}px, ${y}px, 0) scale(${z})`;
    this.annoTop.style.transform = this.world.style.transform;
    if (this.arrangeBar?.style.display !== 'none') this.placeArrangeBar();
    let g = GRID * z;
    while (g < 10) g *= 4;
    this.el.style.backgroundSize = `${g}px ${g}px`;
    this.el.style.backgroundPosition = `${x}px ${y}px`;
    this.el.classList.toggle('lod-mid', z < 0.6);
    this.el.classList.toggle('lod-far', z < 0.25);
    this.zoomLabel.textContent = Math.round(z * 100) + '%';
    this.world.classList.add('moving');
    clearTimeout(this.settle);
    this.settle = window.setTimeout(() => {
      this.world.classList.remove('moving');
      if (store.p) { store.p.graph.views[this.scopeKey] = { ...this.view }; store.touch(); }
    }, 180);
    this.cull();
    this.drawMini();
    this.positionEditBar();
    this.anno?.onView();
  };

  private cull = rafThrottle(() => {
    if (!store.p) return;
    const W = this.el.clientWidth;
    const H = this.el.clientHeight;
    const { x, y, z } = this.view;
    const m = 120;
    for (const nv of this.nvs.values()) {
      const sx = nv.n.x * z + x;
      const sy = nv.n.y * z + y;
      const vis = sx + nv.bw * z > -m && sy + nv.bh * z > -m && sx < W + m && sy < H + m;
      if (vis && !nv.visible) this.loadVideo(nv);
      if (vis !== nv.visible) { nv.visible = vis; this.updatePlay(nv); }
    }
  });

  private toWorld(cx: number, cy: number) {
    const r = this.el.getBoundingClientRect();
    return { x: (cx - r.left - this.view.x) / this.view.z, y: (cy - r.top - this.view.y) / this.view.z };
  }

  private zoomAt(cx: number, cy: number, z: number) {
    const r = this.el.getBoundingClientRect();
    const px = cx - r.left;
    const py = cy - r.top;
    const nz = clamp(z, 0.04, 4);
    const k = nz / this.view.z;
    this.view = { x: px - (px - this.view.x) * k, y: py - (py - this.view.y) * k, z: nz };
    this.applyView();
  }

  private bounds(nvs: NV[], frames: GFrame[] = []) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const nv of nvs) {
      x0 = Math.min(x0, nv.n.x); y0 = Math.min(y0, nv.n.y);
      x1 = Math.max(x1, nv.n.x + nv.bw); y1 = Math.max(y1, nv.n.y + nv.bh);
    }
    for (const f of frames) {
      x0 = Math.min(x0, f.x); y0 = Math.min(y0, f.y - 30);
      x1 = Math.max(x1, f.x + f.w); y1 = Math.max(y1, f.y + f.h);
    }
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }

  fit(animate = true) {
    const nvs = [...this.nvs.values()];
    const frames = this.p.graph.frames.filter((f) => f.parent === this.scope);
    const W = this.el.clientWidth || 1200;
    const H = this.el.clientHeight || 800;
    if (!nvs.length && !frames.length) {
      this.view = { x: W / 2, y: H / 2, z: 1 };
      this.applyView();
      return;
    }
    const b = this.bounds(nvs, frames);
    const z = clamp(Math.min((W - 160) / b.w, (H - 200) / b.h), 0.05, 1.2);
    const target = { x: (W - b.w * z) / 2 - b.x * z, y: (H - b.h * z) / 2 - b.y * z + 20, z };
    if (!animate) { this.view = target; this.applyView(); return; }
    const from = { ...this.view };
    const t0 = performance.now();
    const step = (t: number) => {
      const k = Math.min(1, (t - t0) / 260);
      const e = 1 - Math.pow(1 - k, 3);
      this.view = { x: from.x + (target.x - from.x) * e, y: from.y + (target.y - from.y) * e, z: from.z + (target.z - from.z) * e };
      this.applyView();
      if (k < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }

  private drawMini = rafThrottle(() => {
    if (!store.p) return;
    const c = this.mini;
    const ctx = c.getContext('2d')!;
    ctx.clearRect(0, 0, c.width, c.height);
    const nvs = [...this.nvs.values()];
    const frames = this.p.graph.frames.filter((f) => f.parent === this.scope);
    const W = this.el.clientWidth;
    const H = this.el.clientHeight;
    const vp = { x: -this.view.x / this.view.z, y: -this.view.y / this.view.z, w: W / this.view.z, h: H / this.view.z };
    let b = nvs.length || frames.length ? this.bounds(nvs, frames) : vp;
    const x0 = Math.min(b.x, vp.x), y0 = Math.min(b.y, vp.y);
    b = { x: x0, y: y0, w: Math.max(b.x + b.w, vp.x + vp.w) - x0, h: Math.max(b.y + b.h, vp.y + vp.h) - y0 };
    const s = Math.min((c.width - 24) / b.w, (c.height - 24) / b.h);
    const ox = (c.width - b.w * s) / 2 - b.x * s;
    const oy = (c.height - b.h * s) / 2 - b.y * s;
    (this.mini as any)._map = { s, ox, oy };
    for (const f of frames) {
      ctx.fillStyle = f.color + '22';
      ctx.strokeStyle = f.color + 'aa';
      ctx.lineWidth = 1.5;
      ctx.fillRect(ox + f.x * s, oy + f.y * s, f.w * s, f.h * s);
      ctx.strokeRect(ox + f.x * s, oy + f.y * s, f.w * s, f.h * s);
    }
    for (const nv of nvs) {
      ctx.fillStyle = nv.n.kind === 'text' ? '#5c5c64' : '#8a8a93';
      ctx.fillRect(ox + nv.n.x * s, oy + nv.n.y * s, Math.max(2, nv.bw * s), Math.max(2, nv.bh * s));
    }
    ctx.strokeStyle = '#ececef';
    ctx.lineWidth = 2;
    ctx.strokeRect(ox + vp.x * s, oy + vp.y * s, vp.w * s, vp.h * s);
  });

  private onMini = (e: PointerEvent) => {
    e.stopPropagation();
    const go = (ev: PointerEvent) => {
      const m = (this.mini as any)._map;
      if (!m) return;
      const r = this.mini.getBoundingClientRect();
      const k = this.mini.width / r.width;
      const wx = ((ev.clientX - r.left) * k - m.ox) / m.s;
      const wy = ((ev.clientY - r.top) * k - m.oy) / m.s;
      this.view.x = this.el.clientWidth / 2 - wx * this.view.z;
      this.view.y = this.el.clientHeight / 2 - wy * this.view.z;
      this.applyView();
    };
    go(e);
    this.mini.setPointerCapture(e.pointerId);
    const up = () => { this.mini.removeEventListener('pointermove', go); this.mini.removeEventListener('pointerup', up); };
    this.mini.addEventListener('pointermove', go);
    this.mini.addEventListener('pointerup', up);
  };

  // ───────────────────────── input ─────────────────────────

  private onWheel = (e: WheelEvent) => {
    if ((e.target as HTMLElement).closest('.cv-ui')) return;
    if (this.editing && (e.target as HTMLElement).closest('.tbody')) return;
    e.preventDefault();
    if (e.shiftKey) {
      this.view.x -= e.deltaY + e.deltaX;
      this.applyView();
      return;
    }
    const k = Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0016));
    this.zoomAt(e.clientX, e.clientY, this.view.z * k);
  };

  private drag(e: PointerEvent, move: (ev: PointerEvent, dx: number, dy: number) => void, up?: (ev: PointerEvent, moved: boolean) => void, slop = 3) {
    const sx = e.clientX;
    const sy = e.clientY;
    let moved = false;
    this.el.setPointerCapture(e.pointerId);
    const mv = (ev: PointerEvent) => {
      const dx = ev.clientX - sx;
      const dy = ev.clientY - sy;
      if (!moved && Math.hypot(dx, dy) < slop) return;
      moved = true;
      move(ev, dx, dy);
    };
    const end = (ev: PointerEvent) => {
      this.el.removeEventListener('pointermove', mv);
      this.el.removeEventListener('pointerup', end);
      this.el.removeEventListener('pointercancel', end);
      up?.(ev, moved);
    };
    this.el.addEventListener('pointermove', mv);
    this.el.addEventListener('pointerup', end);
    this.el.addEventListener('pointercancel', end);
  }

  private onDown = (e: PointerEvent) => {
    const t = e.target as HTMLElement;
    if (t.closest('.cv-ui')) return;
    if (this.editing) {
      if (t.closest(`[data-id="${this.editing.id}"] .tbody`)) return;
      this.stopEditing();
    }
    closeMenu();
    this.el.focus({ preventScroll: true });

    if (e.button === 1 || e.button === 2 || (e.button === 0 && this.spaceDown)) {
      e.preventDefault();
      const v0 = { ...this.view };
      this.el.classList.add('panning');
      this.drag(e, (_ev, dx, dy) => {
        this.view.x = v0.x + dx;
        this.view.y = v0.y + dy;
        this.applyView();
      }, (ev, moved) => {
        this.el.classList.remove('panning');
        if (!moved && e.button === 2) this.openContext(e, ev);
      }, e.button === 2 ? 10 : 3);
      return;
    }
    if (this.anno.active && (e.button === 0 || e.button === 5)) { this.anno.onDown(e); return; }
    if (e.button !== 0) return;
    if (t.closest('.ov button')) return;

    const nodeEl = t.closest<HTMLElement>('.node');
    const frameEl = t.closest<HTMLElement>('.frame');
    const linkG = t.closest('[data-link]');

    if (t.classList.contains('port') && nodeEl) return this.startLink(e, nodeEl.dataset.id!);
    if (t.classList.contains('rs') && nodeEl) return this.startResizeNode(e, nodeEl.dataset.id!);
    if (t.classList.contains('fh') && frameEl) return this.startResizeFrame(e, frameEl.dataset.id!, t.dataset.h!);
    if (t.closest('.frame-title .dot') && frameEl) {
      const f = this.frame(frameEl.dataset.id!);
      if (f) this.frameColor(f, t);
      return;
    }
    const id = nodeEl?.dataset.id ?? frameEl?.dataset.id;
    if (id) {
      const wasSel = this.sel.has(id);
      if (e.shiftKey || e.ctrlKey) {
        if (wasSel) this.sel.delete(id); else this.sel.add(id);
      } else if (!wasSel) this.sel = new Set([id]);
      this.selLink = null;
      this.refreshSel();
      this.startMove(e, (moved) => {
        if (!moved && wasSel && !e.shiftKey && !e.ctrlKey) { this.sel = new Set([id]); this.refreshSel(); }
      });
      return;
    }
    if (linkG) {
      this.selLink = linkG.getAttribute('data-link');
      this.sel.clear();
      this.refreshSel();
      this.drawLinks();
      return;
    }
    if (!e.shiftKey) { this.sel.clear(); this.selLink = null; this.refreshSel(); this.drawLinks(); }
    this.startMarquee(e);
  };

  private refreshSel() {
    for (const [id, nv] of this.nvs) nv.el.classList.toggle('sel', this.sel.has(id));
    for (const [id, el] of this.fvs) el.classList.toggle('sel', this.sel.has(id));
    this.placeArrangeBar();
  }

  private startMove(e: PointerEvent, done: (moved: boolean) => void) {
    const frames = [...this.sel].map((id) => this.frame(id)).filter(Boolean) as GFrame[];
    const fids = new Set(frames.map((f) => f.id));
    const nodes = new Map<string, NV>();
    for (const id of this.sel) { const nv = this.nvs.get(id); if (nv) nodes.set(id, nv); }
    for (const nv of this.nvs.values()) if (nv.n.frameId && fids.has(nv.n.frameId)) nodes.set(nv.n.id, nv);
    const o = new Map<string, { x: number; y: number }>();
    for (const nv of nodes.values()) o.set(nv.n.id, { x: nv.n.x, y: nv.n.y });
    for (const f of frames) o.set(f.id, { x: f.x, y: f.y });
    const free = [...nodes.values()].filter((nv) => !(nv.n.frameId && fids.has(nv.n.frameId)));
    let target: HTMLElement | null = null;
    let cp = false;

    this.drag(e, (_ev, dx, dy) => {
      if (!cp) { store.checkpoint(); cp = true; this.el.classList.add('dragging'); }
      const z = this.view.z;
      for (const nv of nodes.values()) {
        const p0 = o.get(nv.n.id)!;
        nv.n.x = p0.x + dx / z;
        nv.n.y = p0.y + dy / z;
        this.place(nv);
      }
      for (const f of frames) {
        const p0 = o.get(f.id)!;
        f.x = p0.x + dx / z;
        f.y = p0.y + dy / z;
        this.styleFrame(this.fvs.get(f.id)!, f);
      }
      if (free.length) {
        const c = this.nodeCenter(free[0].n);
        const f = this.frameAt(c.x, c.y, fids);
        const el = f ? this.fvs.get(f.id)! : null;
        if (el !== target) { target?.classList.remove('drop'); el?.classList.add('drop'); target = el; }
      }
      this.drawLinks();
      this.anno.updateAnchors();
      this.placeArrangeBar();
    }, (_ev, moved) => {
      target?.classList.remove('drop');
      this.el.classList.remove('dragging');
      if (moved) {
        for (const nv of free) {
          const c = this.nodeCenter(nv.n);
          nv.n.frameId = this.frameAt(c.x, c.y, fids)?.id ?? null;
        }
        store.commit('graph');
        this.drawMini();
        this.cull();
      }
      done(moved);
    });
  }

  private startResizeNode(e: PointerEvent, id: string) {
    const nv = this.nvs.get(id);
    if (!nv) return;
    const w0 = nv.n.w;
    let cp = false;
    this.drag(e, (_ev, dx) => {
      if (!cp) { store.checkpoint(); cp = true; }
      const w = Math.max(nv.n.kind === 'text' ? 140 : 120, w0 + dx / this.view.z);
      nv.n.w = w;
      if (nv.n.kind !== 'text') {
        nv.n.h = w / (nv.n.aspect || 16 / 9);
        const m = nv.el.querySelector<HTMLElement>('.media');
        if (m) m.style.height = nv.n.h + 'px';
      }
      this.place(nv);
      this.anno.updateAnchors();
    }, (_ev, moved) => { if (moved) store.commit('graph'); });
  }

  /** Resize a frame from handle `dir` (n, ne, e, …); the opposite side stays put. */
  private startResizeFrame(e: PointerEvent, id: string, dir: string) {
    const f = this.frame(id);
    if (!f) return;
    const x0 = f.x, y0 = f.y, w0 = f.w, h0 = f.h;
    const MIN_W = 160, MIN_H = 100;
    let cp = false;
    this.drag(e, (_ev, dx, dy) => {
      if (!cp) { store.checkpoint(); cp = true; }
      const wx = dx / this.view.z, wy = dy / this.view.z;
      if (dir.includes('e')) f.w = Math.max(MIN_W, w0 + wx);
      if (dir.includes('s')) f.h = Math.max(MIN_H, h0 + wy);
      if (dir.includes('w')) { f.w = Math.max(MIN_W, w0 - wx); f.x = x0 + w0 - f.w; }
      if (dir.includes('n')) { f.h = Math.max(MIN_H, h0 - wy); f.y = y0 + h0 - f.h; }
      this.styleFrame(this.fvs.get(id)!, f);
    }, (_ev, moved) => {
      if (!moved) return;
      for (const nv of this.nvs.values()) {
        const c = this.nodeCenter(nv.n);
        const inside = c.x >= f.x && c.x <= f.x + f.w && c.y >= f.y && c.y <= f.y + f.h;
        if (inside && !nv.n.frameId) nv.n.frameId = f.id;
        else if (!inside && nv.n.frameId === f.id) nv.n.frameId = null;
      }
      store.commit('graph');
    });
  }

  private startLink(e: PointerEvent, from: string) {
    const a = this.nvs.get(from)!;
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.classList.add('link', 'temp');
    const accent = this.accent();
    path.setAttribute('stroke', accent);
    path.setAttribute('marker-end', `url(#ar-${accent.slice(1)})`);
    this.tempLink = path;
    this.svg.append(path);
    const right = (e.target as HTMLElement).classList.contains('r');
    const x1 = right ? a.n.x + a.bw : a.n.x;
    const y1 = a.n.y + a.bh / 2;
    this.drag(e, (ev) => {
      const p = this.toWorld(ev.clientX, ev.clientY);
      path.setAttribute('d', this.curve(x1, y1, p.x, p.y, [right ? 1 : -1, 0], [0, 0]));
    }, (ev) => {
      path.remove();
      this.tempLink = null;
      const hit = document.elementFromPoint(ev.clientX, ev.clientY)?.closest<HTMLElement>('.node');
      const to = hit?.dataset.id;
      if (!to || to === from) return;
      if (this.p.graph.links.some((l) => (l.from === from && l.to === to) || (l.from === to && l.to === from))) return;
      store.checkpoint();
      this.p.graph.links.push({ id: uid(), from, to });
      store.commit('graph');
      this.drawLinks();
    });
  }

  private startMarquee(e: PointerEvent) {
    const r = this.el.getBoundingClientRect();
    const sx = e.clientX - r.left;
    const sy = e.clientY - r.top;
    const base = new Set(this.sel);
    this.drag(e, (ev) => {
      const x = ev.clientX - r.left;
      const y = ev.clientY - r.top;
      const m = { x: Math.min(sx, x), y: Math.min(sy, y), w: Math.abs(x - sx), h: Math.abs(y - sy) };
      Object.assign(this.marquee.style, { display: 'block', left: m.x + 'px', top: m.y + 'px', width: m.w + 'px', height: m.h + 'px' });
      const { x: vx, y: vy, z } = this.view;
      const wx0 = (m.x - vx) / z, wy0 = (m.y - vy) / z, wx1 = (m.x + m.w - vx) / z, wy1 = (m.y + m.h - vy) / z;
      this.sel = new Set(base);
      for (const nv of this.nvs.values()) {
        const n = nv.n;
        if (n.x < wx1 && n.x + nv.bw > wx0 && n.y < wy1 && n.y + nv.bh > wy0) this.sel.add(n.id);
      }
      for (const f of this.p.graph.frames) {
        if (f.parent === this.scope && f.x >= wx0 && f.y >= wy0 && f.x + f.w <= wx1 && f.y + f.h <= wy1) this.sel.add(f.id);
      }
      this.refreshSel();
    }, () => { this.marquee.style.display = 'none'; });
  }

  private onDbl = (e: MouseEvent) => {
    // a press on a node captures the pointer for dragging, which retargets the dblclick to the canvas itself
    const t = (document.elementFromPoint(e.clientX, e.clientY) ?? e.target) as HTMLElement;
    if (t.closest('.cv-ui') || t.closest('.ov')) return;
    const nodeEl = t.closest<HTMLElement>('.node');
    if (nodeEl) {
      const n = store.node(nodeEl.dataset.id);
      if (!n) return;
      if (n.kind === 'text') this.startEditing(n.id);
      else if (n.kind === 'clip') this.onEditMarkers(n.sourceId!, n.stripId);
      else if (n.kind === 'image') { if (n.docRef) this.onOpenDoc(n.docRef); else if (n.sourceId) this.onEditMarkers(n.sourceId); }
      else if (n.kind === 'doc') { const d = this.p.docs?.[n.docId!]; if (d) this.onOpenDoc(this.refFor(d)); }
      // every video opens in the editor (seek bar, subtitles…); groups are entered with Enter or the Enter button
      else if (n.sourceId) this.onEditMarkers(n.sourceId);
      return;
    }
    const frameEl = t.closest<HTMLElement>('.frame');
    if (frameEl && t.closest('.frame-title')) {
      const f = this.frame(frameEl.dataset.id!);
      if (f) this.renameFrame(f);
      return;
    }
    const p = this.toWorld(e.clientX, e.clientY);
    this.addText(p);
  };

  // ───────────────────────── text notes ─────────────────────────

  addText(at?: { x: number; y: number }) {
    if (!at) at = this.toWorld(this.el.getBoundingClientRect().left + this.el.clientWidth / 2 - 130, this.el.getBoundingClientRect().top + this.el.clientHeight / 2 - 40);
    store.checkpoint();
    const n: GNode = { id: uid(), kind: 'text', parent: this.scope, x: at.x, y: at.y, w: 260, h: 0, html: '' };
    const f = this.frameAt(at.x, at.y);
    n.frameId = f?.id ?? null;
    this.p.graph.nodes.push(n);
    this.addNV(n);
    this.sel = new Set([n.id]);
    this.refreshSel();
    this.updateChrome();
    store.commit('graph');
    this.startEditing(n.id);
  }

  private startEditing(id: string) {
    const nv = this.nvs.get(id);
    if (!nv?.body) return;
    this.stopEditing();
    const body = nv.body;
    const bar = richToolbar(() => body);
    bar.classList.add('cv-ui', 'float-bar');
    this.el.append(bar);
    const ed: Editing = { id, bar, cp: false, cleanup: () => {} };
    ed.cleanup = makeEditable(body, (html) => {
      if (!ed.cp) { store.checkpoint(); ed.cp = true; }
      nv.n.html = html;
      store.touch();
      this.positionEditBar();
    }, bar);
    this.editing = ed;
    nv.el.classList.add('editing');
    body.focus();
    const r = document.createRange();
    r.selectNodeContents(body);
    r.collapse(false);
    const s = getSelection()!;
    s.removeAllRanges();
    s.addRange(r);
    this.positionEditBar();
  }

  private positionEditBar() {
    if (!this.editing) return;
    const nv = this.nvs.get(this.editing.id);
    if (!nv) return;
    const { x, y, z } = this.view;
    this.editing.bar.style.left = Math.max(8, nv.n.x * z + x) + 'px';
    this.editing.bar.style.top = Math.max(56, nv.n.y * z + y - 44) + 'px';
  }

  private stopEditing(commit = true) {
    const ed = this.editing;
    if (!ed) return;
    this.editing = null;
    ed.cleanup();
    ed.bar.remove();
    const nv = this.nvs.get(ed.id);
    nv?.el.classList.remove('editing');
    getSelection()?.removeAllRanges();
    if (!commit || !nv) return;
    if (!nv.n.html) {
      this.p.graph.nodes = this.p.graph.nodes.filter((n) => n.id !== ed.id);
      this.pruneLinks();
      this.removeNV(ed.id);
      this.drawLinks();
      store.commit('graph');
    } else if (ed.cp) store.commit('graph');
  }

  private removeNV(id: string) {
    const nv = this.nvs.get(id);
    if (!nv) return;
    this.ro.unobserve(nv.el);
    nv.video?.pause();
    nv.el.remove();
    this.nvs.delete(id);
    this.sel.delete(id);
    this.updateChrome();
  }

  // ───────────────────────── groups ─────────────────────────

  /** Ask where the clips go, then spill them around the (still visible) source video. */
  async explode(groupId: string) {
    const g = store.node(groupId);
    if (!g) return;
    this.stopEditing();
    const kids = this.p.graph.nodes.filter((n) => n.parent === g.id && !n.ref);
    let where: Placement = 'right';
    if (kids.length) {
      const r = await askPlacement(kids.length);
      if (!r) return;
      where = r;
    }
    store.checkpoint();
    const p = this.p;
    const frames = p.graph.frames.filter((f) => f.parent === g.id);
    // the in-group copy of the video goes; its links carry over to the video itself
    const refs = new Set(p.graph.nodes.filter((n) => n.parent === g.id && n.ref).map((n) => n.id));
    if (refs.size) {
      for (const l of p.graph.links) { if (refs.has(l.from)) l.from = g.id; if (refs.has(l.to)) l.to = g.id; }
      p.graph.links = p.graph.links.filter((l) => l.from !== l.to);
      p.graph.nodes = p.graph.nodes.filter((n) => !refs.has(n.id));
    }
    const gw = this.nvs.get(g.id)?.bw ?? g.w;
    const gh = this.nvs.get(g.id)?.bh ?? g.h + 48;
    const GAP = 120;
    const nodeH = (n: GNode) => n.h + (n.kind === 'clip' ? 40 : 10);
    if (kids.length || frames.length) {
      for (const n of kids) { n.parent = g.parent; if (!n.frameId) n.frameId = g.frameId ?? null; }
      for (const f of frames) f.parent = g.parent;
      if (where === 'around') {
        // a ring around the video, in timeline order
        const order = [...kids].sort((a, b) => (store.strip(a.stripId)?.start ?? a.time ?? 0) - (store.strip(b.stripId)?.start ?? b.time ?? 0));
        const mw = Math.max(...order.map((n) => n.w)), mh = Math.max(...order.map(nodeH));
        const cx = g.x + gw / 2, cy = g.y + gh / 2;
        const ring = (order.length * (Math.max(mw, mh) + 60)) / (2 * Math.PI);
        const rx = Math.max(gw / 2 + mw / 2 + GAP, ring), ry = Math.max(gh / 2 + mh / 2 + GAP, ring * 0.75);
        order.forEach((n, i) => {
          const a = -Math.PI / 2 + (2 * Math.PI * i) / order.length;
          n.x = cx + rx * Math.cos(a) - n.w / 2;
          n.y = cy + ry * Math.sin(a) - nodeH(n) / 2;
        });
        for (const f of frames) { f.x += cx - f.x; f.y += cy + ry + mh; }
      } else {
        // keep the arrangement from inside the group, set beside the video
        const all = [...kids.map((n) => ({ x: n.x, y: n.y, r: n.x + n.w, b: n.y + nodeH(n) })), ...frames.map((f) => ({ x: f.x, y: f.y, r: f.x + f.w, b: f.y + f.h }))];
        const minX = Math.min(...all.map((b) => b.x)), minY = Math.min(...all.map((b) => b.y));
        const bw = Math.max(...all.map((b) => b.r)) - minX, bh = Math.max(...all.map((b) => b.b)) - minY;
        const at = where === 'right' ? { x: g.x + gw + GAP, y: g.y }
          : where === 'left' ? { x: g.x - GAP - bw, y: g.y }
          : where === 'below' ? { x: g.x, y: g.y + gh + GAP }
          : { x: g.x, y: g.y - GAP - bh };
        const dx = at.x - minX, dy = at.y - minY;
        for (const n of kids) { n.x += dx; n.y += dy; }
        for (const f of frames) { f.x += dx; f.y += dy; }
      }
      this.settleAfterExplode(g, kids, frames, where);
      // the video links to each clip / still, and each links back to the video
      for (const n of kids) {
        if (n.kind !== 'clip' && n.kind !== 'image') continue;
        if (!p.graph.links.some((l) => l.from === g.id && l.to === n.id)) p.graph.links.push({ id: uid(), from: g.id, to: n.id, auto: 'explode' });
        if (!p.graph.links.some((l) => l.from === n.id && l.to === g.id)) p.graph.links.push({ id: uid(), from: n.id, to: g.id, auto: 'explode' });
      }
    }
    g.exploded = true;
    if (this.scope === g.id) {
      this.p.graph.views[this.scopeKey] = { ...this.view };
      this.scope = g.parent;
    }
    this.sel = new Set([g.id, ...kids.map((n) => n.id)]);
    store.commit('graph');
    this.rebuild(true);
    toast(`Exploded ${kids.length} item${kids.length === 1 ? '' : 's'} ${where === 'around' ? 'around' : where === 'left' || where === 'right' ? `to the ${where} of` : where} the video`, 'ok');
  }

  /**
   * After an explode: nothing may overlap. Inside the video's frame, nodes the spilled items landed on are
   * pushed away (in the explode direction, cascading) and the frame grows to fit; then, in the scope,
   * whole frames (with their nodes) and loose nodes are pushed the same way.
   */
  private settleAfterExplode(g: GNode, kids: GNode[], innerFrames: GFrame[], where: Placement) {
    const p = this.p;
    const GAP = 48;
    const scope = g.parent;
    const dir = where === 'right' ? { x: 1, y: 0 } : where === 'left' ? { x: -1, y: 0 } : where === 'below' ? { x: 0, y: 1 } : where === 'above' ? { x: 0, y: -1 } : null;
    const origin = { x: g.x + g.w / 2, y: g.y + g.h / 2 };
    const sizeOf = (n: GNode) => {
      const nv = this.nvs.get(n.id);
      if (nv) return { w: nv.bw, h: nv.bh };
      const notes = n.kind === 'clip' ? (store.strip(n.stripId)?.infos.filter((i) => i.html).length ?? 0) * 56 : 0;
      return { w: n.w, h: n.kind === 'text' ? Math.max(n.h, 140) : n.h + (n.kind === 'image' ? 30 : 64) + notes };
    };
    const nodeBox = (n: GNode): SBox => {
      const s = sizeOf(n);
      return { get x() { return n.x; }, get y() { return n.y; }, w: s.w, h: s.h, move: (dx, dy) => { n.x += dx; n.y += dy; } };
    };
    const frameBox = (f: GFrame): SBox => ({
      get x() { return f.x; }, get y() { return f.y - 34; }, get w() { return f.w; }, get h() { return f.h + 34; },
      move: (dx, dy) => {
        f.x += dx; f.y += dy;
        for (const n of p.graph.nodes) if (n.frameId === f.id && n.parent === f.parent) { n.x += dx; n.y += dy; }
      },
    });
    const fixedIds = new Set([g.id, ...kids.map((n) => n.id)]);
    const innerIds = new Set(innerFrames.map((f) => f.id));

    // 1. inside the video's frame
    const host = g.frameId ? p.graph.frames.find((f) => f.id === g.frameId) : undefined;
    if (host) {
      const members = p.graph.nodes.filter((n) => n.parent === scope && n.frameId === host.id);
      settle(members.filter((n) => fixedIds.has(n.id)).map(nodeBox), members.filter((n) => !fixedIds.has(n.id)).map(nodeBox), dir, origin, GAP);
      const boxes = members.map(nodeBox);
      const pad = GAP * 0.65;
      const x0 = Math.min(host.x, ...boxes.map((b) => b.x - pad));
      const y0 = Math.min(host.y, ...boxes.map((b) => b.y - pad));
      const x1 = Math.max(host.x + host.w, ...boxes.map((b) => b.x + b.w + pad));
      const y1 = Math.max(host.y + host.h, ...boxes.map((b) => b.y + b.h + pad));
      Object.assign(host, { x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
    }

    // 2. the scope: frames as units, loose nodes on their own
    const frames = p.graph.frames.filter((f) => f.parent === scope);
    const loose = p.graph.nodes.filter((n) => n.parent === scope && !n.frameId);
    const fixed: SBox[] = [], movable: SBox[] = [];
    for (const f of frames) (f === host || innerIds.has(f.id) ? fixed : movable).push(frameBox(f));
    for (const n of loose) (fixedIds.has(n.id) ? fixed : movable).push(nodeBox(n));
    settle(fixed, movable, dir, origin, GAP);
  }

  regroup(sourceId: string) {
    const g = store.sourceNode(sourceId);
    if (!g || !g.exploded) return;
    store.checkpoint();
    const kids = this.p.graph.nodes.filter((n) => (n.kind === 'clip' || n.kind === 'image') && n.sourceId === sourceId && n.parent === g.parent);
    if (kids.length) {
      const minX = Math.min(...kids.map((n) => n.x));
      const minY = Math.min(...kids.map((n) => n.y));
      for (const n of kids) { n.parent = g.id; n.x -= minX; n.y -= minY; n.frameId = null; }
    }
    const ids = new Set([g.id, ...kids.map((n) => n.id)]);
    this.p.graph.links = this.p.graph.links.filter((l) => !(l.auto === 'explode' && ids.has(l.from) && ids.has(l.to)));
    g.exploded = false;
    this.sel = new Set([g.id]);
    store.commit('graph');
    this.rebuild(true);
  }

  // ───────────────────────── images & stills ─────────────────────────

  private stillsOf(sourceId: string): number {
    return this.p.graph.nodes.filter((n) => n.kind === 'image' && n.sourceId === sourceId).length;
  }

  /** A source becomes a node group once it has strips or stills. */
  private hasGroup(sourceId: string): boolean {
    return store.stripsOf(sourceId).length > 0 || this.stillsOf(sourceId) > 0;
  }

  /** Add a captured still next to its source's clips (inside the group, or beside them when exploded). */
  /** Enter / leave annotation mode. */
  toggleAnnotate(on = !this.anno.active) {
    this.stopEditing();
    this.anno.setActive(on);
    if (on) { this.sel.clear(); this.selLink = null; this.refreshSel(); this.drawLinks(); }
  }

  /** Reference used to open a document from this shelf in the reader. */
  refFor(d: Doc): DocRef {
    const p = this.p;
    return { path: d.path, name: d.name, format: d.format, docId: d.id, shelfId: p.id, shelfName: p.name, page: d.progress?.page, cfi: d.progress?.cfi };
  }

  /** Selection / link accent of this shelf's theme. */
  private accent(): string { return store.p?.theme?.accent ?? GRAPHITE.accent; }

  /** Shelf theme changed (live while picking). */
  themeChanged() {
    applyTheme(this.el, this.p.theme);
    this.drawLinks();
    this.drawMini();
  }

  /** Reflect the reader's open/closed state on the toolbar button. */
  setReaderOpen(on: boolean) { this.readerBtn.classList.toggle('on', on); }

  /** Reader is see-through: draw annotations above it. */
  setTrace(on: boolean) { this.anno.lift(on); }

  /** A reader screenshot: drop it on the visible canvas, beside the reader window. */
  addSnippet(path: string, w: number, hgt: number, ref: DocRef) {
    const p = this.p;
    const aspect = w && hgt ? w / hgt : 1.4;
    const nw = 300;
    const cr = this.el.getBoundingClientRect();
    const rr = this.readerRect();
    const k = this.snipCount++ % 6;
    // left of the reader when there's room, otherwise near the top-left of the view
    let sx = rr && rr.left - cr.left > nw * this.view.z + 60 ? rr.left - nw * this.view.z - 40 : cr.left + 60;
    let sy = Math.max(cr.top + 76, (rr ? rr.top : cr.top + 80) + 20); // stay below the toolbar
    sx -= k * 14;
    sy += k * 26;
    const at = this.toWorld(sx, sy);
    // slide down past anything already there
    const nh = nw / aspect + 34;
    for (let i = 0; i < 40; i++) {
      const hit = [...this.nvs.values()].some((v) => at.x < v.n.x + v.bw && at.x + nw > v.n.x && at.y < v.n.y + v.bh && at.y + nh > v.n.y);
      if (!hit) break;
      at.y += 40;
    }
    store.checkpoint();
    const n: GNode = { id: uid(), kind: 'image', parent: this.scope, path, name: ref.name, x: at.x, y: at.y, w: nw, h: nw / aspect, aspect, docRef: ref };
    n.frameId = this.frameAt(at.x + nw / 2, at.y + 20)?.id ?? null;
    p.graph.nodes.push(n);
    const nv = this.addNV(n);
    nv.el.classList.add('fresh');
    setTimeout(() => nv.el.classList.remove('fresh'), 1600);
    this.updateChrome();
    store.commit('graph');
  }

  addStill(sourceId: string, path: string, time: number, w: number, hgt: number) {
    const g = store.sourceNode(sourceId);
    if (!g) return;
    const scope = g.exploded ? g.parent : g.id;
    const sibs = this.p.graph.nodes.filter((n) => n.parent === scope && n.sourceId === sourceId && (n.kind === 'clip' || n.kind === 'image'));
    const stills = sibs.filter((n) => n.kind === 'image');
    const aspect = w && hgt ? w / hgt : 16 / 9;
    let x: number, y: number;
    if (stills.length) {
      const last = stills.reduce((a, b) => (b.x + b.w > a.x + a.w ? b : a));
      x = last.x + last.w + 40;
      y = last.y;
    } else if (sibs.length) {
      x = Math.min(...sibs.map((n) => n.x));
      y = Math.max(...sibs.map((n) => n.y + n.h + 70 + (store.strip(n.stripId)?.infos.filter((i) => i.html).length ?? 0) * 56)) + 60;
    } else if (scope === g.id) { x = 0; y = 0; }
    else { x = g.x; y = g.y + g.h + 120; }
    store.checkpoint();
    const still: GNode = {
      id: uid(), kind: 'image', parent: scope, sourceId, path, time, name: store.source(sourceId)?.name,
      x, y, w: 300, h: 300 / aspect, aspect, frameId: g.exploded ? g.frameId ?? null : null,
    };
    this.p.graph.nodes.push(still);
    if (g.exploded) this.p.graph.links.push({ id: uid(), from: g.id, to: still.id, auto: 'explode' }, { id: uid(), from: still.id, to: g.id, auto: 'explode' });
    store.commit('strips');
  }

  /** Ctrl+V: drop a clipboard image onto the canvas (saved into the shelf). */
  async pasteImage(file: File) {
    const ext = (file.type.split('/')[1] || 'png').replace('jpeg', 'jpg');
    let path: string;
    try {
      path = await api.saveAsset(this.p.id, new Uint8Array(await file.arrayBuffer()), ext);
    } catch (e) { toast(String(e), 'error'); return; }
    let aspect = 16 / 9;
    try { const b = await createImageBitmap(file); aspect = b.width / b.height; b.close(); } catch { /* keep default */ }
    const r = this.el.getBoundingClientRect();
    const at = this.toWorld(r.left + r.width / 2 - 160, r.top + r.height / 2 - 100);
    store.checkpoint();
    const n: GNode = { id: uid(), kind: 'image', parent: this.scope, path, name: 'Pasted image', x: at.x, y: at.y, w: 320, h: 320 / aspect, aspect };
    n.frameId = this.frameAt(at.x, at.y)?.id ?? null;
    this.p.graph.nodes.push(n);
    this.addNV(n);
    this.sel = new Set([n.id]);
    this.refreshSel();
    this.updateChrome();
    this.drawLinks();
    store.commit('graph');
  }

  // ───────────────────────── commands ─────────────────────────

  async deleteSelection() {
    const p = this.p;
    if (this.selLink) {
      store.checkpoint();
      p.graph.links = p.graph.links.filter((l) => l.id !== this.selLink);
      this.selLink = null;
      store.commit('graph');
      this.drawLinks();
      return;
    }
    if (!this.sel.size) return;
    const nodes = [...this.sel].map((id) => store.node(id)).filter(Boolean) as GNode[];
    const frames = [...this.sel].map((id) => this.frame(id)).filter(Boolean) as GFrame[];
    const sources = nodes.filter((n) => n.kind === 'source' && !n.ref);
    const stripCount = sources.reduce((a, n) => a + store.stripsOf(n.sourceId!).length, 0);
    if (stripCount) {
      const ok = await confirmBox(
        `Delete ${sources.length > 1 ? `${sources.length} videos` : 'this video'}?`,
        `Its ${stripCount} marker strip${stripCount > 1 ? 's' : ''}, notes and clips are removed too. You can undo with Ctrl+Z.`,
      );
      if (!ok) return;
    }
    store.checkpoint();
    const dead = new Set<string>();
    const deadScopes = new Set<string>();
    for (const n of nodes) {
      dead.add(n.id);
      if (n.kind === 'clip' && n.stripId && !p.graph.dismissed.includes(n.stripId)) p.graph.dismissed.push(n.stripId);
      if (n.kind === 'source' && n.sourceId && !n.ref) {
        deadScopes.add(n.id);
        const sid = n.sourceId;
        const strips = new Set(p.strips.filter((s) => s.sourceId === sid).map((s) => s.id));
        p.strips = p.strips.filter((s) => s.sourceId !== sid);
        for (const id of strips) delete p.clips[id];
        p.graph.dismissed = p.graph.dismissed.filter((id) => !strips.has(id));
        for (const c of p.graph.nodes) if ((c.kind === 'clip' && c.stripId && strips.has(c.stripId)) || (c.kind === 'image' && c.sourceId === sid)) dead.add(c.id);
        delete p.sources[sid];
      }
    }
    // everything living inside a deleted group goes too
    let grew = true;
    while (grew) {
      grew = false;
      for (const n of p.graph.nodes) {
        if (!dead.has(n.id) && n.parent && deadScopes.has(n.parent)) {
          dead.add(n.id);
          if (n.kind === 'source') deadScopes.add(n.id);
          grew = true;
        }
      }
    }
    const deadFrames = new Set(frames.map((f) => f.id));
    p.graph.frames = p.graph.frames.filter((f) => !deadFrames.has(f.id) && !(f.parent && deadScopes.has(f.parent)));
    for (const n of p.graph.nodes) if (n.frameId && deadFrames.has(n.frameId)) n.frameId = null;
    this.anno.detach(dead);
    p.graph.nodes = p.graph.nodes.filter((n) => !dead.has(n.id));
    this.pruneLinks();
    this.sel.clear();
    store.commit('strips');
    this.rebuild(true);
  }

  private toggleLoop(ids: string[]) {
    const nodes = ids.map((id) => store.node(id)).filter((n): n is GNode => !!n && (n.kind === 'source' || n.kind === 'clip'));
    if (!nodes.length) { this.togglePlayAll(); return; }
    const on = !nodes.every((n) => n.loop);
    for (const n of nodes) {
      n.loop = on;
      const nv = this.nvs.get(n.id);
      if (nv) { this.renderNode(nv); this.updatePlay(nv); }
    }
    store.touch();
  }

  /** `down` = the press (its target is what was clicked), `e` = the release (menu position). */
  private openContext(down: PointerEvent, e: PointerEvent) {
    const t = down.target as HTMLElement;
    const nodeEl = t.closest<HTMLElement>('.node');
    const frameEl = t.closest<HTMLElement>('.frame');
    const linkG = t.closest('[data-link]');
    const items: MenuItem[] = [];
    if (nodeEl) {
      const n = store.node(nodeEl.dataset.id)!;
      if (!this.sel.has(n.id)) { this.sel = new Set([n.id]); this.refreshSel(); }
      if (n.kind === 'source') {
        const strips = store.stripsOf(n.sourceId!);
        const hidden = strips.filter((s) => this.p.graph.dismissed.includes(s.id)).length;
        items.push({ label: 'Edit markers', icon: 'markers', kbd: 'E', act: () => this.onEditMarkers(n.sourceId!) });
        if (n.exploded) items.push({ label: 'Regroup clips into the video', icon: 'regroup', act: () => this.regroup(n.sourceId!) });
        else if (this.hasGroup(n.sourceId!) && !n.ref) {
          items.push({ label: 'Enter group', icon: 'enter', kbd: 'Enter', act: () => this.enter(n.id) });
          items.push({ label: 'Explode onto canvas', icon: 'explode', act: () => this.explode(n.id) });
        }
        if (hidden) items.push({ label: `Show ${hidden} hidden clip${hidden > 1 ? 's' : ''}`, icon: 'eye', act: () => this.restoreHidden(n.sourceId!) });
      } else if (n.kind === 'clip') {
        items.push({ label: 'Edit markers', icon: 'markers', kbd: 'E', act: () => this.onEditMarkers(n.sourceId!, n.stripId) });
        const g = store.sourceNode(n.sourceId!);
        if (g?.exploded) items.push({ label: 'Regroup into source', icon: 'regroup', act: () => this.regroup(n.sourceId!) });
      } else if (n.kind === 'image') {
        if (n.docRef) items.push({ label: `Open in reader${n.docRef.page ? ' (p. ' + n.docRef.page + ')' : ''}`, icon: 'book', act: () => this.onOpenDoc(n.docRef!) });
        if (n.sourceId) items.push({ label: 'Open source video', icon: 'markers', act: () => this.onEditMarkers(n.sourceId!) });
      } else if (n.kind === 'doc') {
        const d = this.p.docs?.[n.docId!];
        if (d) items.push({ label: 'Read', icon: 'book', act: () => this.onOpenDoc(this.refFor(d)) });
      } else {
        items.push({ label: 'Edit text', icon: 'edit', act: () => this.startEditing(n.id) });
        items.push({ swatches: true, current: n.color, pick: (c) => { store.checkpoint(); n.color = c; this.renderNode(this.nvs.get(n.id)!); store.commit('graph'); } });
      }
      if (n.kind === 'source' || n.kind === 'clip') items.push({ label: n.loop ? 'Stop looping' : 'Keep looping', icon: 'loop', kbd: 'P', act: () => this.toggleLoop([...this.sel]) });
      if (this.sel.size > 1) items.push({ label: 'Frame selection', icon: 'frame', kbd: 'F', act: () => this.frameSelection() });
      if (this.selNodes().length > 1) {
        items.push(
          { label: 'Arrange: align left', icon: 'frame', act: () => this.arrange('left') },
          { label: 'Arrange: align top', act: () => this.arrange('top') },
          { label: 'Arrange: even spacing across', act: () => this.arrange('hspace') },
          { label: 'Arrange: tidy into a row', act: () => this.arrange('row') },
          { label: 'Arrange: tidy into a column', act: () => this.arrange('column') },
          { label: 'Arrange: tidy into a grid', act: () => this.arrange('grid') },
        );
      }
      const vids = [...this.sel].map((id) => store.node(id)).filter((x) => x?.kind === 'source' || x?.kind === 'clip');
      if (vids.length > 1) items.push({ label: `Link ${vids.length} videos in order`, icon: 'link', act: () => this.linkInOrder(vids as GNode[]) });
      items.push({ label: this.sel.size > 1 ? `Save ${this.sel.size} items…` : n.kind === 'clip' ? 'Save clip…' : n.kind === 'source' ? 'Save video…' : n.kind === 'text' ? 'Save as text…' : 'Save…', icon: 'save', kbd: 'Ctrl+Shift+S', act: () => this.exportSelection(true) });
      if (n.frameId) items.push({ label: 'Remove from frame', act: () => { store.checkpoint(); n.frameId = null; store.commit('graph'); } });
      items.push('-', { label: n.kind === 'clip' ? 'Remove from canvas' : 'Delete', icon: 'trash', kbd: 'Del', danger: true, act: () => this.deleteSelection() });
    } else if (frameEl) {
      const f = this.frame(frameEl.dataset.id!)!;
      this.sel = new Set([f.id]);
      this.refreshSel();
      items.push(
        { label: 'Rename', icon: 'edit', act: () => this.renameFrame(f) },
        { label: 'Save contents…', icon: 'save', kbd: 'Ctrl+Shift+S', act: () => this.exportSelection(true) },
        { swatches: true, current: f.color, pick: (c) => { store.checkpoint(); f.color = c; this.styleFrame(frameEl, f); store.commit('graph'); } },
        '-',
        { label: 'Delete frame (keep contents)', icon: 'trash', danger: true, act: () => this.deleteSelection() },
      );
    } else if (linkG) {
      const id = linkG.getAttribute('data-link')!;
      const l = this.p.graph.links.find((x) => x.id === id)!;
      items.push(
        { swatches: true, current: l.color, pick: (c) => { store.checkpoint(); l.color = c; store.commit('graph'); this.drawLinks(); } },
        '-',
        { label: 'Delete link', icon: 'trash', danger: true, act: () => { this.selLink = id; this.deleteSelection(); } },
      );
    } else {
      const at = this.toWorld(e.clientX, e.clientY);
      items.push(
        { label: 'Text note here', icon: 'text', kbd: 'T', act: () => this.addText(at) },
        { label: 'Add videos…', icon: 'plus', act: () => this.addVideosDialog(at) },
        { label: 'Scan folder…', icon: 'folder', act: () => this.scanFolderDialog(at) },
        '-',
        { label: 'Fit all', icon: 'fit', kbd: 'Home', act: () => this.fit(true) },
      );
      if (this.anno.hasStrokes()) items.push({ label: 'Save annotations as PNG…', icon: 'save', act: () => this.anno.exportPng() });
      if (this.scope) items.push({ label: 'Back to parent', icon: 'back', kbd: 'Esc', act: () => this.enter(store.node(this.scope)?.parent ?? null) });
    }
    contextMenu(e.clientX, e.clientY, items);
  }

  private restoreHidden(sourceId: string) {
    store.checkpoint();
    const ids = new Set(store.stripsOf(sourceId).map((s) => s.id));
    this.p.graph.dismissed = this.p.graph.dismissed.filter((id) => !ids.has(id));
    this.syncClips();
    store.commit('graph');
    this.rebuild(true);
  }

  private viewCenter() {
    const r = this.el.getBoundingClientRect();
    return this.toWorld(r.left + r.width / 2 - 200, r.top + r.height / 2 - 150);
  }

  async addVideosDialog(at?: { x: number; y: number }) {
    const r = await openDialog({ multiple: true, filters: [{ name: 'Videos, images & documents', extensions: [...VIDEO_EXT, ...IMAGE_EXT, 'pdf', 'epub', 'cbz'] }] });
    if (!r) return;
    this.importAt(Array.isArray(r) ? r : [r], at ?? this.viewCenter());
  }

  async scanFolderDialog(at?: { x: number; y: number }) {
    const r = await openDialog({ directory: true });
    if (!r || Array.isArray(r)) return;
    this.importAt([r], at ?? this.viewCenter());
  }

  dropPaths(paths: string[], cx: number, cy: number) {
    this.importAt(paths, this.toWorld(cx, cy));
  }

  private async importAt(paths: string[], at: { x: number; y: number }) {
    const created = await importPaths(paths, at, this.scope);
    if (!created.length) return;
    this.rebuild(true);
    this.sel = new Set(created);
    this.refreshSel();
    requestAnimationFrame(() => this.fit(true));
  }

  /** Chain videos with links, by name (clips: by source name, then start time). Existing links are kept. */
  private linkInOrder(nodes: GNode[]) {
    const key = (n: GNode) => store.source(n.sourceId)?.name ?? '';
    const start = (n: GNode) => store.strip(n.stripId)?.start ?? -1;
    const sorted = [...nodes].sort((a, b) => key(a).localeCompare(key(b), undefined, { numeric: true, sensitivity: 'base' }) || start(a) - start(b));
    store.checkpoint();
    let added = 0;
    for (let i = 1; i < sorted.length; i++) {
      const from = sorted[i - 1].id, to = sorted[i].id;
      if (this.p.graph.links.some((l) => l.from === from && l.to === to)) continue;
      this.p.graph.links.push({ id: uid(), from, to });
      added++;
    }
    store.commit('graph');
    this.drawLinks();
    toast(added ? `Linked ${added} step${added > 1 ? 's' : ''} in order` : 'Already linked in order', added ? 'ok' : 'info');
  }

  /** Save what's selected: nodes (and the contents of selected frames), or annotations while annotating. `nodes` = from a node's menu. */
  exportSelection(nodes = false) {
    if (this.anno.active && !nodes) { this.anno.exportPng(); return; }
    const ids = new Set<string>();
    for (const id of this.sel) {
      if (store.node(id)) ids.add(id);
      else if (this.frame(id)) for (const n of this.p.graph.nodes) if (n.frameId === id && n.parent === this.scope) ids.add(n.id);
    }
    const list = this.p.graph.nodes.filter((n) => ids.has(n.id));
    if (!list.length && this.anno.hasStrokes()) { this.anno.exportPng(); return; }
    // images with strokes drawn over them can be saved with the strokes burned in
    const overlays = new Map<string, ImageOverlay>();
    for (const n of list) {
      const img = n.kind === 'image' ? this.nvs.get(n.id)?.el.querySelector<HTMLImageElement>('.media img') : null;
      if (!img?.naturalWidth) continue;
      const r = img.getBoundingClientRect();
      const a = this.toWorld(r.left, r.top), b = this.toWorld(r.right, r.bottom);
      // not laid out (e.g. hidden at far zoom): the media box starts at the node's corner
      const box = r.width >= 1 ? { x: a.x, y: a.y, w: b.x - a.x, h: b.y - a.y } : { x: n.x, y: n.y, w: n.w, h: n.h };
      const o = this.anno.overlay(box);
      if (o) overlays.set(n.id, { ...o, w: img.naturalWidth, h: img.naturalHeight });
    }
    exportNodes(list, overlays);
  }

  // ───────────────────────── arrange ─────────────────────────

  /** Selected nodes on this canvas (frames left out). */
  private selNodes(): NV[] {
    return [...this.sel].map((id) => this.nvs.get(id)).filter(Boolean) as NV[];
  }

  /** Line up / space out / tidy the selected nodes. */
  arrange(op: ArrangeOp) {
    const list = this.selNodes();
    if (list.length < 2) return;
    store.checkpoint();
    const GAP = 40;
    const W = (v: NV) => v.bw, H = (v: NV) => v.bh;
    const minX = Math.min(...list.map((v) => v.n.x)), minY = Math.min(...list.map((v) => v.n.y));
    const maxX = Math.max(...list.map((v) => v.n.x + W(v))), maxY = Math.max(...list.map((v) => v.n.y + H(v)));
    const byX = [...list].sort((a, b) => a.n.x - b.n.x), byY = [...list].sort((a, b) => a.n.y - b.n.y);
    const spread = (sorted: NV[], axis: 'x' | 'y') => {
      const size = axis === 'x' ? W : H;
      const start = axis === 'x' ? minX : minY, end = axis === 'x' ? maxX : maxY;
      const total = sorted.reduce((a, v) => a + size(v), 0);
      const gap = Math.max(GAP / 2, (end - start - total) / (sorted.length - 1));
      let at = start;
      for (const v of sorted) { v.n[axis] = at; at += size(v) + gap; }
    };
    switch (op) {
      case 'left': for (const v of list) v.n.x = minX; break;
      case 'hcenter': for (const v of list) v.n.x = (minX + maxX) / 2 - W(v) / 2; break;
      case 'right': for (const v of list) v.n.x = maxX - W(v); break;
      case 'top': for (const v of list) v.n.y = minY; break;
      case 'vcenter': for (const v of list) v.n.y = (minY + maxY) / 2 - H(v) / 2; break;
      case 'bottom': for (const v of list) v.n.y = maxY - H(v); break;
      case 'hspace': spread(byX, 'x'); break;
      case 'vspace': spread(byY, 'y'); break;
      case 'row': { let x = minX; for (const v of byX) { v.n.x = x; v.n.y = minY; x += W(v) + GAP; } break; }
      case 'column': { let y = minY; for (const v of byY) { v.n.x = minX; v.n.y = y; y += H(v) + GAP; } break; }
      case 'grid': {
        // reading order, as square as possible; each column as wide as its widest node, each row as tall as its tallest
        const order = [...list].sort((a, b) => (Math.abs(a.n.y - b.n.y) > 40 ? a.n.y - b.n.y : a.n.x - b.n.x));
        const cols = Math.ceil(Math.sqrt(order.length));
        const colW: number[] = [], rowH: number[] = [];
        order.forEach((v, i) => { const c = i % cols, r = Math.floor(i / cols); colW[c] = Math.max(colW[c] ?? 0, W(v)); rowH[r] = Math.max(rowH[r] ?? 0, H(v)); });
        order.forEach((v, i) => {
          const c = i % cols, r = Math.floor(i / cols);
          v.n.x = minX + colW.slice(0, c).reduce((a, b) => a + b + GAP, 0);
          v.n.y = minY + rowH.slice(0, r).reduce((a, b) => a + b + GAP, 0);
        });
        break;
      }
    }
    for (const v of list) {
      this.place(v);
      const c = this.nodeCenter(v.n);
      v.n.frameId = this.frameAt(c.x, c.y)?.id ?? null;
    }
    this.drawLinks();
    this.anno.updateAnchors();
    this.drawMini();
    store.commit('graph');
    this.placeArrangeBar();
  }

  /** The floating bar above a multi-selection. */
  private placeArrangeBar = rafThrottle(() => {
    const list = this.selNodes();
    const show = list.length > 1 && !this.anno.active && !this.editing;
    this.arrangeBar.style.display = show ? '' : 'none';
    if (!show) return;
    const minX = Math.min(...list.map((v) => v.n.x)), minY = Math.min(...list.map((v) => v.n.y));
    const maxX = Math.max(...list.map((v) => v.n.x + v.bw));
    const { x, y, z } = this.view;
    const bw = this.arrangeBar.offsetWidth, bh = this.arrangeBar.offsetHeight;
    const left = ((minX + maxX) / 2) * z + x - bw / 2;
    const top = minY * z + y - bh - 16;
    this.arrangeBar.style.left = clamp(left, 8, this.el.clientWidth - bw - 8) + 'px';
    this.arrangeBar.style.top = clamp(top, 56, this.el.clientHeight - bh - 8) + 'px';
    this.arrangeCount.textContent = `${list.length} selected`;
  });

  private buildArrangeBar(): HTMLElement {
    const btn = (op: ArrangeOp, title: string) => {
      const b = h('button', { class: 'ab', title, onclick: () => this.arrange(op) });
      b.innerHTML = `<svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.4">${ARRANGE_ICONS[op]}</svg>`;
      return b;
    };
    this.arrangeCount = h('span', { class: 'chip' });
    const bar = h('div', { class: 'arrange-bar cv-ui', style: { display: 'none' } },
      h('span', { class: 'lbl' }, 'Align'),
      btn('left', 'Align left edges'), btn('hcenter', 'Align centres (vertical line)'), btn('right', 'Align right edges'),
      btn('top', 'Align top edges'), btn('vcenter', 'Align middles (horizontal line)'), btn('bottom', 'Align bottom edges'),
      h('span', { class: 'ab-sep' }),
      h('span', { class: 'lbl' }, 'Space'),
      btn('hspace', 'Even spacing across'), btn('vspace', 'Even spacing down'),
      h('span', { class: 'ab-sep' }),
      h('span', { class: 'lbl' }, 'Tidy'),
      btn('row', 'Tidy into a row'), btn('column', 'Tidy into a column'), btn('grid', 'Tidy into a grid'),
      h('span', { class: 'ab-sep' }),
      this.arrangeCount,
    );
    return bar;
  }

  /** Frame title dot: preset colours plus a custom one. */
  private frameColor(f: GFrame, anchor: HTMLElement) {
    closeMenu();
    document.querySelector('.frame-colors')?.remove();
    const set = (c: string, cp: boolean) => {
      if (cp) store.checkpoint();
      f.color = c;
      const el = this.fvs.get(f.id);
      if (el) this.styleFrame(el, f);
      store.commit('graph');
    };
    const pop = h('div', { class: 'menu frame-colors' });
    const row = h('div', { class: 'menu-swatches' },
      ...PALETTE.map((c) => h('button', { class: 'sw' + (c === f.color ? ' on' : ''), style: { background: c }, onclick: () => { set(c, true); close(); } })));
    let first = true;
    const custom: HTMLElement = h('button', {
      class: 'sw rainbow', title: 'Custom colour',
      onclick: () => colorPopover(custom, /^#[0-9a-f]{6}$/i.test(f.color) ? f.color : '#ffffff', (c) => { set(c, first); first = false; }),
    }, '+');
    row.append(custom);
    pop.append(row);
    document.body.append(pop);
    const a = anchor.getBoundingClientRect(), r = pop.getBoundingClientRect();
    pop.style.left = clamp(a.left - 8, 8, innerWidth - r.width - 8) + 'px';
    pop.style.top = (a.top - r.height - 8 > 8 ? a.top - r.height - 8 : a.bottom + 8) + 'px';
    const off = (e: Event) => { const t = e.target as HTMLElement; if (!pop.contains(t) && !t.closest('.cp-pop')) close(); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape' && !document.querySelector('.cp-pop')) { e.stopPropagation(); close(); } };
    function close() {
      pop.remove();
      window.removeEventListener('pointerdown', off, true);
      window.removeEventListener('keydown', esc, true);
    }
    setTimeout(() => { window.addEventListener('pointerdown', off, true); window.addEventListener('keydown', esc, true); });
  }

  /** Keyboard shortcuts. Returns true when handled. */
  onKey(e: KeyboardEvent): boolean {
    if (this.editing) {
      if (e.key === 'Escape') { this.stopEditing(); return true; }
      return false;
    }
    const k = e.key;
    if (k === ' ' && !e.repeat) { this.spaceDown = true; this.el.classList.add('space'); return true; }
    if (this.anno.active && this.anno.onKey(e)) return true;
    if (!e.ctrlKey && !e.altKey && !e.metaKey && k.toLowerCase() === 'a') { this.toggleAnnotate(); return true; }
    if (k === 'Delete' || k === 'Backspace') { this.deleteSelection(); return true; }
    if (k === 'Escape') {
      if (this.sel.size || this.selLink) { this.sel.clear(); this.selLink = null; this.refreshSel(); this.drawLinks(); }
      else if (this.scope) this.enter(store.node(this.scope)?.parent ?? null);
      return true;
    }
    if (k === 'Home' || (k === '!' && e.shiftKey) || k === '.') { this.fit(true); return true; }
    if (e.ctrlKey && (k === 'a' || k === 'A')) {
      this.sel = new Set([...this.nvs.keys()]);
      this.refreshSel();
      return true;
    }
    if (e.ctrlKey || e.altKey || e.metaKey) return false;
    const one = this.sel.size === 1 ? store.node([...this.sel][0]) : undefined;
    switch (k.toLowerCase()) {
      case 'f': this.frameSelection(); return true;
      case 't': this.addText(); return true;
      case 'r': this.onToggleReader(); return true;
      case 'p': this.toggleLoop([...this.sel]); return true;
      case 'e':
        if (one?.sourceId) this.onEditMarkers(one.sourceId, one.stripId);
        return true;
      case 'enter':
        if (one?.kind === 'source' && !one.ref && !one.exploded && this.hasGroup(one.sourceId!)) this.enter(one.id);
        else if (one?.kind === 'text') this.startEditing(one.id);
        return true;
      case '=': case '+': this.zoomKey(1.25); return true;
      case '-': this.zoomKey(0.8); return true;
    }
    return false;
  }

  onKeyUp(e: KeyboardEvent) {
    if (e.key === ' ') { this.spaceDown = false; this.el.classList.remove('space'); }
  }

  /**
   * Previous / Next: pan (never zoom) so the node playing sits in the middle of the canvas left visible
   * above the editor. A node inside a group we're not in: its group (or whatever holds it here) instead.
   */
  centerOn(sourceId: string, stripId: string | undefined, coveredPx: number) {
    let n = videoNodeFor(sourceId, stripId);
    while (n && !this.nvs.has(n.id) && n.parent) n = store.node(n.parent);
    const nv = n && this.nvs.get(n.id);
    if (!nv) return;
    this.sel = new Set([nv.n.id]);
    this.refreshSel();
    const W = this.el.clientWidth;
    const H = Math.max(120, this.el.clientHeight - coveredPx);
    const z = this.view.z;
    const tx = W / 2 - (nv.n.x + nv.bw / 2) * z, ty = H / 2 - (nv.n.y + nv.bh / 2) * z;
    const from = { x: this.view.x, y: this.view.y };
    const t0 = performance.now();
    const step = (t: number) => {
      const k = Math.min(1, (t - t0) / 320);
      const ease = 1 - Math.pow(1 - k, 3);
      this.view = { x: from.x + (tx - from.x) * ease, y: from.y + (ty - from.y) * ease, z };
      this.applyView();
      if (k < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }

  private zoomKey(k: number) {
    const r = this.el.getBoundingClientRect();
    this.zoomAt(r.left + r.width / 2, r.top + r.height / 2, this.view.z * k);
  }
}
