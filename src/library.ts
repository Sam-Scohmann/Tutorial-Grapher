import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { api, fileUrl } from './api';
import { newProject } from './store';
import type { ProjectSummary } from './types';
import { confirmBox, contextMenu, promptBox, toast } from './ui';
import { basename, h, icon } from './util';

function ago(ms: number): string {
  const s = (Date.now() - ms) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 172800) return 'yesterday';
  return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: '2-digit' });
}

export class LibraryView {
  el: HTMLElement;
  /** Open a shelf; `importPaths` are scanned onto its canvas right after opening. */
  onOpen: (id: string, importPaths?: string[]) => void = () => {};
  private grid: HTMLElement;

  constructor() {
    this.grid = h('div', { class: 'shelf-grid' });
    this.el = h('div', { class: 'library' },
      h('div', { class: 'lib-head' },
        h('div', { class: 'grow' },
          h('h1', null, 'Shelves'),
          h('div', { class: 'lib-sub' }, 'Each shelf is one tutorial turned into a playable graph.'),
        ),
        h('button', { class: 'btn', onclick: () => this.fromFolder() }, icon('folder', 15), 'Scan tutorial folder'),
        h('button', { class: 'btn pri', onclick: () => this.empty() }, icon('plus', 14, 1.8), 'Empty shelf'),
      ),
      this.grid,
      h('div', { class: 'lib-foot' }, h('span', { class: 'ok-dot' }), h('span', { class: 'ff-info' }, 'ffmpeg bundled'), h('div', { class: 'grow' }), h('span', null, 'Drop a folder anywhere to create a shelf')),
    );
    api.ffmpegInfo()
      .then((i) => { this.el.querySelector('.ff-info')!.textContent = i.split(' — ')[0].replace(/ Copyright.*/, ''); })
      .catch(() => { this.el.querySelector('.ok-dot')?.classList.add('bad'); this.el.querySelector('.ff-info')!.textContent = 'ffmpeg not found'; });
  }

  async refresh() {
    let list: ProjectSummary[] = [];
    try { list = await api.listProjects(); } catch (e) { toast(String(e), 'error'); }
    this.grid.replaceChildren(
      ...list.map((p) => this.card(p)),
      h('button', { class: 'shelf new', onclick: () => this.fromFolder() },
        h('div', { class: 'new-inner' }, icon('folder', 22, 1.3), h('div', null, 'Scan a tutorial folder'), h('div', { class: 'dim' }, 'Chapters become frames, videos become nodes')),
      ),
    );
  }

  private card(p: ProjectSummary): HTMLElement {
    const tiles = [0, 1, 2, 3].map((i) => {
      const path = p.previews?.[i];
      if (!path) return h('div', { class: 'tile' });
      const v = h('video', { muted: true, preload: 'metadata', src: fileUrl(path) + '#t=6' });
      v.muted = true;
      return h('div', { class: 'tile' }, v);
    });
    const meta = [`${p.sources} video${p.sources === 1 ? '' : 's'}`, p.strips ? `${p.strips} clips` : 'no clips yet'].join(' · ');
    const el = h('div', { class: 'shelf', onclick: () => this.onOpen(p.id) },
      h('div', { class: 'mosaic' }, ...tiles),
      h('div', { class: 'shelf-meta' },
        h('div', { class: 'shelf-row' }, h('div', { class: 'shelf-name' }, p.name),
          h('button', { class: 'ib sm', title: 'More', onclick: (e: MouseEvent) => { e.stopPropagation(); this.menu(p, e.clientX, e.clientY); } }, icon('dots', 15))),
        h('div', { class: 'dim' }, meta),
        h('div', null, h('span', { class: 'chip' }, `edited ${ago(p.modified)}`)),
      ),
    );
    el.addEventListener('contextmenu', (e) => { e.preventDefault(); this.menu(p, e.clientX, e.clientY); });
    return el;
  }

  private menu(p: ProjectSummary, x: number, y: number) {
    contextMenu(x, y, [
      { label: 'Open', icon: 'enter', act: () => this.onOpen(p.id) },
      { label: 'Rename', icon: 'edit', act: () => this.rename(p) },
      '-',
      { label: 'Delete shelf', icon: 'trash', danger: true, act: () => this.remove(p) },
    ]);
  }

  private async rename(s: ProjectSummary) {
    const name = await promptBox('Rename shelf', s.name, 'Rename');
    if (!name) return;
    const p = await api.loadProject(s.id);
    p.name = name;
    await api.saveProject(p);
    this.refresh();
  }

  private async remove(s: ProjectSummary) {
    if (!(await confirmBox(`Delete “${s.name}”?`, 'The shelf, its markers, notes and rendered clips are removed. Your original videos are not touched.'))) return;
    await api.deleteProject(s.id);
    this.refresh();
  }

  async fromFolder(dir?: string) {
    if (!dir) {
      const r = await openDialog({ directory: true });
      if (!r || Array.isArray(r)) return;
      dir = r;
    }
    const p = newProject(basename(dir));
    await api.saveProject(p);
    this.onOpen(p.id, [dir]);
  }

  private async empty() {
    const name = await promptBox('New shelf', 'Untitled shelf', 'Create');
    if (!name) return;
    const p = newProject(name);
    await api.saveProject(p);
    this.onOpen(p.id);
  }
}
