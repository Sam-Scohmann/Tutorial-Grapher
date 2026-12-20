import { api } from '../api';
import { store } from '../store';
import type { Doc } from '../types';
import { cbzCover } from './cbz';
import { epubCover } from './epub';
import { pdfCover } from './pdf';

const busy = new Set<string>();
let queue: Promise<void> = Promise.resolve();

/** Bump to regenerate covers made by an older generator. v2: PDF JPEG 2000 / JBIG2 decoders. */
const COVER_V: Record<Doc['format'], number> = { pdf: 2, epub: 1, cbz: 1 };

/** Generate a missing cover (and page count) for a document, one at a time, then notify the canvas. */
export function ensureCover(doc: Doc) {
  const stale = (doc.coverV ?? 1) < COVER_V[doc.format];
  if ((!stale && (doc.cover || doc.coverFailed)) || busy.has(doc.id)) return;
  busy.add(doc.id);
  queue = queue.then(async () => {
    const p = store.p;
    if (!p) return;
    try {
      let out: { blob: Blob; pages?: number; aspect: number } | null = null;
      if (doc.format === 'pdf') out = await pdfCover(doc.path);
      else if (doc.format === 'cbz') out = await cbzCover(doc.path);
      else out = await epubCover(doc.path);
      doc.coverV = COVER_V[doc.format];
      if (!out) { doc.coverFailed = true; return; }
      doc.cover = await api.saveAsset(p.id, new Uint8Array(await out.blob.arrayBuffer()), 'png');
      doc.coverFailed = false;
      doc.aspect = out.aspect;
      if (out.pages) doc.pages = out.pages;
    } catch (e) {
      console.warn('cover failed', doc.path, e);
      doc.coverV = COVER_V[doc.format];
      doc.coverFailed = true;
    } finally {
      busy.delete(doc.id);
      store.touch();
      store.emit('docs');
    }
  });
}
