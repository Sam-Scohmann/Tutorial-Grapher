import { invoke, convertFileSrc } from '@tauri-apps/api/core';
import type { Crop, Project, ProjectSummary } from './types';

export interface Probe { path: string; name: string; duration: number; width: number; height: number; subs?: string[] }
export interface ScannedChapter { name: string; videos: Probe[]; images: Probe[]; docs: Probe[] }
export interface ClipJob {
  stripId: string;
  src: string;
  start: number;
  end: number;
  crop: Crop | null;
  srcW: number;
  srcH: number;
  key: string;
}
export interface ClipProgress {
  projectId: string;
  stripId: string;
  key: string;
  state: 'running' | 'done' | 'error';
  path: string;
  error: string;
  queued: number;
}

export const api = {
  listProjects: () => invoke<ProjectSummary[]>('list_projects'),
  loadProject: (id: string) => invoke<Project>('load_project', { id }),
  saveProject: (p: Project) => invoke<void>('save_project', { id: p.id, data: p }),
  deleteProject: (id: string) => invoke<void>('delete_project', { id }),
  scanPaths: (paths: string[]) => invoke<ScannedChapter[]>('scan_paths', { paths }),
  generateClips: (projectId: string, jobs: ClipJob[]) => invoke<void>('generate_clips', { projectId, jobs }),
  ffmpegInfo: () => invoke<string>('ffmpeg_info'),
  getSettings: () => invoke<{ renderDir: string | null; defaultRenderDir: string }>('get_settings'),
  setSettings: (renderDir: string | null) => invoke<void>('set_settings', { renderDir }),
  findSubtitles: (paths: string[]) => invoke<string[][]>('find_subtitles', { paths }),
  readSubtitle: (path: string) => invoke<string>('read_subtitle', { path }),
  makeProxy: (src: string, audio: boolean, reencode = false) =>
    invoke<{ path: string; kind: 'copy' | 'preview' | 'full' }>('make_proxy', { src, audio, reencode }),
  proxiesInfo: () => invoke<{ dir: string; bytes: number; count: number }>('proxies_info'),
  clearProxies: () => invoke<void>('clear_proxies'),
  extractStill: (projectId: string, src: string, time: number, crop: Crop | null, srcW: number, srcH: number) =>
    invoke<{ path: string; width: number; height: number }>('extract_still', { projectId, src, time, crop, srcW, srcH }),
  saveAsset: (projectId: string, bytes: Uint8Array, ext: string) =>
    invoke<string>('save_asset', bytes, { headers: { 'x-project': projectId, 'x-ext': ext } }),
};

const urlCache = new Map<string, string>();
export function fileUrl(path: string): string {
  let u = urlCache.get(path);
  if (!u) {
    u = convertFileSrc(path);
    urlCache.set(path, u);
  }
  return u;
}
