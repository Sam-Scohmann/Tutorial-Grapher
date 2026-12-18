/** What the reader needs from each document format (PDF, EPUB, CBZ). */
export interface DocView {
  /** Scrollable content mounted inside the reader body. */
  el: HTMLElement;
  /** Thumbnails (PDF/CBZ) or table of contents (EPUB) for the sidebar. */
  sidebar: HTMLElement;
  ready: Promise<void>;
  /** "42 / 310" style position label. */
  label(): string;
  page(): number;
  pageCount(): number;
  goTo(page: number): void;
  next(): void;
  prev(): void;
  zoom: number;
  setZoom(z: number): void;
  fitWidth(): void;
  /** Where we are, for reopening and for snippet back-links. */
  location(): DocLocation;
  restore(loc: DocLocation): void;
  /** Capture a region (client coordinates) at the best quality the format allows. */
  snip(rect: DOMRect): Promise<Snip | null>;
  /** Called by the view whenever the position or page count changes. */
  onChange: () => void;
  destroy(): void;
}

export interface DocLocation { page?: number; cfi?: string; pct?: number }

export type Snip =
  | { kind: 'blob'; blob: Blob; width: number; height: number; loc: DocLocation }
  | { kind: 'screen'; rect: DOMRect; loc: DocLocation };

export type DocFormat = 'pdf' | 'epub' | 'cbz';

export function docFormat(path: string): DocFormat | null {
  const ext = path.split('.').pop()?.toLowerCase();
  return ext === 'pdf' || ext === 'epub' || ext === 'cbz' ? ext : null;
}

export function canvasToBlob(c: HTMLCanvasElement): Promise<Blob> {
  return new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('encode failed'))), 'image/png'));
}

/** Lazily run `fn` for elements as they scroll into view. */
export function lazy(root: HTMLElement, fn: (el: Element) => void, margin = '600px'): IntersectionObserver {
  return new IntersectionObserver((entries) => {
    for (const e of entries) if (e.isIntersecting) fn(e.target);
  }, { root, rootMargin: margin });
}
