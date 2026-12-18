import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { api } from './api';
import { subtitles } from './subs';
import { modal, toast } from './ui';
import { h } from './util';

/** The Settings panel (gear icon, top right). */
export async function openSettings() {
  let s: { renderDir: string | null; defaultRenderDir: string };
  try { s = await api.getSettings(); } catch (e) { toast(String(e), 'error'); return; }

  await modal((close) => {
    const path = h('div', { class: 'set-path mono' });
    const tag = h('span', { class: 'chip' });
    const reset = h('button', { class: 'btn sm', onclick: () => apply(null) }, 'Reset to default');
    const show = () => {
      path.textContent = s.renderDir ?? s.defaultRenderDir;
      tag.textContent = s.renderDir ? 'custom' : 'default';
      reset.disabled = !s.renderDir;
    };
    const apply = async (dir: string | null) => {
      try {
        await api.setSettings(dir);
        s.renderDir = dir;
        show();
        toast(dir ? 'New renders will be saved to the chosen folder' : 'Renders will be saved in the app data folder', 'ok');
      } catch (e) { toast(String(e), 'error', 6000); }
    };
    const change = h('button', { class: 'btn sm pri', onclick: async () => {
      const r = await openDialog({ directory: true, defaultPath: s.renderDir ?? undefined, title: 'Choose where to keep renders' });
      if (r && !Array.isArray(r)) apply(r);
    } }, 'Change…');

    const cc = h('input', { type: 'checkbox', checked: subtitles.on, onchange: () => subtitles.set(cc.checked) });
    const ff = h('div', { class: 'set-help mono' }, 'checking ffmpeg…');
    api.ffmpegInfo().then((i) => { ff.textContent = i; }).catch((e) => { ff.textContent = String(e); });
    show();

    return h('div', { class: 'modal settings' },
      h('div', { class: 'modal-title' }, 'Settings'),
      h('div', { class: 'set-sec' },
        h('div', { class: 'set-row' }, h('span', { class: 'lbl' }, 'Render location'), tag),
        path,
        h('div', { class: 'set-help' }, 'Rendered clips and captured stills are saved here, one folder per shelf. Changing it affects new renders; existing ones stay where they are and keep working.'),
        h('div', { class: 'set-row' }, change, reset),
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
