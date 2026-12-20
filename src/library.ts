import { invoke } from '@tauri-apps/api/core';
import { open as openDialog, save as saveDialog } from '@tauri-apps/plugin-dialog';
import { api, fileUrl } from './api';
import { newProject } from './store';
import { applyTheme, themePicker } from './theme';
import type { ProjectSummary, ShelfTheme } from './types';
import { confirmBox, contextMenu, promptBox, toast, type MenuItem } from './ui';
import { PALETTE, basename, h, icon, uid } from './util';

interface Group { id: string; name: string; color: string; collapsed?: boolean; shelves: string[] }
interface Layout { groups: Group[]; ungrouped: string[] }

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
  private groupsEl: HTMLElement;
  private layout: Layout = { groups: [], ungrouped: [] };
  private shelves = new Map<string, ProjectSummary>();

  constructor() {
    this.groupsEl = h('div', { class: 'lib-groups' });
    this.el = h('div', { class: 'library' },
      h('div', { class: 'lib-head' },
        h('div', { class: 'grow' },
          h('h1', null, 'Shelves'),
          h('div', { class: 'lib-sub' }, 'Drag shelves to reorder them or move them between groups.'),
        ),
        h('button', { class: 'btn', onclick: () => this.newGroup() }, icon('frame', 15), 'New group'),
        h('button', { class: 'btn', title: 'Import a .tgshelf file', onclick: () => this.importDialog() }, icon('enter', 15), 'Import'),
        h('button', { class: 'btn', onclick: () => this.fromFolder(undefined, 'docs') }, icon('book', 15), 'Add documents'),
        h('button', { class: 'btn pri', onclick: () => this.fromFolder() }, icon('folder', 15), 'Scan tutorial folder'),
      ),
      this.groupsEl,
      h('div', { class: 'lib-foot' }, h('span', { class: 'ok-dot' }), h('span', { class: 'ff-info' }, 'ffmpeg bundled'), h('div', { class: 'grow' }), h('span', null, 'Drop a folder or a .tgshelf file anywhere')),
    );
    api.ffmpegInfo()
      .then((i) => { this.el.querySelector('.ff-info')!.textContent = i.split(' — ')[0].replace(/ Copyright.*/, ''); })
      .catch(() => { this.el.querySelector('.ok-dot')?.classList.add('bad'); this.el.querySelector('.ff-info')!.textContent = 'ffmpeg not found'; });
  }

  async refresh() {
    let list: ProjectSummary[] = [];
    try { list = await api.listProjects(); } catch (e) { toast(String(e), 'error'); }
    try { this.layout = await invoke<Layout>('get_layout'); } catch { this.layout = { groups: [], ungrouped: [] }; }
    this.layout.groups ??= [];
    this.layout.ungrouped ??= [];
    this.shelves = new Map(list.map((p) => [p.id, p]));
    // drop deleted shelves; new shelves go first in "Ungrouped" (newest first, as listed)
    const placed = new Set<string>();
    for (const g of this.layout.groups) { g.shelves = g.shelves.filter((id) => this.shelves.has(id) && !placed.has(id) && placed.add(id)); }
    this.layout.ungrouped = this.layout.ungrouped.filter((id) => this.shelves.has(id) && !placed.has(id) && placed.add(id));
    const fresh = list.filter((p) => !placed.has(p.id)).map((p) => p.id);
    this.layout.ungrouped.unshift(...fresh);
    this.render();
  }

  private persist() {
    invoke('set_layout', { layout: this.layout }).catch((e) => toast(String(e), 'error'));
  }

  private render() {
    const kids: HTMLElement[] = [];
    for (const g of this.layout.groups) kids.push(this.groupEl(g));
    kids.push(this.groupEl(null));
    this.groupsEl.replaceChildren(...kids);
  }

  private groupEl(g: Group | null): HTMLElement {
    const ids = g ? g.shelves : this.layout.ungrouped;
    const grid = h('div', { class: 'shelf-grid', dataset: { group: g?.id ?? '' } }, ...ids.map((id) => this.card(this.shelves.get(id)!)));
    if (!g) {
      grid.append(h('button', { class: 'shelf new', onclick: () => this.fromFolder() },
        h('div', { class: 'new-inner' }, icon('folder', 22, 1.3), h('div', null, 'Scan a folder of videos or documents'),
          h('button', { class: 'link-btn', onclick: (e: MouseEvent) => { e.stopPropagation(); this.empty(); } }, 'or start an empty shelf'))));
    } else if (!ids.length) grid.classList.add('drop-empty');
    const el = h('div', { class: 'lib-group' + (g ? '' : ' ungrouped') + (g?.collapsed ? ' collapsed' : ''), dataset: { group: g?.id ?? '' } });
    const showHead = !!g || this.layout.groups.length > 0;
    if (showHead) {
      const head = h('div', { class: 'group-head' },
        g ? h('span', { class: 'group-grip', title: 'Drag to reorder groups' }, '⋮⋮') : h('span', { class: 'group-grip', style: { visibility: 'hidden' } }, '⋮⋮'),
        h('button', { class: 'group-caret', title: 'Collapse', onclick: () => { if (g) { g.collapsed = !g.collapsed; this.persist(); this.render(); } else el.classList.toggle('collapsed'); } }, icon('chevron', 12, 1.8)),
        g ? h('button', { class: 'group-dot', style: { background: g.color }, title: 'Colour', onclick: (e: MouseEvent) => this.colourMenu(g, e) }) : null,
        h('span', { class: 'group-name', title: g ? 'Double-click to rename' : '' }, g ? g.name : 'Ungrouped'),
        h('span', { class: 'chip' }, `${ids.length} ${ids.length === 1 ? 'shelf' : 'shelves'}`),
        h('div', { class: 'group-line' }),
        g ? h('button', { class: 'ib sm', title: 'Group options', onclick: (e: MouseEvent) => this.groupMenu(g, e.clientX, e.clientY) }, icon('dots', 15)) : null,
      );
      if (g) {
        head.querySelector('.group-name')!.addEventListener('dblclick', () => this.renameGroup(g));
        head.querySelector('.group-grip')!.addEventListener('pointerdown', (e) => this.dragGroup(e as PointerEvent, g, el));
      }
      el.append(head);
    }
    el.append(grid);
    return el;
  }

  private card(p: ProjectSummary): HTMLElement {
    const docs = p.kind === 'docs';
    let visual: HTMLElement;
    if (docs) {
      const covers = (p.previews ?? []).slice(0, 3);
      const pos = covers.length === 1 ? [84] : covers.length === 2 ? [56, 112] : [36, 84, 132];
      const rot = covers.length === 3 ? [-8, 0, 8] : covers.length === 2 ? [-5, 5] : [0];
      visual = h('div', { class: 'shelf-cover' }, ...covers.map((c, i) => h('img', {
        src: fileUrl(c), alt: '', draggable: false,
        style: { left: pos[i] + 'px', transform: `rotate(${rot[i]}deg)`, zIndex: i === 1 ? '2' : '1' },
      })));
    } else {
      visual = h('div', { class: 'mosaic' }, ...this.tiles(p.previews ?? []));
      if (p.thumbsStale) this.refreshThumbs(p);
    }
    const meta = docs
      ? `${p.docs ?? 0} document${p.docs === 1 ? '' : 's'}`
      : [`${p.sources} video${p.sources === 1 ? '' : 's'}`, p.strips ? `${p.strips} clips` : 'no clips yet', p.docs ? `${p.docs} docs` : ''].filter(Boolean).join(' · ');
    const el = h('div', { class: 'shelf', dataset: { id: p.id } },
      visual,
      h('div', { class: 'shelf-accent' }),
      h('div', { class: 'shelf-meta' },
        h('div', { class: 'shelf-row' },
          h('span', { class: `badge ${docs ? 'docs' : 'video'}` }, docs ? 'DOCS' : 'VIDEO'),
          h('div', { class: 'shelf-name' }, p.name),
          h('button', { class: 'ib sm', title: 'More', onclick: (e: MouseEvent) => { e.stopPropagation(); this.menu(p, e.clientX, e.clientY); } }, icon('dots', 15))),
        h('div', { class: 'dim' }, meta),
        h('div', null, h('span', { class: 'chip' }, `edited ${ago(p.modified)}`)),
      ),
    );
    this.themeCard(el, p.theme);
    el.addEventListener('contextmenu', (e) => { e.preventDefault(); this.menu(p, e.clientX, e.clientY); });
    el.addEventListener('pointerdown', (e) => this.dragShelf(e, p, el));
    return el;
  }

  /** Cached stills for a video shelf's mosaic. */
  private tiles(paths: string[]): HTMLElement[] {
    return [0, 1, 2, 3].map((i) => h('div', { class: 'tile' },
      paths[i] ? h('img', { src: fileUrl(paths[i]), alt: '', draggable: false }) : null));
  }

  /** The shelf's videos changed: make new stills in the background, keep the old ones until they've loaded. */
  private refreshThumbs(p: ProjectSummary) {
    if (this.thumbJobs.has(p.id)) return;
    this.thumbJobs.add(p.id);
    this.thumbQueue = this.thumbQueue.then(async () => {
      try {
        const paths = await api.makeShelfThumbs(p.id);
        await Promise.all(paths.map((f) => { const img = new Image(); img.src = fileUrl(f); return img.decode().catch(() => {}); }));
        const cur = this.shelves.get(p.id);
        if (cur) { cur.previews = paths; cur.thumbsStale = false; }
        this.groupsEl.querySelector(`.shelf[data-id="${p.id}"] .mosaic`)?.replaceChildren(...this.tiles(paths));
      } catch (e) {
        console.warn('shelf thumbnails failed', p.id, e);
      } finally {
        this.thumbJobs.delete(p.id);
      }
    });
  }
  private thumbJobs = new Set<string>();
  private thumbQueue: Promise<void> = Promise.resolve();

  // ───────────────────────── drag & drop ─────────────────────────

  private dragShelf(e: PointerEvent, p: ProjectSummary, card: HTMLElement) {
    if (e.button !== 0 || (e.target as HTMLElement).closest('button')) return;
    const sx = e.clientX, sy = e.clientY;
    let ghost: HTMLElement | null = null;
    let line: HTMLElement | null = null;
    let hint: HTMLElement | null = null;
    let target: { group: string; index: number } | null = null;
    const r0 = card.getBoundingClientRect();
    const mv = (ev: PointerEvent) => {
      if (!ghost) {
        if (Math.hypot(ev.clientX - sx, ev.clientY - sy) < 6) return;
        ghost = card.cloneNode(true) as HTMLElement;
        ghost.classList.add('shelf-ghost');
        ghost.style.width = r0.width + 'px';
        document.body.append(ghost);
        card.classList.add('dragging');
        line = h('div', { class: 'drop-line' });
        hint = h('div', { class: 'drop-hint' });
        document.body.append(hint);
      }
      ghost.style.left = ev.clientX - (sx - r0.left) + 'px';
      ghost.style.top = ev.clientY - (sy - r0.top) + 'px';
      target = this.slotAt(ev.clientX, ev.clientY, p.id);
      this.groupsEl.querySelectorAll('.lib-group.drop-target').forEach((g) => g.classList.remove('drop-target'));
      if (!target) { line!.remove(); hint!.style.display = 'none'; return; }
      const gEl = this.groupsEl.querySelector<HTMLElement>(`.lib-group[data-group="${target.group}"]`)!;
      gEl.classList.add('drop-target');
      this.placeLine(line!, gEl, target.index, p.id);
      const from = this.groupOf(p.id);
      const name = target.group ? this.layout.groups.find((g) => g.id === target!.group)?.name : 'Ungrouped';
      hint!.style.display = from === target.group ? 'none' : '';
      hint!.textContent = `Move to ${name}`;
      hint!.style.left = ev.clientX + 16 + 'px';
      hint!.style.top = ev.clientY + 14 + 'px';
    };
    const up = () => {
      window.removeEventListener('pointermove', mv);
      window.removeEventListener('pointerup', up);
      if (!ghost) { this.onOpen(p.id); return; }
      ghost.remove(); line?.remove(); hint?.remove();
      card.classList.remove('dragging');
      if (target) this.moveShelf(p.id, target.group, target.index);
      else this.render();
    };
    window.addEventListener('pointermove', mv);
    window.addEventListener('pointerup', up);
  }

  private groupOf(id: string): string {
    return this.layout.groups.find((g) => g.shelves.includes(id))?.id ?? '';
  }

  /** Which group and position the pointer is over (cards are in reading order). */
  private slotAt(x: number, y: number, dragId: string): { group: string; index: number } | null {
    const gEl = (document.elementFromPoint(x, y) as HTMLElement | null)?.closest<HTMLElement>('.lib-group');
    if (!gEl) return null;
    const group = gEl.dataset.group ?? '';
    const cards = [...gEl.querySelectorAll<HTMLElement>('.shelf[data-id]')].filter((c) => c.dataset.id !== dragId);
    let index = cards.length;
    for (let i = 0; i < cards.length; i++) {
      const r = cards[i].getBoundingClientRect();
      if (y < r.top || (y <= r.bottom && x < r.left + r.width / 2)) { index = i; break; }
    }
    return { group, index };
  }

  private placeLine(line: HTMLElement, gEl: HTMLElement, index: number, dragId: string) {
    const cards = [...gEl.querySelectorAll<HTMLElement>('.shelf[data-id]')].filter((c) => c.dataset.id !== dragId);
    const grid = gEl.querySelector<HTMLElement>('.shelf-grid')!;
    const gr = grid.getBoundingClientRect();
    let x: number, top: number, hgt: number;
    if (!cards.length) { x = gr.left + 4; top = gr.top; hgt = Math.max(90, gr.height); }
    else if (index < cards.length) { const r = cards[index].getBoundingClientRect(); x = r.left - 11; top = r.top; hgt = r.height; }
    else { const r = cards[cards.length - 1].getBoundingClientRect(); x = r.right + 8; top = r.top; hgt = r.height; }
    Object.assign(line.style, { position: 'fixed', left: x + 'px', top: top + 'px', height: hgt + 'px' });
    if (!line.isConnected) document.body.append(line);
  }

  private moveShelf(id: string, group: string, index: number) {
    for (const g of this.layout.groups) g.shelves = g.shelves.filter((s) => s !== id);
    this.layout.ungrouped = this.layout.ungrouped.filter((s) => s !== id);
    const list = group ? this.layout.groups.find((g) => g.id === group)!.shelves : this.layout.ungrouped;
    list.splice(Math.min(index, list.length), 0, id);
    this.persist();
    this.render();
  }

  private dragGroup(e: PointerEvent, g: Group, el: HTMLElement) {
    e.preventDefault();
    const line = h('div', { class: 'drop-line', style: { height: '3px', width: '0' } });
    let to = this.layout.groups.indexOf(g);
    el.style.opacity = '.4';
    const mv = (ev: PointerEvent) => {
      const els = [...this.groupsEl.querySelectorAll<HTMLElement>('.lib-group:not(.ungrouped)')];
      to = els.length;
      for (let i = 0; i < els.length; i++) {
        const r = els[i].getBoundingClientRect();
        if (ev.clientY < r.top + r.height / 2) { to = i; break; }
      }
      const ref = els[to]?.getBoundingClientRect() ?? els[els.length - 1].getBoundingClientRect();
      const y = els[to] ? ref.top - 13 : ref.bottom + 11;
      Object.assign(line.style, { position: 'fixed', left: ref.left + 'px', top: y + 'px', width: ref.width + 'px' });
      if (!line.isConnected) document.body.append(line);
    };
    const up = () => {
      window.removeEventListener('pointermove', mv);
      window.removeEventListener('pointerup', up);
      line.remove();
      el.style.opacity = '';
      const from = this.layout.groups.indexOf(g);
      this.layout.groups.splice(from, 1);
      this.layout.groups.splice(to > from ? to - 1 : to, 0, g);
      this.persist();
      this.render();
    };
    window.addEventListener('pointermove', mv);
    window.addEventListener('pointerup', up);
  }

  // ───────────────────────── groups ─────────────────────────

  private async newGroup(withShelf?: string) {
    const name = await promptBox('New group', 'New group', 'Create');
    if (!name) return;
    const g: Group = { id: uid(), name, color: PALETTE[this.layout.groups.length % (PALETTE.length - 1)], shelves: [] };
    this.layout.groups.push(g);
    if (withShelf) this.moveShelf(withShelf, g.id, 0);
    else { this.persist(); this.render(); }
  }

  private async renameGroup(g: Group) {
    const name = await promptBox('Rename group', g.name, 'Rename');
    if (!name) return;
    g.name = name;
    this.persist();
    this.render();
  }

  private colourMenu(g: Group, e: MouseEvent) {
    contextMenu(e.clientX, e.clientY, [{ swatches: true, current: g.color, pick: (c) => { g.color = c; this.persist(); this.render(); } }]);
  }

  private groupMenu(g: Group, x: number, y: number) {
    contextMenu(x, y, [
      { label: 'Rename', icon: 'edit', act: () => this.renameGroup(g) },
      { swatches: true, current: g.color, pick: (c) => { g.color = c; this.persist(); this.render(); } },
      '-',
      { label: 'Delete group (keep shelves)', icon: 'trash', danger: true, act: () => {
        this.layout.groups = this.layout.groups.filter((x) => x !== g);
        this.layout.ungrouped.unshift(...g.shelves);
        this.persist();
        this.render();
      } },
    ]);
  }

  // ───────────────────────── shelves ─────────────────────────

  private menu(p: ProjectSummary, x: number, y: number) {
    const cur = this.groupOf(p.id);
    const moves: MenuItem[] = this.layout.groups.filter((g) => g.id !== cur).map((g) => ({ label: `Move to ${g.name}`, act: () => this.moveShelf(p.id, g.id, 0) }));
    if (cur) moves.push({ label: 'Move out of group', act: () => this.moveShelf(p.id, '', 0) });
    moves.push({ label: 'Move to a new group…', icon: 'frame', act: () => this.newGroup(p.id) });
    contextMenu(x, y, [
      { label: 'Open', icon: 'enter', act: () => this.onOpen(p.id) },
      { label: 'Rename', icon: 'edit', act: () => this.rename(p) },
      { label: 'Canvas theme…', icon: 'opacity', act: () => this.pickTheme(p) },
      '-',
      ...moves,
      '-',
      { label: 'Export shelf…', icon: 'film', act: () => this.exportShelf(p) },
      { label: 'Delete shelf', icon: 'trash', danger: true, act: () => this.remove(p) },
    ]);
  }

  private themeCard(el: HTMLElement, t: ShelfTheme | undefined) {
    el.classList.toggle('themed', !!t);
    applyTheme(el, t);
  }

  /** Change a shelf's canvas theme from its card: preview live, save when the picker closes. */
  private pickTheme(s: ProjectSummary) {
    const card = this.groupsEl.querySelector<HTMLElement>(`.shelf[data-id="${s.id}"]`);
    if (!card) return;
    const before = s.theme;
    themePicker(card.querySelector<HTMLElement>('.shelf-meta') ?? card, s.theme, (t) => {
      s.theme = t;
      this.themeCard(card, t);
    }, async () => {
      if (s.theme === before) return;
      try {
        const p = await api.loadProject(s.id);
        p.theme = s.theme;
        if (!p.theme) delete p.theme;
        await api.saveProject(p);
      } catch (e) {
        toast(`Could not save the theme: ${e}`, 'error');
      }
    });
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
    if (!(await confirmBox(`Delete “${s.name}”?`, 'The shelf, its markers, notes and rendered clips are removed. Your original videos and documents are not touched.'))) return;
    await api.deleteProject(s.id);
    this.refresh();
  }

  private async exportShelf(s: ProjectSummary) {
    const dest = await saveDialog({ defaultPath: `${s.name.replace(/[\\/:*?"<>|]/g, '_')}.tgshelf`, filters: [{ name: 'Tutorial Grapher shelf', extensions: ['tgshelf'] }] });
    if (!dest) return;
    toast('Exporting…');
    try {
      await invoke('export_shelf', { id: s.id, dest });
      toast(`Exported “${s.name}”`, 'ok');
    } catch (e) { toast(`Export failed: ${e}`, 'error', 6000); }
  }

  private async importDialog() {
    const r = await openDialog({ multiple: true, filters: [{ name: 'Tutorial Grapher shelf', extensions: ['tgshelf'] }] });
    const files = !r ? [] : Array.isArray(r) ? r : [r];
    for (const f of files) await this.importFile(f);
  }

  /** Import a .tgshelf (from the button or a drop). */
  async importFile(path: string) {
    try {
      await invoke<string>('import_shelf', { src: path });
      toast(`Imported ${basename(path)}`, 'ok');
    } catch (e) { toast(`Import failed: ${e}`, 'error', 6000); }
    this.refresh();
  }

  async fromFolder(dir?: string, kind?: 'docs') {
    if (!dir) {
      const r = await openDialog({ directory: true, title: kind === 'docs' ? 'Choose a folder of PDFs, EPUBs or CBZs' : undefined });
      if (!r || Array.isArray(r)) return;
      dir = r;
    }
    const p = newProject(basename(dir));
    if (kind) p.kind = kind;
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
