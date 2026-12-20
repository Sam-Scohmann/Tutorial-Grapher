import { api, fileUrl } from './api';
import { queueRenders } from './render';
import { makeEditable, richToolbar } from './richtext';
import { clipKey, store } from './store';
import type { Crop, InfoStrip, Source, Strip } from './types';
import { PALETTE, clamp, fmt, h, icon, textOf, uid } from './util';
import { toast } from './ui';
import { cueAt, cuesNow, subtitles } from './subs';
import { canEscalate, ensureProxy, eta, onProxyProgress, playPath } from './playback';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { nextOf, nodeLabel, nodeLength, prevOf, videoNodeFor } from './sequence';
import type { GNode } from './types';

const LABEL_W = 70;
const SNAP_PX = 8;
const STEPS = [0.1, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];

type Mode = 'l' | 'r' | 'm';

/** The marker editor: a drawer that slides up over the canvas. */
export class MarkerEditor {
  el: HTMLElement;
  isOpen = false;
  onClose: () => void = () => {};
  /** Called with a captured still so the canvas can add it as an image node. */
  onStill: (sourceId: string, path: string, time: number, w: number, h: number) => void = () => {};
  /** Previous / Next moved to another video: the canvas brings it into view. */
  onNavigate: (sourceId: string, stripId?: string) => void = () => {};

  // linked playback
  /** Canvas node being watched (its links drive Previous / Next). */
  private navNode: string | null = null;
  private history: string[] = [];
  private watched = new Set<string>();
  private autoNext = false;
  private prevBtn!: HTMLButtonElement;
  private nextBtn!: HTMLButtonElement;
  private autoBtn!: HTMLButtonElement;
  private chooser: HTMLElement | null = null;
  private chooserPick: ((i: number) => void) | null = null;
  private lastT = 0;
  private endedFired = false;
  // fullscreen viewing
  private fs = false;
  /** Fullscreen with the floating tools hidden (` toggles). */
  private bare = false;
  private idleTimer = 0;

  private stillEl: HTMLElement;
  private stillLabel: HTMLElement;
  private stillBar: HTMLElement;
  private stillMode = false;
  private stillCrop: Crop = { x: 0, y: 0, w: 1, h: 1 };
  private capturing = false;

  // video zoom (Ctrl+wheel over the video while zoom mode is on)
  private zoomMode = false;
  private ccBtn!: HTMLButtonElement;
  private subLine!: HTMLElement;
  private vz = 1;
  private vx = 0;
  private vy = 0;
  private zoomBtn!: HTMLButtonElement;
  private zoomHint!: HTMLElement;
  private panned = false;
  /** Whether the playhead is inside the selected strip (its crop box is live only then). */
  private cropInside = true;

  private src: Source | null = null;
  private video: HTMLVideoElement;
  private stage: HTMLElement;
  private vbox: HTMLElement;
  private cropEl: HTMLElement;
  private cropLabel: HTMLElement;
  private head: HTMLElement;
  private renderBtn: HTMLButtonElement;
  private loopBtn: HTMLButtonElement;
  private playBtn: HTMLButtonElement;
  private muteBtn: HTMLButtonElement;
  private timeLabel: HTMLElement;
  private speedSel: HTMLSelectElement;
  private area: HTMLElement;
  private ruler: HTMLCanvasElement;
  private stripsRow: HTMLElement;
  private infosRow: HTMLElement;
  private overview: HTMLElement;
  private playhead: HTMLElement;
  private pendingEl: HTMLElement;
  private insp: HTMLElement;

  private selStrip: string | null = null;
  private selInfo: string | null = null;
  private t0 = 0;
  private pps = 10;
  /** What's looping: a strip or one note (resolved each frame, so edits move the loop with them). */
  private loop: { kind: 'strip' | 'info'; id: string } | null = null;
  // marker sidebar (no strip selected): cards by id, for live highlighting
  private mkEls = new Map<string, HTMLElement>();
  private ntEls = new Map<string, HTMLElement>();
  private liveKey = '';
  private showKeys = false;
  private pendingIn: number | null = null;
  private raf = 0;
  private fitted = false;
  private emitTimer = 0;
  private editorCleanup: (() => void) | null = null;

  constructor() {
    this.video = h('video', { playsInline: true, preload: 'auto', disablePictureInPicture: true });
    this.cropLabel = h('div', { class: 'crop-label' });
    this.cropEl = h('div', { class: 'crop' }, this.cropLabel,
      ...['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'].map((d) => h('div', { class: `ch ${d}`, dataset: { h: d } })),
      h('div', { class: 'thirds' }));
    this.stillLabel = h('div', { class: 'crop-label' });
    this.stillEl = h('div', { class: 'crop still' }, this.stillLabel,
      ...['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'].map((d) => h('div', { class: `ch ${d}`, dataset: { h: d } })),
      h('div', { class: 'thirds' }));
    this.stillBar = h('div', { class: 'still-bar' },
      h('span', { class: 'still-time mono' }),
      h('button', { class: 'btn sm ghost', title: 'Whole frame (F)', onclick: () => { this.stillCrop = { x: 0, y: 0, w: 1, h: 1 }; this.renderStill(); } }, 'Full frame'),
      h('button', { class: 'btn sm ghost', onclick: () => this.toggleStill(false) }, 'Cancel'),
      h('button', { class: 'btn sm pri', onclick: () => this.captureStill() }, icon('crop', 13, 1.7), 'Capture', h('span', { class: 'kbd' }, 'Enter')),
    );
    this.vbox = h('div', { class: 'vbox' }, this.video, this.cropEl, this.stillEl);
    this.zoomHint = h('div', { class: 'zoom-hint' });
    this.subLine = h('div', { class: 'subline' });
    this.stage = h('div', { class: 'stage' }, this.vbox, this.subLine, this.stillBar, this.zoomHint);

    this.playBtn = h('button', { class: 'ib on', title: 'Play / pause (Space)', onclick: () => this.togglePlay() }, icon('play', 14));
    this.muteBtn = h('button', { class: 'ib', title: 'Mute', onclick: () => { this.video.muted = !this.video.muted; this.syncMute(); } }, icon('speaker', 15));
    this.timeLabel = h('span', { class: 'mono tl-time' });
    // the chosen speed sticks across videos (a new src resets playbackRate, defaultPlaybackRate survives),
    // and the list gives focus back so [ ] Space keep working
    this.speedSel = h('select', { class: 'speed', onchange: () => { this.applySpeed(); this.speedSel.blur(); } },
      ...['0.5', '0.75', '1', '1.5', '2'].map((v) => h('option', { value: v, selected: v === '1' }, v + '×')));
    const kb = (k: string, label: string, fn: () => void, cls = '') =>
      h('button', { class: `btn sm ${cls}`, onclick: fn }, h('span', { class: 'kbd' }, k), label);
    const transport = h('div', { class: 'transport' },
      this.playBtn, this.timeLabel, this.muteBtn, h('div', { class: 'grow' }),
      kb('I', 'In', () => this.markIn()),
      kb('O', 'Out', () => this.markOut()),
      kb('M', 'Add strip', () => this.addStripAtPlayhead()),
      kb('C', 'Crop', () => this.toggleCrop(), 'crop-btn'),
      kb('N', 'Add note', () => this.addInfo()),
      kb('S', 'Still', () => this.toggleStill(), 'still-btn'),
      (this.ccBtn = h('button', { class: 'btn sm cc-btn', title: 'Subtitles on / off', onclick: () => subtitles.set(!subtitles.on) }, 'CC')),
      (this.zoomBtn = h('button', { class: 'btn sm zoom-btn', title: 'Zoom the video: Ctrl+wheel over it, drag to pan (Z)', onclick: () => this.setZoomMode(!this.zoomMode) }, icon('search', 13, 1.7), 'Zoom')),
      this.speedSel,
    );

    this.ruler = h('canvas', { class: 'ruler' });
    this.stripsRow = h('div', { class: 'trk strips' });
    this.infosRow = h('div', { class: 'trk infos' });
    this.overview = h('div', { class: 'overview' });
    this.playhead = h('div', { class: 'playhead' });
    this.pendingEl = h('div', { class: 'pending-in' });
    this.area = h('div', { class: 'tl-area' }, this.ruler, this.stripsRow, this.infosRow, this.overview, this.pendingEl, this.playhead);
    const timeline = h('div', { class: 'timeline' },
      h('div', { class: 'tl-labels' }, h('span', { class: 'lbl' }, 'time'), h('span', { class: 'lbl' }, 'strips'), h('span', { class: 'lbl' }, 'notes'), h('span', null)),
      this.area,
    );
    const tlHint = h('div', { class: 'tl-hint' }, 'Drag on a track to draw a strip · Ctrl+wheel zoom · wheel scroll · edges snap to the playhead');

    this.insp = h('div', { class: 'insp' });

    this.renderBtn = h('button', { class: 'btn pri sm', onclick: () => this.render() }, icon('render', 13, 1.7), 'Render');
    this.loopBtn = h('button', { class: 'btn sm', title: 'Loop the selected strip (L)', onclick: () => this.setLoop(!this.loopingStrip()) }, icon('loop', 14), 'Loop strip');
    this.head = h('div', { class: 'dr-title' });
    const grip = h('div', { class: 'dr-grip' });
    try { this.autoNext = localStorage.getItem('tg.autoNext') === 'on'; } catch { /* storage unavailable */ }
    this.prevBtn = h('button', { class: 'btn sm nav-btn', onclick: () => this.prev() });
    this.nextBtn = h('button', { class: 'btn sm nav-btn', onclick: () => this.next() });
    this.autoBtn = h('button', { class: 'btn sm auto-btn', title: 'When a clip or video ends, carry on along its link (or offer the choices)', onclick: () => this.setAutoNext(!this.autoNext) },
      h('span', { class: 'tgl' }), 'Auto-next');
    const fsBtn = h('button', { class: 'btn sm fs-btn', title: 'Fullscreen (F) · ` hides / shows the tools over the video', onclick: () => this.setFullscreen(!this.fs) }, h('span', { class: 'kbd' }, 'F'), 'Fullscreen');

    this.el = h('div', { class: 'drawer' },
      grip,
      h('div', { class: 'dr-head' }, this.head, h('div', { class: 'grow' }),
        this.prevBtn, this.nextBtn, this.autoBtn, h('span', { class: 'dr-sep' }), fsBtn, this.loopBtn, this.renderBtn,
        h('button', { class: 'ib', title: 'Close (Esc)', onclick: () => this.close() }, icon('close', 15))),
      h('div', { class: 'dr-body' },
        h('div', { class: 'dr-left' }, this.stage, transport, timeline, tlHint),
        this.insp,
      ),
    );

    try { const hgt = localStorage.getItem('tg.drawerH'); if (hgt) this.el.style.height = hgt; } catch { /* ignore */ }
    grip.addEventListener('pointerdown', (e) => this.resizeDrawer(e));

    this.video.addEventListener('loadedmetadata', () => { this.applySpeed(); this.onMeta(); });
    // a clicked button mustn't keep focus: Space / [ ] are the editor's, not the last button's
    this.el.addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest('button');
      if (b && !b.closest('.rt, .nt-body')) b.blur();
    });
    this.video.addEventListener('error', () => this.onVideoError());
    this.video.addEventListener('play', () => this.syncPlay());
    this.video.addEventListener('pause', () => { this.syncPlay(); this.wake(); });
    this.video.addEventListener('ended', () => this.reachedEnd());
    this.video.addEventListener('play', () => { this.el.querySelector('.chapter-done')?.remove(); this.endedFired = false; this.wake(); });
    this.el.addEventListener('pointermove', () => this.wake());
    this.el.addEventListener('pointerdown', (e) => {
      if (this.chooser && !(e.target as HTMLElement).closest('.next-chooser, .nav-btn')) this.closeChooser();
    });
    this.video.addEventListener('click', () => { if (!this.panned) this.togglePlay(); this.panned = false; });
    this.stage.addEventListener('wheel', (e) => this.onVideoWheel(e), { passive: false });
    this.video.addEventListener('pointerdown', (e) => this.onVideoPan(e));
    this.video.addEventListener('dblclick', () => { if (this.zoomMode) this.setVideoZoom(1); });

    new ResizeObserver(() => { if (this.isOpen) { this.layoutStage(); this.renderTimeline(); } }).observe(this.el);
    this.area.addEventListener('wheel', this.onWheel, { passive: false });
    this.ruler.addEventListener('pointerdown', (e) => this.scrub(e));
    this.stripsRow.addEventListener('pointerdown', (e) => this.onTrackDown(e, false));
    this.infosRow.addEventListener('pointerdown', (e) => this.onTrackDown(e, true));
    this.overview.addEventListener('pointerdown', (e) => this.onOverview(e));
    this.cropEl.addEventListener('pointerdown', (e) => this.onCropDown(e));
    this.stillEl.addEventListener('pointerdown', (e) => this.onCropDown(e, true));

    subtitles.onChange(() => { if (this.isOpen) this.syncCC(); });
    onProxyProgress((path, audio, pct) => {
      if (audio && this.isOpen && this.src?.path === path) {
        const left = eta(path, true, pct);
        this.setConv(`Preparing this video for playback… ${Math.round(pct)}%${left ? ' · ' + left : ''}`);
      }
    });

    store.on((r) => {
      if (!this.isOpen) return;
      if (r === 'reset') {
        if (!this.src || !store.source(this.src.id)) { this.close(); return; }
        this.src = store.source(this.src.id)!;
        if (!this.strip()) this.selStrip = null;
        this.refreshAll();
      } else if (r === 'clip') this.updateRenderBtn();
    });
  }

  // ───────────────────────── open / close ─────────────────────────

  open(sourceId: string, stripId?: string, fromNav = false) {
    const src = store.source(sourceId);
    if (!src) return;
    this.closeChooser();
    this.el.querySelector('.chapter-done')?.remove();
    const node = videoNodeFor(sourceId, stripId);
    if (!fromNav) this.history = [];
    this.navNode = node?.id ?? null;
    if (node) this.watched.add(node.id);
    this.endedFired = false;
    const same = this.src?.id === sourceId;
    this.src = src;
    this.isOpen = true;
    this.el.classList.add('open');
    this.selStrip = stripId ?? (same ? this.selStrip : null);
    this.selInfo = null;
    this.pendingIn = null;
    if (!same) {
      this.setVideoZoom(1);
      this.fitted = false;
      this.video.src = fileUrl(playPath(src, true));
      this.setConv(null);
      cuesNow(src);
    }
    this.head.replaceChildren(
      h('span', { class: 'dot', style: { background: '#4d9fff' } }),
      h('span', { class: 'dr-name' }, src.name),
      ...(src.chapter ? [h('span', { class: 'chip' }, src.chapter)] : []),
      h('span', { class: 'chip' }, `${src.width || '?'}×${src.height || '?'} · ${fmt(src.duration)}`),
    );
    const s = this.strip();
    if (s) this.seek(s.start);
    else if (fromNav) this.seek(0);
    this.lastT = this.video.currentTime;
    this.refreshAll();
    this.updateNav();
    cancelAnimationFrame(this.raf);
    const tick = () => { this.frame(); this.raf = requestAnimationFrame(tick); };
    this.raf = requestAnimationFrame(tick);
  }

  close() {
    if (!this.isOpen) return;
    this.setFullscreen(false);
    this.closeChooser();
    this.flushEmit();
    this.isOpen = false;
    this.toggleStill(false);
    this.video.pause();
    this.el.classList.remove('open');
    cancelAnimationFrame(this.raf);
    this.editorCleanup?.();
    this.editorCleanup = null;
    if (this.src) queueRenders(store.stripsOf(this.src.id).map((s) => s.id));
    this.onClose();
  }

  private syncCC() {
    const has = !!this.src?.subs?.length;
    this.ccBtn.disabled = !has;
    this.ccBtn.classList.toggle('active', has && subtitles.on);
    this.ccBtn.title = has ? (subtitles.on ? 'Subtitles on — click to hide' : 'Subtitles off — click to show') : 'No subtitle file found next to this video';
    if (!subtitles.on || !has) { this.subLine.textContent = ''; this.subLine.style.display = 'none'; }
  }

  private refreshAll() {
    this.syncCC();
    this.layoutStage();
    this.renderTimeline();
    this.renderInspector();
    this.renderCrop();
    this.renderStill();
    this.updateRenderBtn();
  }

  private get D(): number {
    return this.src?.duration || this.video.duration || 60;
  }

  private strip(): Strip | undefined { return store.strip(this.selStrip ?? undefined); }
  private info(): InfoStrip | undefined { return this.strip()?.infos.find((i) => i.id === this.selInfo); }
  private strips(): Strip[] { return this.src ? store.stripsOf(this.src.id) : []; }

  /** Throttled notify so the canvas above reflects edits live. */
  private emitSoon() {
    clearTimeout(this.emitTimer);
    this.emitTimer = window.setTimeout(() => this.flushEmit(), 250);
  }
  private flushEmit() {
    if (!this.emitTimer) return;
    clearTimeout(this.emitTimer);
    this.emitTimer = 0;
    store.commit('strips');
  }
  private commit() {
    clearTimeout(this.emitTimer);
    this.emitTimer = 0;
    store.commit('strips');
    this.updateRenderBtn();
  }

  /** Unplayable file: convert it (with audio) and resume where we were. */
  private onVideoError() {
    const src = this.src;
    if (!src || !this.video.getAttribute('src')) return;
    if (src.proxyAv && !canEscalate(src, true)) { this.setConv("This file can't be played, even after conversion"); return; }
    const again = !!src.proxyAv;
    const t = this.video.currentTime;
    this.setConv(again ? 'Re-encoding for playback…' : 'Preparing this video for playback…');
    ensureProxy(src, true, again).then((p) => {
      if (this.src?.id !== src.id || !this.isOpen) return; // moved on to another video
      if (!p) { this.setConv("This file can't be played"); return; }
      this.setConv(null);
      this.video.src = fileUrl(p);
      this.video.addEventListener('loadedmetadata', () => { this.video.currentTime = t; }, { once: true });
    });
  }

  private setConv(text: string | null) {
    let el = this.stage.querySelector<HTMLElement>('.conv');
    if (!text) { el?.remove(); return; }
    if (!el) { el = h('div', { class: 'conv big' }); this.stage.append(el); }
    el.textContent = text;
  }

  private onMeta() {
    const v = this.video;
    const src = this.src;
    if (src && v.videoWidth && (!src.width || !src.duration || Math.abs(src.duration - v.duration) > 1)) {
      src.width = v.videoWidth;
      src.height = v.videoHeight;
      src.duration = v.duration;
      store.touch();
    }
    if (!this.fitted) { this.fitTimeline(); this.fitted = true; }
    this.refreshAll();
  }

  private resizeDrawer(e: PointerEvent) {
    const startY = e.clientY;
    const h0 = this.el.offsetHeight;
    const g = e.target as HTMLElement;
    g.setPointerCapture(e.pointerId);
    const mv = (ev: PointerEvent) => {
      const hgt = clamp(h0 + startY - ev.clientY, 380, innerHeight - 120);
      this.el.style.height = hgt + 'px';
    };
    const up = () => {
      g.removeEventListener('pointermove', mv);
      g.removeEventListener('pointerup', up);
      try { localStorage.setItem('tg.drawerH', this.el.style.height); } catch { /* ignore */ }
    };
    g.addEventListener('pointermove', mv);
    g.addEventListener('pointerup', up);
  }

  // ───────────────────────── playback ─────────────────────────

  private togglePlay() {
    if (this.video.paused) this.video.play().catch(() => {}); else this.video.pause();
  }
  private syncPlay() {
    this.playBtn.replaceChildren(icon(this.video.paused ? 'play' : 'pause', 14));
  }
  private syncMute() {
    this.muteBtn.replaceChildren(icon(this.video.muted ? 'mute' : 'speaker', 15));
  }
  private applySpeed() {
    const r = +this.speedSel.value || 1;
    this.video.defaultPlaybackRate = r;
    this.video.playbackRate = r;
  }
  private seek(t: number) {
    this.video.currentTime = clamp(t, 0, this.D);
    this.frame();
  }
  private setLoop(on: boolean) {
    const s = this.strip();
    this.setLoopTarget(on && s ? { kind: 'strip', id: s.id } : null);
  }
  private loopingStrip(): boolean { return this.loop?.kind === 'strip' && this.loop.id === this.selStrip; }
  /** Loop a strip or a note (null = stop looping); seeks into it if the playhead is outside. */
  private setLoopTarget(t: { kind: 'strip' | 'info'; id: string } | null) {
    this.loop = t;
    const r = this.loopRange();
    if (r) { const now = this.video.currentTime; if (now < r.start || now >= r.end) this.seek(r.start); }
    this.loopBtn.classList.toggle('on', this.loopingStrip());
    for (const [id, el] of this.mkEls) el.querySelector('.mk-loop')?.classList.toggle('on', t?.kind === 'strip' && t.id === id);
    for (const [id, el] of this.ntEls) el.querySelector('.mk-loop')?.classList.toggle('on', t?.kind === 'info' && t.id === id);
  }
  private loopRange(): { start: number; end: number } | null {
    const l = this.loop;
    if (!l) return null;
    if (l.kind === 'strip') { const s = store.strip(l.id); return s ? { start: s.start, end: s.end } : null; }
    for (const s of this.strips()) { const i = s.infos.find((x) => x.id === l.id); if (i) return { start: i.start, end: i.end }; }
    return null;
  }
  /** Double-click a marker or note: play from there. */
  private playFrom(t: number) {
    // playing somewhere else ends a loop it isn't part of
    const r = this.loopRange();
    if (r && (t < r.start || t >= r.end)) this.setLoopTarget(null);
    this.seek(t);
    this.video.play().catch(() => {});
  }

  /** Per-frame: playhead, time label, strip looping, auto-scroll. */
  private frame() {
    const t = this.video.currentTime;
    const s = this.strip();
    // watching a clip: it ends at its strip's end
    const nav = this.navNode ? store.node(this.navNode) : undefined;
    const clip = nav?.kind === 'clip' ? store.strip(nav.stripId) : undefined;
    if (clip && !this.loop && !this.video.paused && this.lastT < clip.end && t >= clip.end) {
      this.video.pause();
      this.reachedEnd();
    }
    this.lastT = t;
    const lr = this.loopRange();
    if (lr && !this.video.paused && (t >= lr.end || t < lr.start - 0.25)) this.video.currentTime = lr.start;
    this.updateLive(t);
    const W = this.area.clientWidth;
    const x = (t - this.t0) * this.pps;
    if (!this.video.paused && (x > W - 20 || x < 0)) {
      this.t0 = clamp(t - (W * 0.1) / this.pps, 0, Math.max(0, this.D - W / this.pps));
      this.renderTimeline();
    }
    if (s?.crop && !this.stillMode) {
      const inside = t >= s.start - 0.05 && t <= s.end + 0.05;
      if (inside !== this.cropInside) this.renderCrop();
    }
    this.playhead.style.transform = `translateX(${(t - this.t0) * this.pps}px)`;
    this.playhead.style.display = x < -2 || x > W + 2 ? 'none' : '';
    let line = '';
    if (subtitles.on && this.src?.subs?.length) line = cueAt(cuesNow(this.src), t);
    if (this.subLine.textContent !== line) { this.subLine.textContent = line; this.subLine.style.display = line ? 'block' : 'none'; }
    this.timeLabel.replaceChildren(fmt(t, true), h('span', { class: 'dim' }, ' / ' + fmt(this.D, true)));
  }

  // ───────────────────────── stage + crop ─────────────────────────

  // ───────────────────────── video zoom ─────────────────────────

  private setZoomMode(on: boolean) {
    this.zoomMode = on;
    if (!on) this.setVideoZoom(1);
    this.zoomBtn.classList.toggle('active', on);
    this.el.classList.toggle('zoom-mode', on);
    this.renderZoom();
  }

  private setVideoZoom(z: number, cx?: number, cy?: number) {
    const L = this.vbox.offsetLeft;
    const T = this.vbox.offsetTop;
    const nz = clamp(z, 1, 10);
    if (cx === undefined || cy === undefined) { cx = L + this.vbox.offsetWidth / 2; cy = T + this.vbox.offsetHeight / 2; }
    // keep the video point under the cursor fixed
    const u = (cx - L - this.vx) / this.vz;
    const v = (cy - T - this.vy) / this.vz;
    this.vz = nz;
    this.vx = cx - L - u * nz;
    this.vy = cy - T - v * nz;
    this.clampPan();
    this.renderZoom();
  }

  private clampPan() {
    const W = this.vbox.offsetWidth;
    const H = this.vbox.offsetHeight;
    if (this.vz <= 1) { this.vx = 0; this.vy = 0; return; }
    this.vx = clamp(this.vx, W * (1 - this.vz), 0);
    this.vy = clamp(this.vy, H * (1 - this.vz), 0);
  }

  private renderZoom() {
    this.vbox.style.transform = this.vz === 1 ? '' : `translate(${this.vx}px, ${this.vy}px) scale(${this.vz})`;
    this.zoomBtn.replaceChildren(icon('search', 13, 1.7), this.zoomMode && this.vz > 1 ? `Zoom ${this.vz.toFixed(1)}×` : 'Zoom');
    this.zoomHint.style.display = this.zoomMode ? '' : 'none';
    this.zoomHint.textContent = this.vz > 1
      ? `${this.vz.toFixed(1)}× · Ctrl+wheel zoom · drag to pan · double-click to reset`
      : 'Ctrl+wheel over the video to zoom';
  }

  private onVideoWheel(e: WheelEvent) {
    if (!this.zoomMode || !e.ctrlKey) return;
    const r = this.vbox.getBoundingClientRect();
    const over = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
    if (!over) return;
    e.preventDefault();
    const sr = this.stage.getBoundingClientRect();
    this.setVideoZoom(this.vz * Math.exp(-e.deltaY * 0.0025), e.clientX - sr.left, e.clientY - sr.top);
  }

  private onVideoPan(e: PointerEvent) {
    this.panned = false;
    if (!this.zoomMode || this.vz <= 1 || e.button !== 0) return;
    const sx = e.clientX, sy = e.clientY;
    const x0 = this.vx, y0 = this.vy;
    this.video.setPointerCapture(e.pointerId);
    this.stage.classList.add('panning');
    const mv = (ev: PointerEvent) => {
      const dx = ev.clientX - sx, dy = ev.clientY - sy;
      if (!this.panned && Math.hypot(dx, dy) < 3) return;
      this.panned = true;
      this.vx = x0 + dx;
      this.vy = y0 + dy;
      this.clampPan();
      this.renderZoom();
    };
    const up = () => {
      this.video.removeEventListener('pointermove', mv);
      this.video.removeEventListener('pointerup', up);
      this.stage.classList.remove('panning');
    };
    this.video.addEventListener('pointermove', mv);
    this.video.addEventListener('pointerup', up);
  }

  private layoutStage() {
    const cw = this.stage.clientWidth;
    const ch = this.stage.clientHeight;
    if (!cw || !ch) return;
    const W = this.video.videoWidth || this.src?.width || 16;
    const H = this.video.videoHeight || this.src?.height || 9;
    const a = W / H;
    let w = cw, hh = cw / a;
    if (hh > ch) { hh = ch; w = ch * a; }
    Object.assign(this.vbox.style, { width: w + 'px', height: hh + 'px', left: (cw - w) / 2 + 'px', top: (ch - hh) / 2 + 'px' });
    this.clampPan();
    this.renderZoom();
  }

  private renderCrop() {
    const s = this.strip();
    const c = s?.crop;
    this.cropEl.style.display = c && !this.stillMode ? '' : 'none';
    this.el.querySelector('.crop-btn')?.classList.toggle('active', !!c);
    if (!c || !this.src) return;
    Object.assign(this.cropEl.style, { left: c.x * 100 + '%', top: c.y * 100 + '%', width: c.w * 100 + '%', height: c.h * 100 + '%' });
    this.cropEl.style.setProperty('--c', s!.color);
    const W = this.src.width || this.video.videoWidth;
    const H = this.src.height || this.video.videoHeight;
    const t = this.video.currentTime;
    this.cropInside = t >= s!.start - 0.05 && t <= s!.end + 0.05;
    this.cropEl.classList.toggle('outside', !this.cropInside);
    const name = s!.label || 'strip';
    const size = W ? ` ${Math.round(c.w * W)}×${Math.round(c.h * H)}` : '';
    this.cropLabel.textContent = this.cropInside ? `CROP · ${name}${size}` : `CROP · ${name} — outside strip`;
  }

  private toggleCrop() {
    let s = this.strip();
    const t = this.video.currentTime;
    const inside = (x: Strip) => t >= x.start - 0.05 && t <= x.end + 0.05;
    if (!s || !inside(s)) {
      const under = this.strips().filter(inside).sort((a, b) => (a.end - a.start) - (b.end - b.start))[0];
      if (under) { this.selectStrip(under.id, false); s = under; }
      else if (!s) { toast('Select a strip, or move the playhead into one, to crop it'); return; }
    }
    store.checkpoint();
    s.crop = s.crop ? null : { x: 0.2, y: 0.2, w: 0.6, h: 0.6 };
    this.renderCrop();
    this.renderInspector();
    this.commit();
  }

  private onCropDown(e: PointerEvent, still = false) {
    const s = this.strip();
    const cur = still ? this.stillCrop : s?.crop;
    if (!cur) return;
    e.stopPropagation();
    e.preventDefault();
    const handle = (e.target as HTMLElement).dataset.h ?? 'move';
    const r = this.vbox.getBoundingClientRect();
    const c0: Crop = { ...cur };
    const sx = e.clientX, sy = e.clientY;
    let cp = false;
    const target = e.target as HTMLElement;
    target.setPointerCapture(e.pointerId);
    const MIN = 0.04;
    const mv = (ev: PointerEvent) => {
      if (!cp) { if (!still) store.checkpoint(); cp = true; }
      const dx = (ev.clientX - sx) / r.width;
      const dy = (ev.clientY - sy) / r.height;
      let { x, y, w, h: hh } = c0;
      if (handle === 'move') {
        x = clamp(c0.x + dx, 0, 1 - c0.w);
        y = clamp(c0.y + dy, 0, 1 - c0.h);
      } else {
        if (handle.includes('w')) { const nx = clamp(c0.x + dx, 0, c0.x + c0.w - MIN); w = c0.w + c0.x - nx; x = nx; }
        if (handle.includes('e')) w = clamp(c0.w + dx, MIN, 1 - c0.x);
        if (handle.includes('n')) { const ny = clamp(c0.y + dy, 0, c0.y + c0.h - MIN); hh = c0.h + c0.y - ny; y = ny; }
        if (handle.includes('s')) hh = clamp(c0.h + dy, MIN, 1 - c0.y);
      }
      if (still) { this.stillCrop = { x, y, w, h: hh }; this.renderStill(); return; }
      s!.crop = { x, y, w, h: hh };
      this.renderCrop();
    };
    const up = () => {
      target.removeEventListener('pointermove', mv);
      target.removeEventListener('pointerup', up);
      if (cp && !still) { this.renderInspector(); this.commit(); }
    };
    target.addEventListener('pointermove', mv);
    target.addEventListener('pointerup', up);
  }

  // ───────────────────────── stills ─────────────────────────

  private toggleStill(on = !this.stillMode) {
    this.stillMode = on;
    if (on) {
      this.video.pause();
      // start from the strip's crop if we're inside one, else the last still's box
      const s = this.strip();
      const t = this.video.currentTime;
      if (s?.crop && t >= s.start && t <= s.end) this.stillCrop = { ...s.crop };
    }
    this.el.classList.toggle('still-mode', on);
    this.renderStill();
    this.renderCrop();
  }

  private renderStill() {
    this.stillEl.style.display = this.stillMode ? '' : 'none';
    this.stillBar.style.display = this.stillMode ? 'flex' : 'none';
    this.el.querySelector('.still-btn')?.classList.toggle('active', this.stillMode);
    if (!this.stillMode || !this.src) return;
    const c = this.stillCrop;
    Object.assign(this.stillEl.style, { left: c.x * 100 + '%', top: c.y * 100 + '%', width: c.w * 100 + '%', height: c.h * 100 + '%' });
    const W = this.src.width || this.video.videoWidth;
    const H = this.src.height || this.video.videoHeight;
    this.stillLabel.textContent = W ? `STILL ${Math.round(c.w * W)}×${Math.round(c.h * H)}` : 'STILL';
    this.stillBar.querySelector('.still-time')!.textContent = fmt(this.video.currentTime, true);
  }

  private async captureStill() {
    const src = this.src;
    const p = store.p;
    if (!src || !p || this.capturing) return;
    this.capturing = true;
    const t = this.video.currentTime;
    const c = this.stillCrop;
    const full = c.x <= 0.001 && c.y <= 0.001 && c.w >= 0.999 && c.h >= 0.999;
    try {
      const r = await api.extractStill(p.id, src.path, t, full ? null : c, src.width, src.height);
      this.onStill(src.id, r.path, t, r.width, r.height);
      toast(`Still captured at ${fmt(t, true)}`, 'ok', 1800);
      this.toggleStill(false);
      this.renderTimeline();
    } catch (e) {
      toast(`Could not capture still: ${e}`, 'error');
    } finally {
      this.capturing = false;
    }
  }

  private stillTimes(): number[] {
    if (!this.src || !store.p) return [];
    return store.p.graph.nodes.filter((n) => n.kind === 'image' && n.sourceId === this.src!.id && n.time !== undefined).map((n) => n.time!);
  }

  // ───────────────────────── timeline ─────────────────────────

  private fitTimeline() {
    const W = this.area.clientWidth || 800;
    this.pps = W / Math.max(1, this.D);
    this.t0 = 0;
  }

  private tx(t: number) { return (t - this.t0) * this.pps; }

  private renderTimeline() {
    if (!this.src) return;
    this.liveKey = ''; // re-apply live highlighting to the rebuilt tracks
    const W = this.area.clientWidth;
    this.drawRuler(W);
    const sel = this.selStrip;

    this.stripsRow.replaceChildren(...this.strips().map((s) => {
      const el = h('div', { class: 'st' + (s.id === sel ? ' sel' : ''), dataset: { id: s.id }, style: { left: this.tx(s.start) + 'px', width: Math.max(3, (s.end - s.start) * this.pps) + 'px', background: s.color } },
        h('span', null, s.label || ''),
        s.crop ? h('span', { class: 'st-crop' }, icon('crop', 11, 1.8)) : null,
      );
      return el;
    }));

    const s = this.strip();
    const kids: HTMLElement[] = [];
    if (s) {
      kids.push(h('div', { class: 'parent-range', style: { left: this.tx(s.start) + 'px', width: (s.end - s.start) * this.pps + 'px', '--c': s.color } as any }));
      for (const i of s.infos) {
        kids.push(h('div', {
          class: 'st info' + (i.id === this.selInfo ? ' sel' : ''), dataset: { id: i.id },
          style: { left: this.tx(i.start) + 'px', width: Math.max(3, (i.end - i.start) * this.pps) + 'px', '--c': s.color } as any,
        }, h('span', null, textOf(i.html) || 'Note')));
      }
    } else kids.push(h('div', { class: 'trk-empty' }, 'Select a strip to add notes'));
    this.infosRow.replaceChildren(...kids);

    // overview
    const D = this.D;
    this.overview.replaceChildren(
      ...this.strips().map((st) => h('div', { class: 'ov-seg', style: { left: (st.start / D) * 100 + '%', width: Math.max(0.3, ((st.end - st.start) / D) * 100) + '%', background: st.color } })),
      h('div', { class: 'ov-win', style: { left: (this.t0 / D) * 100 + '%', width: Math.min(100, (W / this.pps / D) * 100) + '%' } }),
    );

    this.area.querySelectorAll('.still-mark').forEach((m) => m.remove());
    for (const t of this.stillTimes()) {
      const x = this.tx(t);
      if (x < -6 || x > W + 6) continue;
      this.area.append(h('div', { class: 'still-mark', title: `Still at ${fmt(t, true)}`, style: { left: x + 'px' }, onclick: () => this.seek(t) }));
    }

    this.pendingEl.style.display = this.pendingIn === null ? 'none' : '';
    if (this.pendingIn !== null) this.pendingEl.style.left = this.tx(this.pendingIn) + 'px';
    this.frame();
  }

  private drawRuler(W: number) {
    const c = this.ruler;
    const dpr = devicePixelRatio || 1;
    const H = 22;
    if (c.width !== Math.round(W * dpr)) { c.width = Math.round(W * dpr); c.height = H * dpr; c.style.width = W + 'px'; }
    const ctx = c.getContext('2d')!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    const step = STEPS.find((s) => s * this.pps >= 72) ?? 3600;
    const minor = step / 5;
    const tEnd = this.t0 + W / this.pps;
    ctx.font = '9.5px "JetBrains Mono", Consolas, monospace';
    ctx.textBaseline = 'top';
    for (let t = Math.floor(this.t0 / minor) * minor; t <= tEnd; t += minor) {
      const x = Math.round(this.tx(t)) + 0.5;
      const major = Math.abs(t / step - Math.round(t / step)) < 1e-6;
      ctx.strokeStyle = major ? '#3a3a40' : '#232327';
      ctx.beginPath();
      ctx.moveTo(x, major ? 12 : 17);
      ctx.lineTo(x, H);
      ctx.stroke();
      if (major) {
        ctx.fillStyle = '#5c5c64';
        ctx.fillText(step < 1 ? fmt(t, true) : fmt(t), x + 3, 2);
      }
    }
  }

  private onWheel = (e: WheelEvent) => {
    e.preventDefault();
    const W = this.area.clientWidth;
    const r = this.area.getBoundingClientRect();
    if (e.ctrlKey || e.altKey) {
      const tAt = this.t0 + (e.clientX - r.left) / this.pps;
      const minPps = W / Math.max(1, this.D);
      this.pps = clamp(this.pps * Math.exp(-e.deltaY * 0.002), minPps, 400);
      this.t0 = tAt - (e.clientX - r.left) / this.pps;
    } else {
      this.t0 += (e.deltaY + e.deltaX) / this.pps * 0.6;
    }
    this.t0 = clamp(this.t0, 0, Math.max(0, this.D - W / this.pps));
    this.renderTimeline();
  };

  private scrub(e: PointerEvent) {
    const r = this.area.getBoundingClientRect();
    const go = (ev: PointerEvent) => this.seek(this.t0 + (ev.clientX - r.left) / this.pps);
    go(e);
    this.ruler.setPointerCapture(e.pointerId);
    const up = () => { this.ruler.removeEventListener('pointermove', go); this.ruler.removeEventListener('pointerup', up); };
    this.ruler.addEventListener('pointermove', go);
    this.ruler.addEventListener('pointerup', up);
  }

  private onOverview(e: PointerEvent) {
    const r = this.overview.getBoundingClientRect();
    const W = this.area.clientWidth;
    const span = W / this.pps;
    const go = (ev: PointerEvent) => {
      const t = ((ev.clientX - r.left) / r.width) * this.D;
      this.t0 = clamp(t - span / 2, 0, Math.max(0, this.D - span));
      this.renderTimeline();
    };
    go(e);
    this.overview.setPointerCapture(e.pointerId);
    const up = () => { this.overview.removeEventListener('pointermove', go); this.overview.removeEventListener('pointerup', up); };
    this.overview.addEventListener('pointermove', go);
    this.overview.addEventListener('pointerup', up);
  }

  private snap(t: number, skip: string | null, lo: number, hi: number): number {
    const cands = [this.video.currentTime, lo, hi];
    if (this.pendingIn !== null) cands.push(this.pendingIn);
    for (const s of this.strips()) if (s.id !== skip) cands.push(s.start, s.end);
    const st = this.strip();
    if (st) for (const i of st.infos) if (i.id !== skip) cands.push(i.start, i.end);
    let best = t, bd = SNAP_PX / this.pps;
    for (const c of cands) { const d = Math.abs(c - t); if (d < bd) { bd = d; best = c; } }
    return clamp(best, lo, hi);
  }

  private onTrackDown(e: PointerEvent, infos: boolean) {
    if (e.button !== 0) return;
    const row = infos ? this.infosRow : this.stripsRow;
    const r = row.getBoundingClientRect();
    const tAt = (cx: number) => this.t0 + (cx - r.left) / this.pps;
    const parent = this.strip();
    if (infos && !parent) return;
    const lo = infos ? parent!.start : 0;
    const hi = infos ? parent!.end : this.D;
    const hit = (e.target as HTMLElement).closest<HTMLElement>('.st');
    row.setPointerCapture(e.pointerId);
    let moved = false;
    let cp = false;
    const sx = e.clientX;
    const listen = (mv: (ev: PointerEvent) => void, up: (ev: PointerEvent) => void) => {
      const m = (ev: PointerEvent) => {
        if (!moved && Math.abs(ev.clientX - sx) < 3) return;
        if (!cp) { store.checkpoint(); cp = true; }
        moved = true;
        mv(ev);
      };
      const u = (ev: PointerEvent) => { row.removeEventListener('pointermove', m); row.removeEventListener('pointerup', u); up(ev); };
      row.addEventListener('pointermove', m);
      row.addEventListener('pointerup', u);
    };

    if (hit) {
      const id = hit.dataset.id!;
      const item: { start: number; end: number } | undefined = infos ? parent!.infos.find((i) => i.id === id) : store.strip(id);
      if (!item) return;
      if (infos) this.selectInfo(id, false); else if (this.selStrip !== id) this.selectStrip(id, false);
      const local = e.clientX - hit.getBoundingClientRect().left;
      const w = hit.offsetWidth;
      const mode: Mode = local < 7 ? 'l' : local > w - 7 ? 'r' : 'm';
      const a0 = item.start, b0 = item.end;
      const kids0 = !infos ? (item as Strip).infos.map((i) => [i.start, i.end]) : [];
      listen((ev) => {
        const dt = (ev.clientX - sx) / this.pps;
        if (mode === 'l') item.start = Math.min(this.snap(a0 + dt, id, lo, hi), item.end - 0.1);
        else if (mode === 'r') item.end = Math.max(this.snap(b0 + dt, id, lo, hi), item.start + 0.1);
        else {
          const len = b0 - a0;
          let ns = clamp(a0 + dt, lo, hi - len);
          const snapS = this.snap(ns, id, lo, hi);
          const snapE = this.snap(ns + len, id, lo, hi);
          if (snapS !== ns) ns = snapS; else if (snapE !== ns + len) ns = snapE - len;
          ns = clamp(ns, lo, hi - len);
          item.start = ns;
          item.end = ns + len;
          if (!infos) (item as Strip).infos.forEach((i, k) => { i.start = kids0[k][0] + (ns - a0); i.end = kids0[k][1] + (ns - a0); });
        }
        if (!infos && mode !== 'm') this.clampInfos(item as Strip);
        this.renderTimeline();
        if (mode !== 'm') this.seek(mode === 'l' ? item.start : item.end);
      }, () => {
        if (moved) { this.renderInspector(); this.commit(); }
      });
      return;
    }

    // empty track: draw a new range, or click to seek
    const t0 = this.snap(tAt(e.clientX), null, lo, hi);
    const ghost = h('div', { class: 'st ghost' });
    listen((ev) => {
      const t1 = this.snap(tAt(ev.clientX), null, lo, hi);
      const a = Math.min(t0, t1), b = Math.max(t0, t1);
      if (!ghost.isConnected) row.append(ghost);
      Object.assign(ghost.style, { left: this.tx(a) + 'px', width: (b - a) * this.pps + 'px' });
      ghost.dataset.a = String(a);
      ghost.dataset.b = String(b);
    }, () => {
      ghost.remove();
      if (!moved) { this.seek(tAt(e.clientX)); return; }
      const a = +(ghost.dataset.a ?? 0), b = +(ghost.dataset.b ?? 0);
      if (b - a < 0.15) return;
      if (infos) this.createInfo(a, b, false); else this.createStrip(a, b, false);
    });
  }

  private clampInfos(s: Strip) {
    for (const i of s.infos) {
      i.start = clamp(i.start, s.start, s.end);
      i.end = clamp(i.end, s.start, s.end);
      if (i.end - i.start < 0.1) i.start = Math.max(s.start, i.end - 0.1);
    }
  }

  // ───────────────────────── strip / info commands ─────────────────────────

  private createStrip(a: number, b: number, cp = true) {
    if (!this.src) return;
    if (cp) store.checkpoint();
    const n = this.strips().length;
    const s: Strip = { id: uid(), sourceId: this.src.id, start: a, end: b, color: PALETTE[n % (PALETTE.length - 1)], label: '', crop: null, infos: [] };
    store.p!.strips.push(s);
    this.selStrip = s.id;
    this.selInfo = null;
    this.refreshAll();
    this.commit();
    requestAnimationFrame(() => this.insp.querySelector<HTMLInputElement>('.label-input')?.focus());
  }

  private createInfo(a: number, b: number, cp = true) {
    const s = this.strip();
    if (!s) return;
    if (cp) store.checkpoint();
    const i: InfoStrip = { id: uid(), start: a, end: b, html: '' };
    s.infos.push(i);
    s.infos.sort((x, y) => x.start - y.start);
    this.selInfo = i.id;
    this.renderTimeline();
    this.renderInspector();
    this.commit();
    requestAnimationFrame(() => this.insp.querySelector<HTMLElement>('.rt-body')?.focus());
  }

  private markIn() {
    this.pendingIn = this.video.currentTime;
    this.renderTimeline();
  }

  private markOut() {
    const t = this.video.currentTime;
    if (this.pendingIn !== null && Math.abs(t - this.pendingIn) > 0.15) {
      const a = Math.min(t, this.pendingIn), b = Math.max(t, this.pendingIn);
      this.pendingIn = null;
      this.createStrip(a, b);
    } else {
      const s = this.strip();
      if (s && t > s.start + 0.1) {
        store.checkpoint();
        s.end = Math.min(t, this.D);
        this.clampInfos(s);
        this.refreshAll();
        this.commit();
      }
    }
  }

  private addStripAtPlayhead() {
    const t = this.video.currentTime;
    this.createStrip(t, Math.min(this.D, t + 5));
  }

  private addInfo() {
    const s = this.strip();
    if (!s) return;
    let t = this.video.currentTime;
    if (t < s.start || t >= s.end - 0.1) t = s.start;
    this.createInfo(t, Math.min(s.end, t + Math.max(1, Math.min(5, (s.end - s.start) / 3))));
  }

  private selectStrip(id: string | null, seek = true) {
    this.selStrip = id;
    this.selInfo = null;
    const s = this.strip();
    if (s && seek) this.seek(s.start);
    this.renderTimeline();
    this.renderInspector();
    this.renderCrop();
  }

  private selectInfo(id: string | null, seek = true) {
    this.selInfo = id;
    const i = this.info();
    if (i && seek) this.seek(i.start);
    this.renderTimeline();
    this.renderInspector();
  }

  private deleteSelected() {
    const s = this.strip();
    if (!s) return;
    store.checkpoint();
    if (this.selInfo) {
      s.infos = s.infos.filter((i) => i.id !== this.selInfo);
      this.selInfo = null;
    } else {
      store.p!.strips = store.p!.strips.filter((x) => x.id !== s.id);
      delete store.p!.clips[s.id];
      this.selStrip = null;
    }
    this.refreshAll();
    this.commit();
  }

  private render() {
    this.flushEmit();
    if (this.src) queueRenders(this.strips().map((s) => s.id));
    this.updateRenderBtn();
  }

  private updateRenderBtn() {
    if (!this.src || !store.p) return;
    const p = store.p;
    const stale = this.strips().filter((s) => p.clips[s.id]?.key !== clipKey(s, this.src!)).length;
    this.renderBtn.replaceChildren(icon('render', 13, 1.7), stale ? `Render ${stale} clip${stale > 1 ? 's' : ''}` : this.strips().length ? 'Clips up to date' : 'No strips yet');
    this.renderBtn.disabled = !stale;
  }

  // ───────────────────────── inspector ─────────────────────────

  private renderInspector() {
    this.editorCleanup?.();
    this.editorCleanup = null;
    const s = this.strip();
    this.mkEls.clear();
    this.ntEls.clear();
    this.liveKey = '';
    if (!s) { this.renderMarkers(); return; }

    const label = h('input', { class: 'field label-input', value: s.label, placeholder: 'Name this strip', spellcheck: false });
    label.addEventListener('focus', () => store.checkpoint());
    label.addEventListener('input', () => {
      s.label = label.value;
      store.touch();
      this.renderTimeline();
      this.emitSoon();
    });
    label.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter' || e.key === 'Escape') label.blur(); });

    const swatches = h('div', { class: 'swatches' }, ...PALETTE.map((c) => h('button', {
      class: 'sw' + (c === s.color ? ' on' : ''), style: { background: c },
      onclick: () => { store.checkpoint(); s.color = c; this.refreshAll(); this.commit(); },
    })));

    const setEdge = (edge: 'start' | 'end') => {
      const t = this.video.currentTime;
      store.checkpoint();
      if (edge === 'start' && t < s.end - 0.1) s.start = t;
      if (edge === 'end' && t > s.start + 0.1) s.end = Math.min(t, this.D);
      this.clampInfos(s);
      this.refreshAll();
      this.commit();
    };

    const crop = s.crop;
    const W = this.src?.width ?? 0, H = this.src?.height ?? 0;
    const cropRow = h('div', { class: 'insp-row' },
      h('button', { class: 'btn sm' + (crop ? ' active' : ''), onclick: () => this.toggleCrop() }, icon('crop', 13, 1.7), crop ? 'Remove crop' : 'Add crop box'),
      crop && W ? h('span', { class: 'chip' }, `${Math.round(crop.w * W)}×${Math.round(crop.h * H)}`) : null,
    );

    const list = h('div', { class: 'info-list' }, ...s.infos.map((i) => h('div', {
      class: 'info-row' + (i.id === this.selInfo ? ' sel' : ''), style: { '--c': s.color } as any,
      onclick: () => this.selectInfo(i.id),
    },
      h('span', { class: 'chip' }, fmt(i.start)),
      h('span', { class: 'info-text' }, textOf(i.html) || 'Empty note'),
      h('button', { class: 'x', title: 'Delete note', onclick: (e: Event) => { e.stopPropagation(); this.selInfo = i.id; this.deleteSelected(); } }, icon('close', 12, 1.8)),
    )));

    const kids: (HTMLElement | null)[] = [
      h('button', { class: 'link-btn back-link', onclick: () => { this.selStrip = null; this.selInfo = null; this.refreshAll(); } }, '← All markers'),
      h('div', { class: 'insp-sec' },
        h('span', { class: 'lbl' }, 'Strip'),
        label,
        h('div', { class: 'insp-row' }, swatches),
        h('div', { class: 'insp-row' },
          h('button', { class: 'btn xs', title: 'Set start to playhead', onclick: () => setEdge('start') }, '⇤'),
          h('span', { class: 'chip grow-chip' }, `${fmt(s.start, true)} → ${fmt(s.end, true)}`),
          h('button', { class: 'btn xs', title: 'Set end to playhead', onclick: () => setEdge('end') }, '⇥'),
        ),
        cropRow,
      ),
      h('div', { class: 'insp-sec' },
        h('div', { class: 'insp-row' }, h('span', { class: 'lbl grow' }, `Info strips · ${s.infos.length}`),
          h('button', { class: 'link-btn', onclick: () => this.addInfo() }, '+ Add')),
        s.infos.length ? list : h('div', { class: 'insp-help' }, 'Notes cover part of the strip and show under the clip on the canvas. Press N or draw on the notes track.'),
      ),
    ];

    const info = this.info();
    if (info) {
      const body = h('div', { class: 'rt-body', html: info.html });
      const bar = richToolbar(() => body);
      let cp = false;
      this.editorCleanup = makeEditable(body, (html) => {
        if (!cp) { store.checkpoint(); cp = true; }
        info.html = html;
        store.touch();
        const row = list.querySelector('.info-row.sel .info-text');
        if (row) row.textContent = textOf(html) || 'Empty note';
        const chip = this.infosRow.querySelector(`[data-id="${info.id}"] span`);
        if (chip) chip.textContent = textOf(html) || 'Note';
        this.emitSoon();
      }, bar);
      body.addEventListener('blur', () => { cp = false; });
      kids.push(h('div', { class: 'rt' }, bar, body));
    }
    kids.push(h('div', { class: 'grow' }), h('button', { class: 'btn ghost danger sm del-strip', onclick: () => { this.selInfo = null; this.deleteSelected(); } }, icon('trash', 13, 1.6), 'Delete strip'));
    this.insp.replaceChildren(...(kids.filter(Boolean) as HTMLElement[]));
  }

  /** Every marker with its notes; notes edit in place, double-click plays, loop buttons loop. */
  private renderMarkers() {
    const strips = [...this.strips()].sort((a, b) => a.start - b.start);
    const keys = h('div', { class: 'keys' }, ...[
      ['Space', 'Play / pause'], ['← →', 'Step a frame · Shift: 1 s'], ['I / O', 'Mark in / out → strip'],
      ['M', 'Strip at playhead'], ['C', 'Toggle crop box'], ['N', 'Add info note'], ['S', 'Cropped still → image'], ['Z', 'Zoom video (Ctrl+wheel)'], ['L', 'Loop selected strip'],
      ['[ ]', 'Previous / next linked video'], ['F', 'Fullscreen'], ['`', 'Hide / show tools over the video'], ['Del', 'Delete selection'], ['Esc', 'Close editor'],
    ].map(([k, d]) => h('div', { class: 'key-row' }, h('span', { class: 'kbd' }, k), h('span', null, d))));
    const keysBtn = h('button', { class: 'kbd keys-btn' + (this.showKeys ? ' on' : ''), title: 'Keyboard shortcuts', onclick: () => { this.showKeys = !this.showKeys; this.renderInspector(); } }, '?');
    const head = h('div', { class: 'insp-row' },
      h('span', { class: 'lbl grow' }, strips.length ? `Markers · ${strips.length}` : 'No markers yet'),
      strips.length ? h('span', { class: 'chip mk-follow' }, 'following playback') : null,
      keysBtn);
    if (!strips.length) {
      this.insp.replaceChildren(head,
        h('div', { class: 'insp-help' }, 'Draw a range on the strips track, or press I / O or M. Each strip becomes a looping clip node on the canvas, and shows up here with its notes.'),
        ...(this.showKeys ? [keys] : []));
      return;
    }
    const loopBtn = (kind: 'strip' | 'info', id: string) => {
      const on = this.loop?.kind === kind && this.loop.id === id;
      return h('button', {
        class: 'mk-loop' + (on ? ' on' : ''), title: kind === 'strip' ? 'Loop this marker' : 'Loop this note',
        onclick: (e: Event) => { e.stopPropagation(); const cur = this.loop?.kind === kind && this.loop.id === id; this.setLoopTarget(cur ? null : { kind, id }); if (!cur) this.video.play().catch(() => {}); },
      }, icon('loop', 13, 1.7));
    };
    const cleanups: (() => void)[] = [];
    const list = h('div', { class: 'mk-list' }, ...strips.map((st) => {
      const notes = [...st.infos].sort((a, b) => a.start - b.start).map((info) => {
        const body = h('div', { class: 'nt-body', html: info.html });
        let cp = false;
        cleanups.push(makeEditable(body, (html) => {
          if (!cp) { store.checkpoint(); cp = true; }
          info.html = html;
          store.touch();
          const chip = this.infosRow.querySelector(`[data-id="${info.id}"] span`);
          if (chip) chip.textContent = textOf(html) || 'Note';
          this.emitSoon();
        }));
        body.addEventListener('blur', () => { cp = false; });
        body.dataset.ph = 'Write a note…';
        const row = h('div', { class: 'nt', title: 'Double-click to play from here' },
          h('span', { class: 'chip nt-t' }, fmt(info.start)), body, loopBtn('info', info.id));
        row.addEventListener('dblclick', (e) => { if (!(e.target as HTMLElement).closest('.mk-loop')) this.playFrom(info.start); });
        this.ntEls.set(info.id, row);
        return row;
      });
      const card = h('div', { class: 'mk', style: { '--c': st.color } as any },
        h('div', { class: 'mk-hd', title: 'Double-click to play from here' },
          h('span', { class: 'mk-dot' }),
          h('span', { class: 'mk-nm' }, st.label || 'Untitled strip'),
          h('span', { class: 'chip mk-t' }, `${fmt(st.start)}–${fmt(st.end)}`),
          loopBtn('strip', st.id),
          h('button', { class: 'mk-edit', title: 'Strip settings: name, colour, crop', onclick: (e: Event) => { e.stopPropagation(); this.selStrip = st.id; this.selInfo = null; this.refreshAll(); } }, icon('edit', 13, 1.6))),
        ...notes,
        h('button', { class: 'link-btn mk-add', onclick: () => { this.selStrip = st.id; this.seek(clamp(this.video.currentTime, st.start, st.end - 0.1)); this.addInfo(); } }, '+ Note at playhead'),
      );
      card.querySelector('.mk-hd')!.addEventListener('dblclick', (e) => { if (!(e.target as HTMLElement).closest('button')) this.playFrom(st.start); });
      this.mkEls.set(st.id, card);
      return card;
    }));
    this.editorCleanup = () => cleanups.forEach((f) => f());
    this.insp.replaceChildren(head, list, ...(this.showKeys ? [keys] : []));
    this.updateLive(this.video.currentTime, true);
  }

  /** While playing, the marker (and note) under the playhead stand out; everything else fades. */
  private updateLive(t: number, force = false) {
    const playing = !this.video.paused;
    let live: Strip | undefined;
    for (const st of this.strips()) if (t >= st.start && t < st.end && (!live || st.start >= live.start)) live = st;
    const note = live?.infos.find((i) => t >= i.start && t < i.end);
    const key = `${playing}|${live?.id ?? ''}|${note?.id ?? ''}`;
    if (key === this.liveKey && !force) return;
    this.liveKey = key;
    const follow = playing && !!live;
    this.insp.querySelector('.mk-list')?.classList.toggle('following', follow);
    for (const [id, el] of this.mkEls) el.classList.toggle('live', id === live?.id);
    for (const [id, el] of this.ntEls) el.classList.toggle('live', id === note?.id);
    this.stripsRow.classList.toggle('following', follow);
    this.stripsRow.querySelectorAll<HTMLElement>('.st').forEach((el) => el.classList.toggle('live', el.dataset.id === live?.id));
    this.infosRow.classList.toggle('following', follow && !!note);
    this.infosRow.querySelectorAll<HTMLElement>('.st.info').forEach((el) => el.classList.toggle('live', el.dataset.id === note?.id));
  }

  // ───────────────────────── keys ─────────────────────────

  onKey(e: KeyboardEvent): boolean {
    if (e.ctrlKey || e.metaKey || e.altKey) return false;
    if (this.stillMode) {
      if (e.key === 'Enter') { this.captureStill(); return true; }
      if (e.key === 'Escape' || e.key.toLowerCase() === 's') { this.toggleStill(false); return true; }
      if (e.key.toLowerCase() === 'f') { this.stillCrop = { x: 0, y: 0, w: 1, h: 1 }; this.renderStill(); return true; }
    }
    if (this.chooser) {
      if (e.key === 'Escape') { this.closeChooser(); return true; }
      if (/^[1-9]$/.test(e.key)) { this.chooserPick?.(+e.key - 1); return true; }
    }
    if (e.key === '`' || e.key === '~') { this.toggleTools(); return true; }
    if (!this.stillMode && (e.key === 'f' || e.key === 'F')) { this.setFullscreen(!this.fs); return true; }
    if (e.key === ']') { this.next(); return true; }
    if (e.key === '[') { this.prev(); return true; }
    if (e.key === 'Escape' && this.fs) { this.setFullscreen(false); return true; }
    const fps = 1 / 30;
    switch (e.key) {
      case ' ': this.togglePlay(); return true;
      case 'ArrowLeft': this.video.pause(); this.seek(this.video.currentTime - (e.shiftKey ? 1 : fps)); return true;
      case 'ArrowRight': this.video.pause(); this.seek(this.video.currentTime + (e.shiftKey ? 1 : fps)); return true;
      case 'Home': this.seek(0); return true;
      case 'End': this.seek(this.D); return true;
      case 'Escape':
        if (this.pendingIn !== null) { this.pendingIn = null; this.renderTimeline(); }
        else if (this.selInfo) this.selectInfo(null, false);
        else this.close();
        return true;
      case 'Delete': case 'Backspace': this.deleteSelected(); return true;
    }
    switch (e.key.toLowerCase()) {
      case 'i': this.markIn(); return true;
      case 'o': this.markOut(); return true;
      case 'm': this.addStripAtPlayhead(); return true;
      case 'c': this.toggleCrop(); return true;
      case 'n': this.addInfo(); return true;
      case 's': this.toggleStill(); return true;
      case 'z': this.setZoomMode(!this.zoomMode); return true;
      case 'l': this.setLoop(!this.loopingStrip()); return true;
      case '=': case '+': this.zoomTimeline(1.4); return true;
      case '-': this.zoomTimeline(1 / 1.4); return true;
      case '0': this.fitTimeline(); this.renderTimeline(); return true;
    }
    return false;
  }

  // ───────────────────────── linked playback ─────────────────────────

  private updateNav() {
    const outs = nextOf(this.navNode);
    const back = this.history.length ? store.node(this.history[this.history.length - 1]) : undefined;
    const ins = prevOf(this.navNode);
    const prevTarget = back ?? (ins.length === 1 ? ins[0] : undefined);
    this.prevBtn.disabled = !back && !ins.length;
    this.prevBtn.replaceChildren(h('span', { class: 'kbd' }, '['), prevTarget ? h('span', { class: 'nav-nm' }, nodeLabel(prevTarget)) : ins.length > 1 ? `Previous · ${ins.length}` : 'Previous');
    this.prevBtn.title = this.prevBtn.disabled ? 'Nothing links to this video' : 'Previous ([)';
    this.nextBtn.disabled = !outs.length;
    this.nextBtn.classList.toggle('pri', outs.length > 0);
    this.nextBtn.replaceChildren(outs.length === 1 ? h('span', { class: 'nav-nm' }, nodeLabel(outs[0])) : outs.length > 1 ? `Next · ${outs.length}` : 'Next', h('span', { class: 'kbd' }, ']'));
    this.nextBtn.title = outs.length ? (outs.length > 1 ? `${outs.length} linked videos: choose one (])` : 'Next (])') : 'No link out of this video: draw one on the canvas';
    this.autoBtn.classList.toggle('on', this.autoNext);
  }

  private setAutoNext(on: boolean) {
    this.autoNext = on;
    try { localStorage.setItem('tg.autoNext', on ? 'on' : 'off'); } catch { /* ignore */ }
    this.updateNav();
  }

  /** Open another linked video and play it. `back` = walking back (don't record history). */
  private go(n: GNode, back = false) {
    if (!n.sourceId) return;
    if (!back && this.navNode) this.history.push(this.navNode);
    if (!n.stripId) this.selStrip = null;
    this.open(n.sourceId, n.stripId, true);
    this.onNavigate(n.sourceId, n.stripId);
    this.video.play().catch(() => {});
  }

  private next() {
    const outs = nextOf(this.navNode);
    if (outs.length === 1) this.go(outs[0]);
    else if (outs.length > 1) this.showChooser(outs, 'Next');
  }

  private prev() {
    const back = this.history.pop();
    const n = back ? store.node(back) : undefined;
    if (n) { this.go(n, true); return; }
    const ins = prevOf(this.navNode);
    if (ins.length === 1) this.go(ins[0], true);
    else if (ins.length > 1) this.showChooser(ins, 'Previous', true);
  }

  /** The clip's range or the video ran out. */
  private reachedEnd() {
    if (this.endedFired) return;
    this.endedFired = true;
    const outs = nextOf(this.navNode);
    if (outs.length) {
      if (!this.autoNext) return;
      if (outs.length === 1) this.go(outs[0]);
      else this.showChooser(outs, 'Next');
      return;
    }
    const nav = this.navNode ? store.node(this.navNode) : undefined;
    if (nav?.kind === 'source' && prevOf(nav.id).length && this.src?.chapter) this.chapterDone(this.src.chapter);
  }

  /** End of a chapter's sequence: a moment to notice it. */
  private chapterDone(chapter: string) {
    const all = Object.values(store.p?.sources ?? {}).filter((x) => x.chapter === chapter);
    const seen = all.filter((x) => { const n = videoNodeFor(x.id); return !!n && this.watched.has(n.id); }).length;
    const card = h('div', { class: 'chapter-done' },
      h('div', { class: 'cd-check' }, '✓'),
      h('div', { class: 'cd-title' }, 'Chapter complete'),
      h('div', { class: 'cd-name' }, chapter),
      h('div', { class: 'cd-meta' }, `${all.length} video${all.length > 1 ? 's' : ''}${seen ? ` · ${seen} watched this session` : ''}`),
      h('div', { class: 'cd-actions' },
        h('button', { class: 'btn sm', onclick: () => { card.remove(); this.seek(0); this.video.play().catch(() => {}); } }, 'Watch again'),
        h('button', { class: 'btn sm pri', onclick: () => { card.remove(); if (this.fs) this.setFullscreen(false); else this.close(); } }, this.fs ? 'Exit fullscreen' : 'Back to canvas')),
    );
    this.el.querySelector('.chapter-done')?.remove();
    this.stage.append(card);
    this.wake();
  }

  private showChooser(list: GNode[], title: string, back = false) {
    this.closeChooser();
    const pick = (i: number) => { const n = list[i]; if (!n) return; this.closeChooser(); this.go(n, back); };
    const thumb = (n: GNode) => {
      const src = store.source(n.sourceId);
      if (!src) return h('div', { class: 'nc-th' });
      const strip = n.kind === 'clip' ? store.strip(n.stripId) : undefined;
      const clip = strip ? store.p?.clips[strip.id] : undefined;
      const url = clip && strip && clip.key === clipKey(strip, src) ? fileUrl(clip.path) + '#t=0.5'
        : fileUrl(playPath(src, false)) + `#t=${(strip ? strip.start + 0.5 : Math.min(6, src.duration * 0.3)).toFixed(2)}`;
      const v = h('video', { muted: true, preload: 'metadata', src: url, disablePictureInPicture: true });
      v.muted = true;
      return h('div', { class: 'nc-th' }, v, strip?.crop ? h('span', { class: 'chip' }, 'crop') : null);
    };
    this.chooser = h('div', { class: 'next-chooser' },
      h('div', { class: 'nc-head' }, h('span', { class: 'lbl grow' }, `${title} · ${list.length} linked`), h('span', { class: 'dim' }, `1–${Math.min(9, list.length)} to pick`)),
      ...list.map((n, i) => {
        const strip = n.kind === 'clip' ? store.strip(n.stripId) : undefined;
        return h('button', { class: 'nc-opt', onclick: () => pick(i) },
          thumb(n),
          h('div', { class: 'nc-txt' },
            h('span', { class: 'nc-nm' }, strip ? h('span', { class: 'dot', style: { background: strip.color } }) : null, nodeLabel(n)),
            h('span', { class: 'nc-meta' }, `${n.kind === 'clip' ? 'clip' : 'video'} · ${fmt(nodeLength(n))}`,
              this.watched.has(n.id) ? h('span', { class: 'nc-seen' }, ' · ✓ watched') : null)),
          i < 9 ? h('span', { class: 'kbd' }, String(i + 1)) : null);
      }),
    );
    this.chooserPick = pick;
    this.el.append(this.chooser);
    const anchor = (back ? this.prevBtn : this.nextBtn).getBoundingClientRect();
    const box = this.el.getBoundingClientRect();
    const w = this.chooser.offsetWidth;
    this.chooser.style.left = clamp(anchor.right - box.left - w, 8, box.width - w - 8) + 'px';
    this.chooser.style.top = anchor.bottom - box.top + 8 + 'px';
    this.wake();
  }

  private closeChooser() {
    this.chooser?.remove();
    this.chooser = null;
    this.chooserPick = null;
  }

  // ───────────────────────── fullscreen ─────────────────────────

  private setFullscreen(on: boolean, bare = false) {
    if (on === this.fs) return;
    if (on && !this.isOpen) return;
    this.fs = on;
    this.bare = on && bare;
    this.el.classList.toggle('fs', on);
    this.el.classList.toggle('bare', this.bare);
    this.el.classList.remove('idle');
    this.el.querySelector<HTMLElement>('.fs-btn')?.classList.toggle('on', on);
    getCurrentWindow().setFullscreen(on).catch(() => {});
    this.closeChooser();
    this.wake();
  }

  /** ` : hide / show the tools floating over the fullscreen video (outside fullscreen: go fullscreen, video only). */
  private toggleTools() {
    if (!this.fs) { this.setFullscreen(true, true); return; }
    this.bare = !this.bare;
    this.el.classList.toggle('bare', this.bare);
    this.wake();
  }

  /** Fullscreen with the tools hidden: the cursor hides too after 2 s without moving. */
  private wake() {
    clearTimeout(this.idleTimer);
    this.el.classList.remove('idle');
    if (!this.fs || !this.bare) return;
    this.idleTimer = window.setTimeout(() => { if (this.fs && this.bare) this.el.classList.add('idle'); }, 2000);
  }


  private zoomTimeline(k: number) {
    const W = this.area.clientWidth;
    const t = this.video.currentTime;
    this.pps = clamp(this.pps * k, W / Math.max(1, this.D), 400);
    this.t0 = clamp(t - W / 2 / this.pps, 0, Math.max(0, this.D - W / this.pps));
    this.renderTimeline();
  }
}
