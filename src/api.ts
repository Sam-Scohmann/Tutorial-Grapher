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
  makeShelfThumbs: (id: string) => invoke<string[]>('make_shelf_thumbs', { id }),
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
  exportVideo: (a: { id: string; src: string; start: number; end: number; full: boolean; crop: Crop | null; srcW: number; srcH: number; srt: string | null; audio: boolean; dest: string }) =>
    invoke<void>('export_video', a),
  cancelExport: (id: string) => invoke<void>('cancel_export', { id }),
  copyFile: (src: string, dest: string) => invoke<void>('copy_file', { src, dest }),
  writeFile: (path: string, bytes: Uint8Array) => invoke<void>('write_file', bytes, { headers: { 'x-path': encodeURIComponent(path) } }),
  composeImage: (base: string, overlayPng: Uint8Array, dest: string) =>
    invoke<void>('compose_image', overlayPng, { headers: { 'x-base': encodeURIComponent(base), 'x-dest': encodeURIComponent(dest) } }),
  /** First free name in `dir`: `name`, else `stem 002.ext`…; `always` = number from 001 even when `name` is free. */
  freePath: (dir: string, name: string, always = false) => invoke<string>('free_path', { dir, name, always }),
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
