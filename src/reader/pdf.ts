import * as pdfjs from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import { fileUrl } from '../api';
import { clamp, h } from '../util';
import { canvasToBlob, lazy, type DocLocation, type DocView, type Snip } from './view';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

const CSS = 96 / 72; // PDF points → CSS px
const PDFJS_ASSETS = new URL('pdfjs/', document.baseURI).href;

interface Page { n: number; wrap: HTMLElement; canvas: HTMLCanvasElement; w: number; h: number; scale: number; task?: { cancel(): void } }

export async function openPdf(path: string): Promise<PDFDocumentProxy> {
  return pdfjs.getDocument({
    url: fileUrl(path),
    // decoders for JPEG 2000 / JBIG2 images, CMaps, fonts and CMYK profiles (see vite.config.ts)
    wasmUrl: PDFJS_ASSETS + 'wasm/',
    cMapUrl: PDFJS_ASSETS + 'cmaps/',
    standardFontDataUrl: PDFJS_ASSETS + 'standard_fonts/',
    iccUrl: PDFJS_ASSETS + 'iccs/',
  }).promise;
}

/** Render page 1 small, for shelf covers. */
export async function pdfCover(path: string, width = 360): Promise<{ blob: Blob; pages: number; aspect: number }> {
  const doc = await openPdf(path);
  try {
    const page = await doc.getPage(1);
    const v1 = page.getViewport({ scale: 1 });
    const vp = page.getViewport({ scale: width / v1.width });
    const c = document.createElement('canvas');
    c.width = Math.round(vp.width);
    c.height = Math.round(vp.height);
    await page.render({ canvas: c, viewport: vp }).promise;
    return { blob: await canvasToBlob(c), pages: doc.numPages, aspect: v1.width / v1.height };
  } finally {
    doc.loadingTask.destroy();
  }
}

export class PdfView implements DocView {
  el = h('div', { class: 'pdf-pages' });
  sidebar = h('div', { class: 'thumbs' });
  ready: Promise<void>;
  zoom = 1;
  onChange = () => {};
  private doc!: PDFDocumentProxy;
  private pages: Page[] = [];
  private io!: IntersectionObserver;
  private thumbIo!: IntersectionObserver;
  private cur = 1;
  private rerender = 0;

  constructor(private path: string, private scroller: HTMLElement) {
    this.ready = this.load();
    scroller.addEventListener('scroll', this.onScroll, { passive: true });
  }

  private async load() {
    this.doc = await openPdf(this.path);
    const first = await this.doc.getPage(1);
    const base = first.getViewport({ scale: 1 });
    // size all pages from page 1 (fixed up per page when rendered)
    this.zoom = clamp((this.scroller.clientWidth - 64) / (base.width * CSS), 0.3, 2.5);
    this.io = lazy(this.scroller, (el) => this.renderPage(+(el as HTMLElement).dataset.n!));
    this.thumbIo = lazy(this.sidebar, (el) => this.renderThumb(el as HTMLElement), '200px');
    for (let n = 1; n <= this.doc.numPages; n++) {
      const canvas = h('canvas');
      const wrap = h('div', { class: 'pdf-page', dataset: { n: String(n) } }, canvas);
      const p: Page = { n, wrap, canvas, w: base.width, h: base.height, scale: 0 };
      this.pages.push(p);
      this.el.append(wrap);
      this.io.observe(wrap);
      const t = h('button', { class: 'thumb', dataset: { n: String(n) }, onclick: () => this.goTo(n) }, h('canvas'), h('span', null, String(n)));
      this.sidebar.append(t);
      this.thumbIo.observe(t);
    }
    this.layout();
    this.onChange();
  }

  private layout() {
    for (const p of this.pages) {
      p.wrap.style.width = p.w * CSS * this.zoom + 'px';
      p.wrap.style.height = p.h * CSS * this.zoom + 'px';
    }
  }

  private async renderPage(n: number) {
    const p = this.pages[n - 1];
    const scale = this.zoom * CSS * (devicePixelRatio || 1);
    if (!p || Math.abs(p.scale - scale) < 0.01) return;
    p.task?.cancel();
    const page: PDFPageProxy = await this.doc.getPage(n);
    const base = page.getViewport({ scale: 1 });
    if (base.width !== p.w || base.height !== p.h) {
      p.w = base.width;
      p.h = base.height;
      p.wrap.style.width = p.w * CSS * this.zoom + 'px';
      p.wrap.style.height = p.h * CSS * this.zoom + 'px';
    }
    const vp = page.getViewport({ scale });
    const c = document.createElement('canvas');
    c.width = Math.round(vp.width);
    c.height = Math.round(vp.height);
    c.style.width = '100%';
    c.style.height = '100%';
    const task = page.render({ canvas: c, viewport: vp });
    p.task = task;
    try {
      await task.promise;
      p.wrap.replaceChildren(c);
      p.canvas = c;
      p.scale = scale;
    } catch { /* cancelled by a newer render */ }
  }

  private async renderThumb(el: HTMLElement) {
    const n = +el.dataset.n!;
    const c = el.querySelector('canvas')!;
    if (c.width > 0 && c.dataset.done) return;
    c.dataset.done = '1';
    const page = await this.doc.getPage(n);
    const vp = page.getViewport({ scale: 110 / page.getViewport({ scale: 1 }).width });
    c.width = Math.round(vp.width);
    c.height = Math.round(vp.height);
    await page.render({ canvas: c, viewport: vp }).promise;
  }

  private onScroll = () => {
    const mid = this.scroller.scrollTop + this.scroller.clientHeight * 0.35;
    let n = 1;
    for (const p of this.pages) {
      if (p.wrap.offsetTop <= mid) n = p.n; else break;
    }
    if (n !== this.cur) {
      this.cur = n;
      this.sidebar.querySelectorAll('.thumb.on').forEach((t) => t.classList.remove('on'));
      const t = this.sidebar.children[n - 1] as HTMLElement | undefined;
      t?.classList.add('on');
      t?.scrollIntoView({ block: 'nearest' });
      this.onChange();
    }
  };

  label() { return `${this.cur} / ${this.pageCount()}`; }
  page() { return this.cur; }
  pageCount() { return this.doc?.numPages ?? 0; }

  goTo(n: number) {
    const p = this.pages[clamp(Math.round(n), 1, this.pageCount()) - 1];
    if (p) this.scroller.scrollTop = p.wrap.offsetTop - 12;
  }
  next() { this.goTo(this.cur + 1); }
  prev() { this.goTo(this.cur - 1); }

  setZoom(z: number) {
    const anchor = this.cur;
    const off = this.scroller.scrollTop - (this.pages[anchor - 1]?.wrap.offsetTop ?? 0);
    const k = clamp(z, 0.25, 5) / this.zoom;
    this.zoom = clamp(z, 0.25, 5);
    this.layout();
    this.scroller.scrollTop = (this.pages[anchor - 1]?.wrap.offsetTop ?? 0) + off * k;
    clearTimeout(this.rerender);
    // re-rasterise visible pages once zooming settles
    this.rerender = window.setTimeout(() => {
      const top = this.scroller.scrollTop, bottom = top + this.scroller.clientHeight;
      for (const p of this.pages) {
        if (p.wrap.offsetTop + p.wrap.offsetHeight > top - 400 && p.wrap.offsetTop < bottom + 400) this.renderPage(p.n);
        else p.scale = 0;
      }
    }, 140);
    this.onChange();
  }

  fitWidth() {
    const p = this.pages[this.cur - 1] ?? this.pages[0];
    if (p) this.setZoom((this.scroller.clientWidth - 64) / (p.w * CSS));
  }

  location(): DocLocation { return { page: this.cur }; }
  restore(loc: DocLocation) { if (loc.page) requestAnimationFrame(() => this.goTo(loc.page!)); }

  /** Re-render just the selected region from the PDF at high resolution. */
  async snip(rect: DOMRect): Promise<Snip | null> {
    const cx = rect.left + rect.width / 2, cy = rect.top + rect.height / 2;
    const p = this.pages.find((pg) => {
      const r = pg.wrap.getBoundingClientRect();
      return cx >= r.left && cx <= r.right && cy >= r.top && cy <= r.bottom;
    });
    if (!p) return null;
    const pr = p.wrap.getBoundingClientRect();
    const x0 = clamp(rect.left - pr.left, 0, pr.width), y0 = clamp(rect.top - pr.top, 0, pr.height);
    const x1 = clamp(rect.right - pr.left, 0, pr.width), y1 = clamp(rect.bottom - pr.top, 0, pr.height);
    const w = x1 - x0, hgt = y1 - y0;
    if (w < 4 || hgt < 4) return null;
    // aim for ~2400 px across, never less than 3× screen, capped to keep canvases sane
    const k = Math.min(clamp(2400 / w, 3, 12), 4000 / Math.max(w, hgt));
    const page = await this.doc.getPage(p.n);
    const cssScale = pr.width / page.getViewport({ scale: 1 }).width;
    const vp = page.getViewport({ scale: cssScale * k });
    const c = document.createElement('canvas');
    c.width = Math.min(8000, Math.round(w * k));
    c.height = Math.min(8000, Math.round(hgt * k));
    const ctx = c.getContext('2d')!;
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, c.width, c.height);
    await page.render({ canvas: c, viewport: vp, transform: [1, 0, 0, 1, -x0 * k, -y0 * k], background: 'rgba(0,0,0,0)' }).promise;
    return { kind: 'blob', blob: await canvasToBlob(c), width: c.width, height: c.height, loc: { page: p.n } };
  }

  destroy() {
    this.scroller.removeEventListener('scroll', this.onScroll);
    this.io?.disconnect();
    this.thumbIo?.disconnect();
    this.doc?.loadingTask.destroy();
  }
}
