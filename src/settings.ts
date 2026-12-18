import { invoke } from '@tauri-apps/api/core';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { api } from './api';
import { subtitles } from './subs';
import { confirmBox, modal, toast } from './ui';
import { h } from './util';

interface S { renderDir: string | null; defaultRenderDir: string; libraryDir: string | null; defaultLibraryDir: string }

const size = (b: number) => (b > 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.round(b / 1e6)} MB`);

/** The Settings panel (gear icon, top right). `onLibraryMoved` reloads the shelf list. */
export async function openSettings(onLibraryMoved?: () => void) {
  let s: S;
  try { s = await invoke<S>('get_settings'); } catch (e) { toast(String(e), 'error'); return; }

  await modal((close) => {
    // ── library location ──
    const libPath = h('div', { class: 'set-path mono' });
    const libTag = h('span', { class: 'chip' });
    const libReset = h('button', { class: 'btn sm', onclick: () => moveLibrary(null) }, 'Reset to default');
    const showLib = () => {
      libPath.textContent = s.libraryDir ?? s.defaultLibraryDir;
      libTag.textContent = s.libraryDir ? 'custom' : 'default';
      libReset.disabled = !s.libraryDir;
    };
    const moveLibrary = async (dir: string | null) => {
      const move = await confirmBox(
        'Move your existing shelves too?',
        'Move: shelves, groups and playable copies go to the new location (recommended). Don’t move: the new location starts empty and your current shelves stay where they are.',
        'Move shelves', false,
      );
      try {
        toast(move ? 'Moving library…' : 'Switching library…');
        await invoke('set_library_dir', { dir, moveExisting: move });
        s = await invoke<S>('get_settings');
        showLib(); showRender();
        toast(dir ? 'Library location changed' : 'Library is back in the app data folder', 'ok');
        onLibraryMoved?.();
      } catch (e) { toast(String(e), 'error', 8000); }
    };
    const libChange = h('button', { class: 'btn sm pri', onclick: async () => {
      const r = await openDialog({ directory: true, defaultPath: s.libraryDir ?? undefined, title: 'Choose where to keep your library' });
      if (r && !Array.isArray(r)) moveLibrary(r);
    } }, 'Change…');

    // ── render location ──
    const path = h('div', { class: 'set-path mono' });
    const tag = h('span', { class: 'chip' });
    const reset = h('button', { class: 'btn sm', onclick: () => apply(null) }, 'Reset to default');
    const showRender = () => {
      path.textContent = s.renderDir ?? s.defaultRenderDir;
      tag.textContent = s.renderDir ? 'custom' : 'default';
      reset.disabled = !s.renderDir;
    };
    const apply = async (dir: string | null) => {
      try {
        await api.setSettings(dir);
        s.renderDir = dir;
        showRender();
        loadCopies();
        toast(dir ? 'New renders will be saved to the chosen folder' : 'Renders will be saved inside the library', 'ok');
      } catch (e) { toast(String(e), 'error', 6000); }
    };
    const change = h('button', { class: 'btn sm pri', onclick: async () => {
      const r = await openDialog({ directory: true, defaultPath: s.renderDir ?? undefined, title: 'Choose where to keep renders' });
      if (r && !Array.isArray(r)) apply(r);
    } }, 'Change…');

    // ── playable copies ──
    const copies = h('div', { class: 'set-help' }, 'Checking…');
    const clear = h('button', { class: 'btn sm', onclick: async () => {
      if (!(await confirmBox('Delete playable copies?', 'They are re-made automatically the next time a video needs one. Your originals are never touched.', 'Delete copies'))) return;
      try { await api.clearProxies(); toast('Playable copies deleted', 'ok'); } catch (e) { toast(String(e), 'error'); }
      loadCopies();
    } }, 'Delete copies');
    const loadCopies = () => api.proxiesInfo()
      .then((i) => { copies.textContent = i.count ? `${i.count} file${i.count > 1 ? 's' : ''} · ${size(i.bytes)} — in ${i.dir}` : 'None yet.'; clear.disabled = !i.count; })
      .catch(() => { copies.textContent = '—'; });

    const cc = h('input', { type: 'checkbox', checked: subtitles.on, onchange: () => subtitles.set(cc.checked) });
    const ff = h('div', { class: 'set-help mono' }, 'checking ffmpeg…');
    api.ffmpegInfo().then((i) => { ff.textContent = i; }).catch((e) => { ff.textContent = String(e); });
    showLib(); showRender(); loadCopies();

    return h('div', { class: 'modal settings' },
      h('div', { class: 'modal-title' }, 'Settings'),
      h('div', { class: 'set-sec' },
        h('div', { class: 'set-row' }, h('span', { class: 'lbl' }, 'Library location'), libTag),
        libPath,
        h('div', { class: 'set-help' }, 'Your shelves, groups and notes. Keep it outside the app folder (e.g. Documents or a synced drive) and it survives uninstalling and reinstalling.'),
        h('div', { class: 'set-row' }, libChange, libReset),
      ),
      h('div', { class: 'set-sec' },
        h('div', { class: 'set-row' }, h('span', { class: 'lbl' }, 'Render location'), tag),
        path,
        h('div', { class: 'set-help' }, 'Rendered clips, stills and playable copies, one folder per shelf. Changing it affects new renders; existing ones keep working where they are.'),
        h('div', { class: 'set-row' }, change, reset),
      ),
      h('div', { class: 'set-sec' },
        h('span', { class: 'lbl' }, 'Playable copies'),
        h('div', { class: 'set-help' }, 'Made automatically for videos the player can’t decode (unusual audio, damaged or uncommon video streams).'),
        copies,
        h('div', { class: 'set-row' }, clear),
      ),
      h('div', { class: 'set-sec' },
        h('label', { class: 'set-row check' }, cc, h('span', null, 'Show subtitles (.srt / .vtt next to the video)')),
      ),
      h('div', { class: 'set-sec' },
        h('span', { class: 'lbl' }, 'About'),
        h('div', { class: 'set-help' }, 'Tutorial Grapher 0.1.0'),
        ff,
      ),
      h('div', { class: 'modal-actions' }, h('button', { class: 'btn pri', onclick: () => close(null) }, 'Done')),
    );
  });
}
