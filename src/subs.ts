import { api } from './api';
import type { Source } from './types';

export interface Cue { s: number; e: number; text: string }

const TIME = /(?:(\d+):)?(\d{1,2}):(\d{2})[,.](\d{1,3})/;

function secs(m: RegExpMatchArray): number {
  return (+(m[1] ?? 0)) * 3600 + +m[2] * 60 + +m[3] + +m[4].padEnd(3, '0') / 1000;
}

/** Parse SRT or WebVTT into sorted cues (formatting tags stripped). */
export function parseSubs(raw: string): Cue[] {
  const cues: Cue[] = [];
  const blocks = raw.replace(/^﻿/, '').replace(/\r\n?/g, '\n').split(/\n\s*\n/);
  for (const b of blocks) {
    const lines = b.split('\n');
    const i = lines.findIndex((l) => l.includes('-->'));
    if (i < 0) continue;
    const [a, z] = lines[i].split('-->');
    const ma = a.match(TIME);
    const mz = z?.match(TIME);
    if (!ma || !mz) continue;
    const text = lines.slice(i + 1).join('\n')
      .replace(/<[^>]+>/g, '')
      .replace(/\{[^}]*\}/g, '')
      .trim();
    if (text) cues.push({ s: secs(ma), e: secs(mz), text });
  }
  return cues.sort((x, y) => x.s - y.s);
}

/** Text of the cue showing at time `t` ('' if none). */
export function cueAt(cues: Cue[] | null | undefined, t: number): string {
  if (!cues?.length) return '';
  let lo = 0, hi = cues.length - 1, k = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cues[mid].s <= t) { k = mid; lo = mid + 1; } else hi = mid - 1;
  }
  // overlapping cues: walk back a little to find one still active
  for (let j = k; j >= 0 && j > k - 4; j--) if (t < cues[j].e) return cues[j].text;
  return '';
}

const loaded = new Map<string, Cue[]>();
const pending = new Set<string>();
const loadSubs = new Set<() => void>();

/** Cues for a source if already loaded; otherwise starts loading and returns null. */
export function cuesNow(src: Source | undefined): Cue[] | null {
  const path = src?.subs?.[0];
  if (!path) return null;
  const c = loaded.get(path);
  if (c) return c;
  if (!pending.has(path)) {
    pending.add(path);
    api.readSubtitle(path)
      .then((t) => loaded.set(path, parseSubs(t)))
      .catch(() => loaded.set(path, []))
      .finally(() => loadSubs.forEach((f) => f()));
  }
  return null;
}

export const onSubsLoaded = (fn: () => void) => { loadSubs.add(fn); };

// ── global on/off (remembered per machine) ──
let on = true;
try { on = localStorage.getItem('tg.subs') !== 'off'; } catch { /* storage unavailable */ }
const subs = new Set<(on: boolean) => void>();

export const subtitles = {
  get on() { return on; },
  set(v: boolean) {
    on = v;
    try { localStorage.setItem('tg.subs', v ? 'on' : 'off'); } catch { /* ignore */ }
    subs.forEach((f) => f(v));
  },
  onChange(fn: (on: boolean) => void) { subs.add(fn); },
};
