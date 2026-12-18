import ePub, { type Book, type Rendition } from 'epubjs';
import { fileUrl } from '../api';
import { clamp, h } from '../util';
import { canvasToBlob, type DocLocation, type DocView, type Snip } from './view';

async function openBook(path: string): Promise<Book> {
  const buf = await (await fetch(fileUrl(path))).arrayBuffer();
  const book = ePub(buf as ArrayBuffer);
  await book.ready;
  return book;
}

/** Cover image (or null when the book has none), downscaled for shelves. */
export async function epubCover(path: string, width = 360): Promise<{ blob: Blob; aspect: number } | null> {
  const book = await openBook(path);
  try {
    const url = await book.coverUrl();
    if (!url) return null;
    const bmp = await createImageBitmap(await (await fetch(url)).blob());
    const c = document.createElement('canvas');
    c.width = width;
    c.height = Math.round((bmp.height / bmp.width) * width);
    c.getContext('2d')!.drawImage(bmp, 0, 0, c.width, c.height);
    const aspect = bmp.width / bmp.height;
    bmp.close();
    return { blob: await canvasToBlob(c), aspect };
  } finally {
    book.destroy();
  }
}

export class EpubView implements DocView {
  el = h('div', { class: 'epub-host' });
  sidebar = h('div', { class: 'toc' });
  ready: Promise<void>;
  zoom = 1;
  onChange = () => {};
  private book!: Book;
  private rendition!: Rendition;
  private cfi = '';
  private pct = 0;
  private chapter = '';
  private sections = 0;
  private section = 0;

  constructor(private path: string, _scroller: HTMLElement) {
    this.ready = this.load();
  }

  private async load() {
    this.book = await openBook(this.path);
    this.sections = (this.book.spine as unknown as { length: number }).length ?? 0;
    this.rendition = this.book.renderTo(this.el, { width: '100%', height: '100%', flow: 'scrolled-doc', spread: 'none', allowScriptedContent: false });
    this.rendition.themes.default({
      body: { background: '#fbfbfc', color: '#1a1a1d', padding: '28px 36px !important', 'line-height': '1.6' },
      img: { 'max-width': '100%' },
    });
    this.rendition.on('relocated', (loc: { start: { cfi: string; percentage: number; index: number; href: string } }) => {
      this.cfi = loc.start.cfi;
      this.pct = loc.start.percentage || this.pct;
      this.section = loc.start.index;
      this.chapter = this.titleFor(loc.start.href);
      this.sidebar.querySelectorAll('.toc-item').forEach((el) => el.classList.toggle('on', (el as HTMLElement).dataset.href?.split('#')[0] === loc.start.href));
      this.onChange();
    });
    const nav = await this.book.loaded.navigation;
    const add = (items: { label: string; href: string; subitems?: unknown[] }[], depth: number) => {
      for (const it of items) {
        this.sidebar.append(h('button', {
          class: 'toc-item', dataset: { href: it.href }, style: { paddingLeft: 10 + depth * 12 + 'px' },
          onclick: () => this.rendition.display(it.href),
        }, it.label.trim()));
        if (it.subitems?.length) add(it.subitems as typeof items, depth + 1);
      }
    };
    add(nav.toc as unknown as { label: string; href: string }[], 0);
    await this.rendition.display();
    // percentages need generated locations; do it in the background
    this.book.locations.generate(1600).then(() => this.onChange()).catch(() => {});
  }

  private titleFor(href: string): string {
    const items = [...this.sidebar.querySelectorAll<HTMLElement>('.toc-item')];
    return items.find((i) => i.dataset.href?.split('#')[0] === href)?.textContent ?? '';
  }

  label() {
    const pct = this.pct ? ` · ${Math.round(this.pct * 100)}%` : '';
    return (this.chapter || `Section ${this.section + 1}`) + pct;
  }
  page() { return this.section + 1; }
  pageCount() { return this.sections; }
  goTo(n: number) {
    const item = (this.book.spine as unknown as { get(i: number): { href: string } | null }).get(clamp(n, 1, this.sections) - 1);
    if (item) this.rendition.display(item.href);
  }
  next() { this.rendition.next(); }
  prev() { this.rendition.prev(); }

  setZoom(z: number) {
    this.zoom = clamp(z, 0.5, 3);
    this.rendition?.themes.fontSize(`${Math.round(this.zoom * 100)}%`);
    this.onChange();
  }
  fitWidth() { this.setZoom(1); }

  location(): DocLocation { return { cfi: this.cfi, pct: this.pct }; }
  restore(loc: DocLocation) { if (loc.cfi) this.ready.then(() => this.rendition.display(loc.cfi)); }

  /** EPUB is live HTML inside an iframe, so capture what's on screen. */
  async snip(rect: DOMRect): Promise<Snip | null> {
    if (rect.width < 4 || rect.height < 4) return null;
    return { kind: 'screen', rect, loc: { cfi: this.cfi, pct: this.pct } };
  }

  destroy() {
    try { this.rendition?.destroy(); } catch { /* ignore */ }
    this.book?.destroy();
  }
}
