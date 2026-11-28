import { useEffect, useRef, useState } from 'react';
import { Bold, ChevronDown, CircleHelp, Italic, List, ListOrdered, Loader2, Paperclip, Plus, Type } from 'lucide-react';

/*
 * Trello-style comment composer: a collapsed "Write a comment…" box that opens into a small editor with a formatting toolbar
 * (text style, bold, italic, lists, more, attach, help) and Save / Cancel. It writes Markdown, the same format Trello stores
 * comments in, so formatted comments look the same here and on the Trello card.
 * Only the comment box in the task panel uses it.
 */

const CE_CSS = `
.ce-box { border: 1px solid var(--border-strong); border-radius: 10px; background: var(--surface-solid); overflow: visible; transition: border-color .15s, box-shadow .15s; }
.ce-box:focus-within { border-color: var(--primary); box-shadow: 0 0 0 3px color-mix(in srgb, var(--primary) 18%, transparent); }
.ce-collapsed { width: 100%; text-align: left; padding: 11px 14px; font: inherit; font-size: 13.5px; color: var(--text-3); background: var(--surface-solid); border: 1px solid var(--border-strong); border-radius: 10px; cursor: text; }
.ce-collapsed:hover { border-color: var(--primary); }
.ce-bar { display: flex; align-items: center; gap: 2px; padding: 5px 6px; border-bottom: 1px solid var(--border); flex-wrap: wrap; }
.ce-sep { width: 1px; height: 18px; background: var(--border-strong); margin: 0 4px; }
.ce-btn { display: inline-flex; align-items: center; gap: 2px; height: 28px; min-width: 28px; padding: 0 6px; border: 0; border-radius: 6px; background: transparent; color: var(--text-2); cursor: pointer; font: inherit; font-size: 13px; }
.ce-btn:hover:not(:disabled), .ce-btn.on { background: var(--surface-2); color: var(--text); }
.ce-btn:disabled { opacity: .45; cursor: not-allowed; }
.ce-btn:focus-visible { outline: 2px solid var(--primary); outline-offset: 1px; }
.ce-grow { flex: 1; }
.ce-menu-wrap { position: relative; }
.ce-menu { position: absolute; top: calc(100% + 4px); left: 0; z-index: 30; min-width: 190px; padding: 4px; border: 1px solid var(--border-strong); border-radius: 10px; background: var(--surface-solid); box-shadow: var(--shadow); }
.ce-menu.right { left: auto; right: 0; }
.ce-item { display: flex; align-items: center; justify-content: space-between; gap: 12px; width: 100%; padding: 7px 10px; border: 0; border-radius: 6px; background: transparent; color: var(--text); font: inherit; font-size: 13px; text-align: left; cursor: pointer; }
.ce-item:hover, .ce-item:focus-visible { background: var(--surface-2); outline: none; }
.ce-item kbd, .ce-help kbd { font: 11px ui-monospace, SFMono-Regular, Menlo, monospace; color: var(--text-3); }
.ce-help { width: 250px; padding: 10px 12px; font-size: 12.5px; color: var(--text-2); }
.ce-help b { display: block; color: var(--text); margin-bottom: 6px; }
.ce-help div { display: flex; justify-content: space-between; gap: 10px; padding: 3px 0; }
.ce-area { display: block; width: 100%; min-height: 84px; max-height: 300px; padding: 10px 12px; border: 0; outline: none; resize: vertical; background: transparent; color: var(--text); font: inherit; font-size: 13.5px; line-height: 1.5; }
.ce-area::placeholder { color: var(--text-3); }
.ce-foot { display: flex; align-items: center; gap: 8px; margin-top: 8px; }
`;

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || '');
const MOD = isMac ? '⌘' : 'Ctrl';

const HEADINGS = [
  ['Normal text', ''],
  ['Heading 1', '# '],
  ['Heading 2', '## '],
  ['Heading 3', '### '],
];

/** A small dropdown menu next to a toolbar button; closes on outside click or Escape. */
function Menu({ label, title, children, right, disabled }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const off = (e) => { if (!ref.current?.contains(e.target)) setOpen(false); };
    const esc = (e) => { if (e.key === 'Escape') { e.stopPropagation(); setOpen(false); } };
    document.addEventListener('mousedown', off);
    document.addEventListener('keydown', esc, true);
    return () => { document.removeEventListener('mousedown', off); document.removeEventListener('keydown', esc, true); };
  }, [open]);
  return (
    <span className="ce-menu-wrap" ref={ref}>
      <button type="button" className={`ce-btn ${open ? 'on' : ''}`} title={title} aria-label={title} aria-haspopup="menu" aria-expanded={open} disabled={disabled}
        onMouseDown={(e) => e.preventDefault()} onClick={() => setOpen((v) => !v)}>
        {label}
      </button>
      {open && <div className={`ce-menu ${right ? 'right' : ''}`} role="menu" onClick={() => setOpen(false)}>{children}</div>}
    </span>
  );
}

const Item = ({ onPick, children, kbd }) => (
  <button type="button" role="menuitem" className="ce-item" onMouseDown={(e) => e.preventDefault()} onClick={onPick}>
    <span>{children}</span>{kbd && <kbd>{kbd}</kbd>}
  </button>
);

/**
 * value / onChange: the Markdown text. onSave: post it. onPaste: passed to the text area (file paste).
 * hasAttachment: a file is staged, so Save is allowed without text. attach: { onPick, busy } shows the paperclip, or null.
 * note: small line shown above the box (e.g. "Internal: this comment stays in Chronos.").
 */
export default function CommentEditor({ value, onChange, onSave, onCancel, onPaste, busy, hasAttachment, attach, note, children }) {
  const [open, setOpen] = useState(false);
  const area = useRef(null);
  const fileInput = useRef(null);
  const expanded = open || !!value || hasAttachment;
  const canSave = !busy && (!!value.trim() || hasAttachment);

  useEffect(() => { if (open) area.current?.focus(); }, [open]);

  // Replace text[start, end) with `text` and select [selStart, selEnd) afterwards. Goes through the browser's insertText so Ctrl+Z still works.
  const replace = (start, end, text, selStart, selEnd) => {
    const el = area.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(start, end);
    let ok = false;
    try { ok = document.execCommand('insertText', false, text); } catch { ok = false; }
    if (!ok) onChange(el.value.slice(0, start) + text + el.value.slice(end));
    const s = selStart ?? start + text.length;
    const e = selEnd ?? s;
    requestAnimationFrame(() => { el.focus(); el.setSelectionRange(s, e); });
  };

  // **bold**, _italic_, ~~strike~~, `code`: wraps the selection (or a placeholder), or unwraps it when it is already wrapped.
  const wrap = (mark, placeholder) => {
    const el = area.current;
    if (!el) return;
    const v = el.value;
    const { selectionStart: s, selectionEnd: e } = el;
    const sel = v.slice(s, e);
    if (sel.startsWith(mark) && sel.endsWith(mark) && sel.length >= mark.length * 2) {
      const inner = sel.slice(mark.length, sel.length - mark.length);
      return replace(s, e, inner, s, s + inner.length);
    }
    if (v.slice(s - mark.length, s) === mark && v.slice(e, e + mark.length) === mark) {
      return replace(s - mark.length, e + mark.length, sel, s - mark.length, e - mark.length);
    }
    const inner = sel || placeholder;
    replace(s, e, `${mark}${inner}${mark}`, s + mark.length, s + mark.length + inner.length);
  };

  // Changes the start of every selected line. make(line, index) returns the new line.
  const lines = (make) => {
    const el = area.current;
    if (!el) return;
    const v = el.value;
    const from = v.lastIndexOf('\n', el.selectionStart - 1) + 1;
    let to = v.indexOf('\n', el.selectionEnd);
    if (to === -1) to = v.length;
    const next = v.slice(from, to).split('\n').map(make).join('\n');
    replace(from, to, next, from, from + next.length);
  };
  const BULLET = /^\s*[-*+]\s+/;
  const NUMBER = /^\s*\d+[.)]\s+/;
  const HEADING = /^#{1,6}\s+/;
  const strip = (l) => l.replace(BULLET, '').replace(NUMBER, '').replace(/^>\s?/, '');
  const heading = (prefix) => lines((l) => prefix + l.replace(HEADING, ''));
  const bullets = () => {
    const el = area.current;
    const sel = el.value.slice(el.value.lastIndexOf('\n', el.selectionStart - 1) + 1, el.selectionEnd);
    const all = sel.split('\n').every((l) => BULLET.test(l));
    lines((l) => (all ? l.replace(BULLET, '') : `- ${strip(l)}`));
  };
  const numbers = () => {
    const el = area.current;
    const sel = el.value.slice(el.value.lastIndexOf('\n', el.selectionStart - 1) + 1, el.selectionEnd);
    const all = sel.split('\n').every((l) => NUMBER.test(l));
    lines((l, i) => (all ? l.replace(NUMBER, '') : `${i + 1}. ${strip(l)}`));
  };
  const quote = () => lines((l) => (l.startsWith('>') ? l.replace(/^>\s?/, '') : `> ${l}`));
  const codeBlock = () => {
    const el = area.current;
    const { selectionStart: s, selectionEnd: e } = el;
    const sel = el.value.slice(s, e) || 'code';
    const before = s > 0 && el.value[s - 1] !== '\n' ? '\n' : '';
    replace(s, e, `${before}\`\`\`\n${sel}\n\`\`\`\n`, s + before.length + 4, s + before.length + 4 + sel.length);
  };
  const link = () => {
    const el = area.current;
    const { selectionStart: s, selectionEnd: e } = el;
    const sel = el.value.slice(s, e);
    if (/^https?:\/\/\S+$/.test(sel)) return replace(s, e, `[link text](${sel})`, s + 1, s + 10);
    const label = sel || 'link text';
    replace(s, e, `[${label}](https://)`, s + label.length + 3, s + label.length + 11);
  };
  const divider = () => {
    const el = area.current;
    const s = el.selectionStart;
    const before = s > 0 && el.value[s - 1] !== '\n' ? '\n' : '';
    replace(s, el.selectionEnd, `${before}\n---\n`);
  };

  const cancel = () => { onChange(''); onCancel?.(); setOpen(false); };
  const save = async () => { if (canSave) { await onSave(); setOpen(false); } };

  const onKeyDown = (e) => {
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key === 'Enter') { e.preventDefault(); save(); return; }
    if (mod && !e.shiftKey && e.key.toLowerCase() === 'b') { e.preventDefault(); wrap('**', 'bold text'); return; }
    if (mod && !e.shiftKey && e.key.toLowerCase() === 'i') { e.preventDefault(); wrap('_', 'italic text'); return; }
    if (e.key === 'Escape' && !value.trim() && !hasAttachment) { e.preventDefault(); setOpen(false); return; }
    // Enter inside a list keeps the list going (Enter on an empty item ends it), like Trello.
    if (e.key === 'Enter' && !e.shiftKey && !mod && !e.nativeEvent.isComposing) {
      const el = e.currentTarget;
      if (el.selectionStart !== el.selectionEnd) return;
      const v = el.value;
      const from = v.lastIndexOf('\n', el.selectionStart - 1) + 1;
      const line = v.slice(from, el.selectionStart);
      const m = /^(\s*)([-*+]|\d+[.)])\s+/.exec(line);
      if (!m) return;
      e.preventDefault();
      if (line.trim() === m[0].trim()) return replace(from, el.selectionStart, ''); // empty item: stop the list
      const marker = /\d/.test(m[2]) ? `${parseInt(m[2], 10) + 1}${m[2].slice(-1)}` : m[2];
      replace(el.selectionStart, el.selectionStart, `\n${m[1]}${marker} `);
    }
  };

  if (!expanded) {
    return (
      <div className="stack" style={{ gap: 6 }}>
        <style>{CE_CSS}</style>
        {note}
        <button type="button" className="ce-collapsed" onClick={() => setOpen(true)} onFocus={() => setOpen(true)}>Write a comment…</button>
      </div>
    );
  }

  return (
    <div className="stack" style={{ gap: 6 }}>
      <style>{CE_CSS}</style>
      {note}
      <div className="ce-box">
        <div className="ce-bar" role="toolbar" aria-label="Formatting">
          <Menu title="Text style" label={<><Type size={15} /><ChevronDown size={12} /></>}>
            {HEADINGS.map(([name, prefix]) => <Item key={name} onPick={() => heading(prefix)} kbd={prefix.trim() || undefined}>{name}</Item>)}
          </Menu>
          <span className="ce-sep" />
          <button type="button" className="ce-btn" title={`Bold (${MOD}+B)`} aria-label="Bold" onMouseDown={(e) => e.preventDefault()} onClick={() => wrap('**', 'bold text')}><Bold size={15} /></button>
          <button type="button" className="ce-btn" title={`Italic (${MOD}+I)`} aria-label="Italic" onMouseDown={(e) => e.preventDefault()} onClick={() => wrap('_', 'italic text')}><Italic size={15} /></button>
          <span className="ce-sep" />
          <Menu title="Lists" label={<><List size={15} /><ChevronDown size={12} /></>}>
            <Item onPick={bullets} kbd="-">Bulleted list</Item>
            <Item onPick={numbers} kbd="1.">Numbered list</Item>
          </Menu>
          <span className="ce-sep" />
          <Menu title="More formatting" label={<><Plus size={15} /><ChevronDown size={12} /></>}>
            <Item onPick={() => wrap('~~', 'text')} kbd="~~">Strikethrough</Item>
            <Item onPick={() => wrap('`', 'code')} kbd="`">Inline code</Item>
            <Item onPick={codeBlock} kbd="```">Code block</Item>
            <Item onPick={quote} kbd=">">Quote</Item>
            <Item onPick={link} kbd="[ ]( )">Link</Item>
            <Item onPick={divider} kbd="---">Divider</Item>
          </Menu>
          <span className="ce-grow" />
          {attach && (
            <>
              <input ref={fileInput} type="file" style={{ display: 'none' }} onChange={attach.onPick} disabled={attach.busy} />
              <button type="button" className="ce-btn" title="Attach a file (or paste one into the comment box)" aria-label="Attach a file" disabled={attach.busy}
                onMouseDown={(e) => e.preventDefault()} onClick={() => fileInput.current?.click()}>
                {attach.busy ? <Loader2 size={15} className="spin" /> : <Paperclip size={15} />}
              </button>
            </>
          )}
          <Menu title="Formatting help" right label={<CircleHelp size={15} />}>
            <div className="ce-help" onClick={(e) => e.stopPropagation()}>
              <b>Formatting shortcuts</b>
              <div><span>Bold</span><kbd>**text**  {MOD}+B</kbd></div>
              <div><span>Italic</span><kbd>_text_  {MOD}+I</kbd></div>
              <div><span>Heading</span><kbd># text</kbd></div>
              <div><span>Bulleted list</span><kbd>- item</kbd></div>
              <div><span>Numbered list</span><kbd>1. item</kbd></div>
              <div><span>Quote</span><kbd>&gt; text</kbd></div>
              <div><span>Code</span><kbd>`code`</kbd></div>
              <div><span>Save</span><kbd>{MOD}+Enter</kbd></div>
            </div>
          </Menu>
        </div>
        {children}
        <textarea ref={area} className="ce-area" rows={3} value={value} placeholder="Write a comment…" aria-label="Comment"
          onChange={(e) => onChange(e.target.value)} onKeyDown={onKeyDown} onPaste={onPaste} />
      </div>
      <div className="ce-foot">
        <button type="button" className="btn primary sm" onClick={save} disabled={!canSave}>{busy ? <Loader2 size={14} className="spin" /> : null} Save</button>
        <button type="button" className="btn ghost sm" onClick={cancel} disabled={busy}>Cancel</button>
        <span className="xs faint" style={{ marginLeft: 'auto' }}>{MOD}+Enter to save</span>
      </div>
    </div>
  );
}
