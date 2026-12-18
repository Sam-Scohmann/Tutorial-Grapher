import emojilib from 'emojilib';
import { h, icon } from './util';

const ALL: [string, string[]][] = Object.entries(emojilib as Record<string, string[]>);

function recent(): string[] {
  try { return JSON.parse(localStorage.getItem('tg.recentEmoji') ?? '[]'); } catch { return []; }
}
function pushRecent(e: string) {
  try {
    const r = [e, ...recent().filter((x) => x !== e)].slice(0, 21);
    localStorage.setItem('tg.recentEmoji', JSON.stringify(r));
  } catch { /* storage unavailable */ }
}

export function searchEmoji(q: string, limit = 140): [string, string][] {
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) {
    const rec = recent().map((e) => [e, (emojilib as Record<string, string[]>)[e]?.[0] ?? ''] as [string, string]);
    const seen = new Set(rec.map((r) => r[0]));
    return [...rec, ...ALL.filter(([e]) => !seen.has(e)).map(([e, k]) => [e, k[0]] as [string, string])].slice(0, limit);
  }
  const scored: [number, string, string][] = [];
  for (const [e, keys] of ALL) {
    let score = 0;
    for (const t of terms) {
      let best = 0;
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        if (k === t) best = Math.max(best, i === 0 ? 6 : 4);
        else if (k.startsWith(t)) best = Math.max(best, i === 0 ? 4 : 3);
        else if (k.includes(t)) best = Math.max(best, 1);
      }
      if (!best) { score = 0; break; }
      score += best;
    }
    if (score) scored.push([score, e, keys[0]]);
  }
  scored.sort((a, b) => b[0] - a[0]);
  return scored.slice(0, limit).map(([, e, n]) => [e, n]);
}

let current: HTMLElement | null = null;

/** Floating searchable emoji picker anchored under `anchor`. */
export function openEmojiPicker(anchor: HTMLElement, onPick: (emoji: string) => void) {
  current?.remove();
  const input = h('input', { class: 'emoji-search', placeholder: 'Search emoji', spellcheck: false });
  const grid = h('div', { class: 'emoji-grid' });
  const name = h('div', { class: 'emoji-name' }, ' ');
  const pop = h('div', { class: 'emoji-pop' }, h('div', { class: 'emoji-field' }, icon('search', 13), input), grid, name);
  let items: [string, string][] = [];
  let active = 0;

  const render = () => {
    items = searchEmoji(input.value);
    active = 0;
    grid.replaceChildren(...items.map(([e, n], i) => h('button', {
      class: 'emoji' + (i === 0 ? ' on' : ''),
      title: n,
      onmouseenter: () => { name.textContent = `:${n}:`; },
      onclick: () => pick(e),
    }, e)));
    name.textContent = items[0] ? `:${items[0][1]}:` : 'No match';
  };
  const setActive = (i: number) => {
    const btns = grid.children;
    btns[active]?.classList.remove('on');
    active = Math.max(0, Math.min(items.length - 1, i));
    btns[active]?.classList.add('on');
    (btns[active] as HTMLElement | undefined)?.scrollIntoView({ block: 'nearest' });
    if (items[active]) name.textContent = `:${items[active][1]}:`;
  };
  const pick = (e: string) => {
    pushRecent(e);
    close();
    onPick(e);
  };
  const close = () => {
    pop.remove();
    if (current === pop) current = null;
    window.removeEventListener('pointerdown', outside, true);
  };
  const outside = (e: PointerEvent) => {
    if (!pop.contains(e.target as Node) && e.target !== anchor) close();
  };
  input.addEventListener('input', render);
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Escape') close();
    else if (e.key === 'Enter' && items[active]) { e.preventDefault(); pick(items[active][0]); }
    else if (e.key === 'ArrowRight') setActive(active + 1);
    else if (e.key === 'ArrowLeft') setActive(active - 1);
    else if (e.key === 'ArrowDown') { e.preventDefault(); setActive(active + 8); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive(active - 8); }
  });

  document.body.append(pop);
  const r = anchor.getBoundingClientRect();
  const pr = pop.getBoundingClientRect();
  let top = r.bottom + 6;
  if (top + pr.height > innerHeight - 8) top = r.top - pr.height - 6;
  pop.style.left = Math.max(8, Math.min(r.left, innerWidth - pr.width - 8)) + 'px';
  pop.style.top = Math.max(8, top) + 'px';
  current = pop;
  render();
  setTimeout(() => {
    input.focus();
    window.addEventListener('pointerdown', outside, true);
  });
}
