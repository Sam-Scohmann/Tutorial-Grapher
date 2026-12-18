import { unzipSync } from 'fflate';
import { fileUrl } from '../api';
import { clamp, h } from '../util';
import { canvasToBlob, lazy, type DocLocation, type DocView, type Snip } from './view';

const IMG = /\.(jpe?g|png|webp|gif|bmp|avif)$/i;
const MIME: Record<string, string> = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', bmp: 'image/bmp', avif: 'image/avif' };

/** Image entries of a CBZ (zip), in reading order. */
async function readCbz(path: string): Promise<{ name: string; blob: Blob }[]> {
  const buf = new Uint8Array(await (await fetch(fileUrl(path))).arrayBuffer());
  const files = unzipSync(buf, { filter: (f) => IMG.test(f.name) && !f.name.startsWith('__MACOSX') });
  return Object.keys(files)
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }))
    .map((name) => ({ name, blob: new Blob([files[name] as BlobPart], { type: MIME[name.split('.').pop()!.toLowerCase()] ?? 'image/jpeg' }) }));
}

/** First page, downscaled, for shelf covers. */
export async function cbzCover(path: string, width = 360): Promise<{ blob: Blob; pages: number; aspect: number }> {
  const pages = await readCbz(path);
  if (!pages.length) throw new Error('no images in archive');
  const bmp = await createImageBitmap(pages[0].blob);
  const c = document.createElement('canvas');
  c.width = width;
  c.height = Math.round((bmp.height / bmp.width) * width);
  c.getContext('2d')!.drawImage(bmp, 0, 0, c.width, c.height);
  const aspect = bmp.width / bmp.height;
  bmp.close();
  return { blob: await canvasToBlob(c), pages: pages.length, aspect };
}

export class CbzView implements DocView {
  el = h('div', { class: 'cbz-pages' });
  sidebar = h('div', { class: 'thumbs' });
  ready: Promise<void>;
  zoom = 1;
  onChange = () => {};
  private urls: string[] = [];
  private imgs: HTMLImageElement[] = [];
  private cur = 1;
  private io!: IntersectionObserver;

  constructor(private path: string, private scroller: HTMLElement) {
    this.ready = this.load();
    scroller.addEventListener('scroll', this.onScroll, { passive: true });
  }

  private async load() {
    const pages = await readCbz(this.path);
    this.urls = pages.map((p) => URL.createObjectURL(p.blob));
    this.io = lazy(this.scroller, (el) => { const i = el as HTMLImageElement; if (!i.src) i.src = i.dataset.src!; }, '1200px');
    this.urls.forEach((u, i) => {
      const img = h('img', { class: 'cbz-page', dataset: { src: u, n: String(i + 1) }, draggable: false, alt: '' });
      this.imgs.push(img);
      this.el.append(img);
      this.io.observe(img);
      this.sidebar.append(h('button', { class: 'thumb', onclick: () => this.goTo(i + 1) }, h('img', { src: u, loading: 'lazy', alt: '' }), h('span', null, String(i + 1))));
    });
    this.setZoom(1);
    this.onChange();
  }

  private onScroll = () => {
    const mid = this.scroller.scrollTop + this.scroller.clientHeight * 0.35;
    let n = 1;
    for (const img of this.imgs) { if (img.offsetTop <= mid) n = +img.dataset.n!; else break; }
    if (n !== this.cur) {
      this.cur = n;
      this.sidebar.querySelectorAll('.thumb.on').forEach((t) => t.classList.remove('on'));
      (this.sidebar.children[n - 1] as HTMLElement | undefined)?.classList.add('on');
      this.onChange();
    }
  };

  label() { return `${this.cur} / ${this.pageCount()}`; }
  page() { return this.cur; }
  pageCount() { return this.imgs.length; }
  goTo(n: number) { const img = this.imgs[clamp(Math.round(n), 1, this.imgs.length) - 1]; if (img) this.scroller.scrollTop = img.offsetTop - 12; }
  next() { this.goTo(this.cur + 1); }
  prev() { this.goTo(this.cur - 1); }

  /** zoom 1 = page fits the reader width. */
  setZoom(z: number) {
    const anchor = this.cur;
    this.zoom = clamp(z, 0.25, 5);
    this.el.style.setProperty('--w', `${Math.round(this.zoom * 100)}%`);
    requestAnimationFrame(() => this.goTo(anchor));
    this.onChange();
  }
  fitWidth() { this.setZoom(1); }

  location(): DocLocation { return { page: this.cur }; }
  restore(loc: DocLocation) { if (loc.page) setTimeout(() => this.goTo(loc.page!), 60); }

  /** Crop straight from the original page image: full resolution. */
  async snip(rect: DOMRect): Promise<Snip | null> {
    const cx = rect.left + rect.width / 2, cy = rect.top + rect.height / 2;
    const img = this.imgs.find((i) => { const r = i.getBoundingClientRect(); return cx >= r.left && cx <= r.right && cy >= r.top && cy <= r.bottom; });
    if (!img || !img.naturalWidth) return null;
    const r = img.getBoundingClientRect();
    const k = img.naturalWidth / r.width;
    const x0 = clamp(rect.left - r.left, 0, r.width) * k, y0 = clamp(rect.top - r.top, 0, r.height) * k;
    const x1 = clamp(rect.right - r.left, 0, r.width) * k, y1 = clamp(rect.bottom - r.top, 0, r.height) * k;
    if (x1 - x0 < 4 || y1 - y0 < 4) return null;
    const c = document.createElement('canvas');
    c.width = Math.round(x1 - x0);
    c.height = Math.round(y1 - y0);
    c.getContext('2d')!.drawImage(img, x0, y0, c.width, c.height, 0, 0, c.width, c.height);
    return { kind: 'blob', blob: await canvasToBlob(c), width: c.width, height: c.height, loc: { page: +img.dataset.n! } };
  }

  destroy() {
    this.scroller.removeEventListener('scroll', this.onScroll);
    this.io?.disconnect();
    this.urls.forEach((u) => URL.revokeObjectURL(u));
  }
}
