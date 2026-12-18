import { listen } from '@tauri-apps/api/event';
import { api, type ClipJob, type ClipProgress } from './api';
import { clipKey, store } from './store';
import { toast } from './ui';

export interface RenderState { active: boolean; left: number; current: string; errors: number }
export const renderState: RenderState = { active: false, left: 0, current: '', errors: 0 };
const subs = new Set<() => void>();
export const onRenderState = (fn: () => void) => { subs.add(fn); return () => subs.delete(fn); };
const notify = () => subs.forEach((f) => f());

/** Queue ffmpeg renders for every strip whose clip is missing or out of date. */
export function queueRenders(stripIds?: string[]) {
  const p = store.p;
  if (!p) return;
  const want = stripIds ? new Set(stripIds) : null;
  const jobs: ClipJob[] = [];
  for (const s of p.strips) {
    if (want && !want.has(s.id)) continue;
    const src = store.source(s.sourceId);
    if (!src || s.end - s.start < 0.05) continue;
    const key = clipKey(s, src);
    if (p.clips[s.id]?.key === key) continue;
    jobs.push({ stripId: s.id, src: src.path, start: s.start, end: s.end, crop: s.crop, srcW: src.width, srcH: src.height, key });
  }
  if (!jobs.length) return;
  renderState.active = true;
  renderState.left = Math.max(renderState.left, jobs.length);
  notify();
  api.generateClips(p.id, jobs).catch((e) => toast(String(e), 'error'));
}

listen<ClipProgress>('clip-progress', ({ payload: d }) => {
  const p = store.p;
  if (!p || d.projectId !== p.id) return;
  if (d.state === 'running') {
    renderState.current = store.strip(d.stripId)?.label || 'clip';
  } else if (d.state === 'done') {
    const s = store.strip(d.stripId);
    const src = s && store.source(s.sourceId);
    if (s && src && clipKey(s, src) === d.key) {
      p.clips[s.id] = { key: d.key, path: d.path };
      store.touch();
      store.emit('clip');
    }
  } else {
    renderState.errors++;
    toast(`Render failed: ${d.error}`, 'error', 6000);
  }
  renderState.left = d.queued + (d.state === 'running' ? 1 : 0);
  renderState.active = renderState.left > 0;
  if (!renderState.active) renderState.current = '';
  notify();
});
