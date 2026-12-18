import { listen } from '@tauri-apps/api/event';
import { api } from './api';
import { store } from './store';
import type { Source } from './types';

/**
 * Some files can't be played by WebView2 (e.g. MP2 audio inside MP4, HEVC, WMV). For those we make
 * playable copies on demand: video-only for muted canvas nodes (a quick remux), and with AAC audio
 * for the editor. Renders and stills always use the original file.
 */

/** Path to play for a source; `audio` = the editor, which needs sound. */
export function playPath(src: Source, audio: boolean): string {
  if (audio) return src.proxyAv ?? src.path;
  // canvas: prefer whichever copy is known-good (a re-encode beats a stream copy)
  if (src.proxyFixed?.av) return src.proxyAv!;
  if (src.proxyFixed?.v) return src.proxy!;
  return src.proxyAv ?? src.proxy ?? src.path;
}

const inflight = new Map<string, Promise<string | null>>();
const started = new Map<string, number>();

/** "about 3 min left" from progress so far (empty until there's enough to estimate). */
export function eta(path: string, audio: boolean, pct: number): string {
  const t0 = started.get(path + (audio ? '|a' : '|v'));
  if (!t0 || pct < 2) return '';
  const left = ((performance.now() - t0) / pct) * (100 - pct) / 1000;
  return left < 60 ? 'under a minute left' : `about ${Math.round(left / 60)} min left`;
}
const failed = new Set<string>();

/**
 * Make (or reuse) a playable copy. Resolves to its path, or null if ffmpeg couldn't.
 * `reencode`: a stream-copied copy still failed to decode, so transcode the video cleanly.
 */
export function ensureProxy(src: Source, audio: boolean, reencode = false): Promise<string | null> {
  const have = audio ? src.proxyAv : src.proxyAv ?? src.proxy;
  if (have && !reencode) return Promise.resolve(have);
  const key = (audio ? 'a|' : 'v|') + (reencode ? 'r|' : '') + src.path;
  if (failed.has(key)) return Promise.resolve(null);
  let p = inflight.get(key);
  if (!p) {
    started.set(src.path + (audio ? '|a' : '|v'), performance.now());
    p = api.makeProxy(src.path, audio, reencode)
      .then(({ path, kind }) => {
        if (audio) src.proxyAv = path;
        else { src.proxy = path; src.proxyKind = kind === 'preview' ? 'preview' : 'copy'; }
        if (reencode || kind !== 'copy') src.proxyFixed = { ...src.proxyFixed, [audio ? 'av' : 'v']: true };
        store.touch();
        store.emit('proxy');
        return path;
      })
      .catch((e) => {
        // "superseded" = the editor moved on to another video; it can be asked for again later
        if (!String(e).includes('superseded')) {
          console.warn('proxy failed', src.path, e);
          failed.add(key);
        }
        return null;
      })
      .finally(() => inflight.delete(key));
    inflight.set(key, p);
  }
  return p;
}

/** Whether the next step for a failing copy is a re-encode (false = nothing left to try). */
export function canEscalate(src: Source, audio: boolean): boolean {
  return !src.proxyFixed?.[audio ? 'av' : 'v'];
}

// progress: path → percent
const progress = new Map<string, number>();
const subs = new Set<(path: string, audio: boolean, pct: number) => void>();
export const onProxyProgress = (fn: (path: string, audio: boolean, pct: number) => void) => { subs.add(fn); };
export const proxyProgress = (path: string) => progress.get(path) ?? 0;

listen<{ src: string; audio: boolean; pct: number }>('proxy-progress', ({ payload }) => {
  progress.set(payload.src, payload.pct);
  subs.forEach((f) => f(payload.src, payload.audio, payload.pct));
});
