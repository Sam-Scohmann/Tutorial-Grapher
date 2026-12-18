import { openEmojiPicker } from './emoji';
import { h } from './util';

document.execCommand('defaultParagraphSeparator', false, 'p');

type Getter = () => HTMLElement | null;

let savedRange: Range | null = null;

function rangeIn(body: HTMLElement): Range | null {
  const sel = getSelection();
  if (!sel || !sel.rangeCount) return null;
  const r = sel.getRangeAt(0);
  return body.contains(r.commonAncestorContainer) ? r : null;
}

function restore(body: HTMLElement) {
  body.focus();
  if (savedRange && body.contains(savedRange.commonAncestorContainer)) {
    const sel = getSelection()!;
    sel.removeAllRanges();
    sel.addRange(savedRange);
  }
}

/** The formatting toolbar (B I U · H1 H2 ¶ · emoji) acting on whichever body `getBody` returns. */
export function richToolbar(getBody: Getter): HTMLElement {
  const cmd = (fn: () => void) => (e: Event) => {
    e.preventDefault();
    const body = getBody();
    if (!body) return;
    if (!rangeIn(body)) restore(body);
    fn();
    body.dispatchEvent(new Event('input', { bubbles: true }));
    sync();
  };
  const block = (tag: string) => cmd(() => document.execCommand('formatBlock', false, `<${tag}>`));
  const btn = (label: string, cls: string, title: string, on: (e: Event) => void) =>
    h('button', { class: `tb ${cls}`, title, onmousedown: on }, label);

  const b = btn('B', 'b', 'Bold (Ctrl+B)', cmd(() => document.execCommand('bold')));
  const i = btn('I', 'i', 'Italic (Ctrl+I)', cmd(() => document.execCommand('italic')));
  const u = btn('U', 'u', 'Underline (Ctrl+U)', cmd(() => document.execCommand('underline')));
  const h1 = btn('H1', 'hx', 'Heading 1 (Ctrl+Alt+1)', block('h1'));
  const h2 = btn('H2', 'hx', 'Heading 2 (Ctrl+Alt+2)', block('h2'));
  const p = btn('¶', 'p', 'Body text (Ctrl+Alt+0)', block('p'));
  const emo = h('button', { class: 'tb emo', title: 'Emoji (Ctrl+.)' }, '☺');
  emo.addEventListener('mousedown', (e) => {
    e.preventDefault();
    const body = getBody();
    if (!body) return;
    savedRange = rangeIn(body)?.cloneRange() ?? null;
    openEmojiPicker(emo, (em) => insertText(body, em));
  });

  const bar = h('div', { class: 'rt-bar' }, b, i, u, h('span', { class: 'tb-sep' }), h1, h2, p, h('span', { class: 'tb-sep' }), emo);
  const sync = () => {
    const body = getBody();
    const inside = body && rangeIn(body);
    const block = inside ? String(document.queryCommandValue('formatBlock')).toLowerCase() : '';
    b.classList.toggle('on', !!inside && document.queryCommandState('bold'));
    i.classList.toggle('on', !!inside && document.queryCommandState('italic'));
    u.classList.toggle('on', !!inside && document.queryCommandState('underline'));
    h1.classList.toggle('on', block === 'h1');
    h2.classList.toggle('on', block === 'h2');
    p.classList.toggle('on', !!inside && block !== 'h1' && block !== 'h2');
  };
  document.addEventListener('selectionchange', sync);
  (bar as any).sync = sync;
  return bar;
}

function insertText(body: HTMLElement, text: string) {
  restore(body);
  document.execCommand('insertText', false, text);
  body.dispatchEvent(new Event('input', { bubbles: true }));
}

/** Turn `body` into a rich-text field. Returns a cleanup function. */
export function makeEditable(body: HTMLElement, onChange: (html: string) => void, toolbar?: HTMLElement): () => void {
  body.contentEditable = 'true';
  body.spellcheck = false;
  const onInput = () => onChange(clean(body.innerHTML));
  const onPaste = (e: ClipboardEvent) => {
    e.preventDefault();
    const t = e.clipboardData?.getData('text/plain') ?? '';
    document.execCommand('insertText', false, t);
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.ctrlKey && e.altKey && ['1', '2', '0'].includes(e.key)) {
      e.preventDefault();
      document.execCommand('formatBlock', false, e.key === '0' ? '<p>' : `<h${e.key}>`);
      onInput();
    } else if (e.ctrlKey && e.key === '.') {
      e.preventDefault();
      const emo = toolbar?.querySelector<HTMLElement>('.emo');
      if (emo) emo.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    }
    e.stopPropagation(); // keep canvas / editor shortcuts out of text editing
  };
  body.addEventListener('input', onInput);
  body.addEventListener('paste', onPaste);
  body.addEventListener('keydown', onKey);
  return () => {
    body.contentEditable = 'false';
    body.removeEventListener('input', onInput);
    body.removeEventListener('paste', onPaste);
    body.removeEventListener('keydown', onKey);
  };
}

function clean(html: string): string {
  const t = html.trim();
  return t === '<br>' || t === '<p><br></p>' ? '' : t;
}
