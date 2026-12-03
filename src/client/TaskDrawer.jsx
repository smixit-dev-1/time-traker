import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { TicketReminders } from './Reminders';
import { Link, useSearchParams } from 'react-router-dom';
import { Check, Plus, Trash2, X, Clock, MessageSquare, History, ChevronRight, Info, PenLine, Pencil, ExternalLink, FileText } from 'lucide-react';
import { api } from './api';
import { getCachedTask, setCachedTask } from './taskCache';
import { useAuth, useConfirm, useTimer, useTick, useToast } from './context';
import { Avatar, Badge, Drawer, Empty, Field, Modal, Progress, PriorityBadge, Select, Skeleton, useFetch } from './ui';
import { LabelChips, LabelPicker } from './trello';
import { PeoplePicker, TimerButton, TimeEntryModal, TaskFormModal, DurationInput, useStatusChange, useLive, useForeignLive, LiveHM, CommentBody, TrelloImage } from './components';
import CommentEditor from './CommentEditor';
import { STATUS, PRIORITY, ticketLabel, fmtHM, fmtClock, fmtDate, fmtDay, ago, toInputDate, isOverdue, estimateUsedUp, dateStr } from './format';
import { Card, CardContent } from '@/components/ui/card';

/** Tickets are never deleted (internal or Trello-linked): the server refuses it, so the trash button stays hidden. Only work scope items can be deleted. */
const SHOW_DELETE_TICKET = false;

function StatTile({ label, value, highlight, actions }) {
  return (
    <Card className={`gap-0 border-border py-3 ${highlight ? 'bg-primary/10' : 'bg-card'}`}>
      <CardContent className="px-3.5">
        <div className="row between" style={{ alignItems: 'flex-start' }}>
          <div>
            <small className="block text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">{label}</small>
            <b className="tnum mt-0.5 block text-xl font-extrabold tracking-tight text-foreground">{value}</b>
          </div>
          {actions && <div className="row" style={{ gap: 4 }}>{actions}</div>}
        </div>
      </CardContent>
    </Card>
  );
}

/** A main ticket's estimate: edit it by hand (or send it back to the subtasks' total), or see who changed it and when. */
/** Edit a work scope item: its name, who does it, its due date and its hours. Only what changed is saved. The name also updates the Work Scope in the Trello description. */
function SubtaskEditModal({ sub, members, canAssign, onClose, onSaved }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [f, setF] = useState({ title: sub.title || '', assignee: sub.assignee?.id || '', deadline: toInputDate(sub.deadline), estimate: sub.estimateSeconds ?? null });
  const set = (k) => (e) => setF((x) => ({ ...x, [k]: e.target.value }));
  const save = async () => {
    const body = {};
    if (f.title.trim() !== sub.title) body.title = f.title.trim();
    if (canAssign && f.assignee !== (sub.assignee?.id || '')) body.assignee = f.assignee || null;
    if (f.deadline !== toInputDate(sub.deadline)) body.deadline = f.deadline || null; // an unchanged (possibly past) date is never sent again
    if (f.estimate !== (sub.estimateSeconds ?? null)) body.estimateSeconds = f.estimate;
    if (!Object.keys(body).length) { onClose(); return; }
    setBusy(true);
    try { await api.patch(`/tasks/${sub.id}`, body); toast.success('Work scope updated'); onSaved(); } catch (e) { toast.error('Could not save', e.message); } finally { setBusy(false); }
  };
  return (
    <Modal title={`Edit work scope · ${sub.ticketCode || ''}`} onClose={onClose}
      footer={<><button className="btn" onClick={onClose} disabled={busy}>Cancel</button><button className="btn primary" onClick={save} disabled={busy || !f.title.trim()}>{busy ? 'Saving…' : 'Save changes'}</button></>}>
      <div className="form-grid">
        <Field label="Title" full><input className="input" autoFocus value={f.title} onChange={set('title')} onKeyDown={(e) => e.key === 'Enter' && f.title.trim() && !busy && save()} /></Field>
        {canAssign && (
          <Field label="Assigned to"><Select value={f.assignee} onChange={set('assignee')}><option value="">Unassigned</option>{members.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}</Select></Field>
        )}
        <Field label="Due date"><input type="date" className="input" min={dateStr()} value={f.deadline} onChange={set('deadline')} /></Field>
        <Field label="Time estimate"><DurationInput quick={false} summary={false} value={f.estimate} onChange={(v) => setF((x) => ({ ...x, estimate: v }))} /></Field>
      </div>
    </Modal>
  );
}

function EstimateEditModal({ task, manual, onClose, onSave }) {
  const cur = task.estimateSeconds ?? 0;
  const [mins, setMins] = useState(Math.round(cur / 60)); // total minutes, edited as hours + minutes
  const val = mins * 60;
  const hh = Math.floor(mins / 60);
  const mm = mins % 60;
  const diff = mins - Math.round(cur / 60);
  const [busy, setBusy] = useState(false);
  const save = async (v) => { setBusy(true); try { await onSave(v); onClose(); } catch { /* the error was already shown; keep the window open */ } finally { setBusy(false); } };
  return (
    <Modal title="Edit estimate" onClose={onClose} footer={(
      <>
        {manual && <button className="btn ghost" disabled={busy} onClick={() => save(null)} style={{ marginRight: 'auto' }} title="Remove this estimate (it is not filled in from the subtasks)">Clear estimate</button>}
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn primary" disabled={busy || diff === 0} onClick={() => save(val)}>Save estimate</button>
      </>
    )}>
      <div className="stack" style={{ gap: 20, paddingBottom: 6 }}>
        {/* the number being set: hours and minutes, each with - / + */}
        <div style={{ background: 'var(--surface-2)', border: '1px solid var(--border)', borderRadius: 16, padding: '18px 16px' }}>
          <div className="row" style={{ justifyContent: 'center', gap: 14, alignItems: 'center' }}>
            {[['Hours', hh, (v) => setMins(Math.max(0, v) * 60 + mm), 1, 999], ['Minutes', mm, (v) => setMins(hh * 60 + Math.min(59, Math.max(0, v))), 5, 59]].map(([label, value, set, step, max], i) => (
              <div key={label} className="row" style={{ gap: 14, alignItems: 'center' }}>
                {i === 1 && <span aria-hidden="true" style={{ fontSize: 30, fontWeight: 800, color: 'var(--text-3)', marginTop: 16 }}>:</span>}
                <div className="stack" style={{ gap: 6, alignItems: 'center' }}>
                  <span className="xs faint" style={{ fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.06em' }}>{label}</span>
                  <div className="row" style={{ gap: 6 }}>
                    <button type="button" className="btn icon sm" aria-label={`Less ${label.toLowerCase()}`} onClick={() => set(value - step)} disabled={value <= 0}>−</button>
                    <input type="number" min="0" max={max} inputMode="numeric" className="input tnum" aria-label={`Estimate ${label.toLowerCase()}`} autoFocus={i === 0}
                      style={{ width: 84, textAlign: 'center', fontSize: 26, fontWeight: 800, padding: '8px 4px' }}
                      value={String(value).padStart(2, '0')} onChange={(e) => set(Number(e.target.value) || 0)} onFocus={(e) => e.target.select()} />
                    <button type="button" className="btn icon sm" aria-label={`More ${label.toLowerCase()}`} onClick={() => set(value + step)} disabled={value >= max}>+</button>
                  </div>
                </div>
              </div>
            ))}
          </div>
          <div className="row" style={{ justifyContent: 'center', gap: 8, marginTop: 14, alignItems: 'center' }}>
            <span className="small faint">Now {fmtHM(cur)}</span>
            <span aria-hidden="true" className="faint">→</span>
            <span className="small" style={{ fontWeight: 700 }}>{fmtHM(val)}</span>
            {diff !== 0 && <span className="chip" style={{ color: diff > 0 ? 'var(--warn)' : 'var(--success)', fontWeight: 700 }}>{diff > 0 ? '+' : '−'}{fmtHM(Math.abs(diff) * 60)}</span>}
          </div>
        </div>

        <div className="stack" style={{ gap: 8 }}>
          <span className="xs faint" style={{ fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.06em' }}>Quick add</span>
          <div className="row wrap" style={{ gap: 8 }}>
            {[[15, '+15 m'], [30, '+30 m'], [60, '+1 h'], [240, '+4 h']].map(([m, label]) => (
              <button key={label} type="button" className="btn sm" onClick={() => setMins((x) => x + m)}>{label}</button>
            ))}
            <button type="button" className="btn ghost sm" style={{ marginLeft: 'auto' }} onClick={() => setMins(Math.round(cur / 60))} disabled={diff === 0}>Reset</button>
          </div>
        </div>
      </div>
    </Modal>
  );
}

function EstimateHistoryModal({ history, onClose }) {
  const hm = (v) => (v === 'none' ? '—' : fmtHM(parseFloat(v) * 3600));
  const when = (d) => new Date(d).toLocaleString(undefined, { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  return (
    <Modal wide title="Estimate history" onClose={onClose}>
      {history.length === 0 ? <div className="faint small" style={{ padding: '8px 0 24px' }}>No changes recorded yet.</div> : (
        <div className="card" style={{ padding: 0, overflow: 'hidden', marginBottom: 16 }}>
          <div className="table-wrap" style={{ maxHeight: 360, overflowY: 'auto' }}>
            <table className="table">
              <thead>
                <tr><th>Changed by</th><th>Date &amp; time</th><th>From</th><th>To</th></tr>
              </thead>
              <tbody>
                {history.map((h) => {
                  // "Title: estimate 6.75 h → 7 h (total of subtasks)"  ->  from / to / why
                  const m = /estimate (none|[\d.]+ h) → ([\d.]+ h)(?: \((.*)\))?/.exec(h.summary || '');
                  return (
                    <tr key={h.id || h._id || h.createdAt}>
                      <td><div className="row" style={{ gap: 8 }}><Avatar user={h.actor || { name: 'System' }} size={24} /><span className="small" style={{ fontWeight: 600 }}>{h.actor?.name || 'System'}</span></div></td>
                      <td className="small" style={{ whiteSpace: 'nowrap' }} title={ago(h.createdAt)}>{when(h.createdAt)}</td>
                      {m ? (
                        <>
                          <td className="tnum" style={{ color: 'var(--text-3)', fontWeight: 600 }}>{hm(m[1])}</td>
                          <td className="tnum" style={{ fontWeight: 800 }}>{hm(m[2])}</td>
                        </>
                      ) : <td colSpan={2} className="small muted">{h.summary}</td>}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </Modal>
  );
}

function EstimateBar({ totals }) {
  const { total, estimate } = totals;
  if (estimate == null) return <div className="small faint row" style={{ gap: 6 }}><Info size={13} /> No estimate set — add one to compare with actual effort.</div>;
  if (estimate === 0) return <div className="small warn" style={{ color: 'var(--warn)' }}>Explicit 0h estimate · {fmtHM(total)} tracked</div>;
  const pct = (total / estimate) * 100;
  const diff = total - estimate;
  return (
    <div className="stack" style={{ gap: 8 }}>
      <Progress value={pct} over={pct > 100} />
      <div className="row between small">
        <span className="muted">{Math.round(pct)}% of estimate consumed</span>
        <b style={{ color: diff > 0 ? 'var(--danger)' : 'var(--success)' }}>{diff > 0 ? `${fmtHM(diff)} over estimate` : `${fmtHM(-diff)} remaining`}</b>
      </div>
    </div>
  );
}

function LiveTotal({ task, totals }) {
  const { sessionFor, elapsedOf } = useTimer();
  const s = sessionFor(task.id);
  const now = useTick(s?.state === 'running');
  if (!s) return null;
  return (
    <div className="callout" style={{ alignItems: 'center' }}>
      {s.state === 'running' ? <span className="dot pulse" /> : <span className="dot" style={{ '--c': 'var(--warn)' }} />}
      <div className="grow small"><b>{s.state === 'running' ? 'Timer running' : 'Timer paused'}</b> — not yet saved to history</div>
      <b className="tnum" style={{ fontSize: 18 }}>{fmtClock(elapsedOf(s, now))}</b>
    </div>
  );
}

/** A field that reads as plain text and turns into an input/textarea on click, committing on blur (Enter for
 * single-line) and reverting on Escape. Renders read-only (no click handler) when `disabled`. */
/** Shows text written in Trello's markdown (bold, bullets, numbered lists, headings) the way it reads, not as raw symbols. Editing still uses the plain text. */
function Rich({ text }) {
  const unesc = (t) => t.replace(/\\([\\`*_{}[\]()#+\-.!])/g, '$1');
  const inline = (t) => unesc(t).split(/(\*\*[^*]+\*\*)/g).map((part, i) => (/^\*\*[^*]+\*\*$/.test(part) ? <b key={i}>{part.slice(2, -2)}</b> : part));
  const blocks = [];
  let list = null;
  const flush = () => { if (list) { blocks.push(list); list = null; } };
  String(text || '').split('\n').forEach((raw, i) => {
    const line = raw.replace(/\s+$/, '');
    let m;
    if (!line.trim()) { flush(); return; }
    if ((m = /^\s*(\d+)\\?\.\s*(\S.*)$/.exec(line))) {
      if (!list || list.kind !== 'ol') { flush(); list = { kind: 'ol', items: [] }; }
      list.items.push({ text: m[2], sub: [] }); return;
    }
    if ((m = /^(\s*)\\?[-•*]\s*(\S.*)$/.exec(line)) && !/^\s*\*\*/.test(line)) {
      // an indented bullet right under a numbered item belongs to that item (parent / child), like in Trello
      if (list && list.kind === 'ol' && m[1].length > 0 && list.items.length) {
        const parent = list.items[list.items.length - 1];
        const last = parent.sub[parent.sub.length - 1];
        if (m[1].length >= 5 && last) last.sub.push(m[2]); // deeper indent: a sub-point of the point above
        else parent.sub.push({ text: m[2], sub: [] });
        return;
      }
      if (!list || list.kind !== 'ul') { flush(); list = { kind: 'ul', items: [] }; }
      list.items.push({ text: m[2], sub: [] }); return;
    }
    flush();
    if ((m = /^#{1,6}\s+(.*)$/.exec(line))) { blocks.push({ kind: 'h', text: m[1], key: i }); return; }
    blocks.push({ kind: 'p', text: line.trim(), key: i });
  });
  flush();
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12, overflowWrap: 'anywhere', lineHeight: 1.55 }}>
      {blocks.map((b, i) => {
        if (b.kind === 'h') return <div key={i} style={{ fontWeight: 700 }}>{inline(b.text)}</div>;
        if (b.kind === 'p') return <div key={i}>{inline(b.text)}</div>;
        const Tag = b.kind;
        return (
          <Tag key={i} style={{ margin: 0, paddingLeft: 24, listStyleType: b.kind === 'ol' ? 'decimal' : 'disc' }}>
            {b.items.map((it, j) => (
              <li key={j} style={{ margin: '4px 0' }}>
                {inline(it.text)}
                {it.sub.length > 0 && (
                  <ul style={{ margin: '4px 0 6px', paddingLeft: 24, listStyleType: 'circle' }}>
                    {it.sub.map((s2, k) => (
                      <li key={k} style={{ margin: '3px 0' }}>
                        {inline(s2.text)}
                        {s2.sub.length > 0 && <ul style={{ margin: '3px 0 4px', paddingLeft: 24, listStyleType: 'square' }}>{s2.sub.map((s3, n) => <li key={n} style={{ margin: '2px 0' }}>{inline(s3)}</li>)}</ul>}
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </Tag>
        );
      })}
    </div>
  );
}

function InlineText({ value, displayValue, onCommit, disabled, multiline, rich, placeholder, emptyLabel, required, requiredMessage, maxLength, minHeight, className, style, inputStyle, ariaLabel }) {
  const toast = useToast();
  const [editing, setEditing] = useState(false);
  const [buf, setBuf] = useState(value || '');
  useEffect(() => { if (!editing) setBuf(value || ''); }, [value, editing]);
  const start = () => { if (disabled) return; setBuf(value || ''); setEditing(true); };
  const cancel = () => { setBuf(value || ''); setEditing(false); };
  const commit = () => {
    const v = buf.trim();
    if (required && !v) { toast.error(requiredMessage || 'This field is required'); return; }
    setEditing(false);
    if (v === (value || '').trim()) return;
    onCommit(v);
  };
  if (disabled || !editing) {
    const shown = displayValue ?? value; // what is shown can differ from what is edited (the Trello card adds a generated Work Scope)
    const empty = !shown;
    const content = shown || emptyLabel;
    return multiline
      ? <div className={`textarea-view ${empty ? 'faint' : ''} ${className || ''}`} style={{ ...(rich && !empty ? { whiteSpace: 'normal' } : {}), ...(disabled ? style : { cursor: 'pointer', ...style }) }} onClick={disabled ? undefined : start} title={disabled ? undefined : 'Click to edit'}>{rich && !empty ? <Rich text={shown} /> : content}</div>
      : <span className={className} style={disabled ? style : { cursor: 'pointer', ...style }} onClick={disabled ? undefined : start} title={disabled ? undefined : 'Click to edit'}>{empty ? <span className="faint">{content}</span> : content}</span>;
  }
  return multiline
    ? <textarea className="textarea" style={{ minHeight, ...inputStyle }} autoFocus value={buf} placeholder={placeholder} maxLength={maxLength}
        onChange={(e) => setBuf(e.target.value)} onBlur={commit}
        onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); cancel(); } }} aria-label={ariaLabel} />
    : <input className="input" style={inputStyle} autoFocus value={buf} placeholder={placeholder} maxLength={maxLength}
        onChange={(e) => setBuf(e.target.value)} onBlur={commit}
        onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur(); } else if (e.key === 'Escape') { e.preventDefault(); cancel(); } }} aria-label={ariaLabel} />;
}

/** Trello labels: read-only chips that turn into the label picker on click. Toggling labels only changes a local
 * buffer (no network call per click) — a single PATCH fires once, on "Done" or on clicking away, so picking several
 * labels costs one request instead of one per click. Renders read-only (no click handler) when `disabled`. */
function InlineLabels({ value, options, projectId, onCommit, disabled, labels, local }) {
  const [editing, setEditing] = useState(false);
  const [buf, setBuf] = useState(value);
  const boxRef = useRef(null);
  const start = () => { if (disabled) return; setBuf(value); setEditing(true); };
  const commit = () => {
    setEditing(false);
    const same = buf.length === value.length && [...buf].sort().join() === [...value].sort().join();
    if (!same) onCommit(buf);
  };
  useEffect(() => {
    if (!editing) return undefined;
    const away = (e) => { if (boxRef.current && !boxRef.current.contains(e.target)) commit(); };
    document.addEventListener('mousedown', away);
    return () => document.removeEventListener('mousedown', away);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing, buf]);
  if (disabled || !editing) {
    return (
      <div onClick={disabled ? undefined : start} style={disabled ? undefined : { cursor: 'pointer' }} title={disabled ? undefined : 'Click to edit'}>
        {labels?.length ? <LabelChips labels={labels} /> : <span className="faint">{disabled ? 'None' : 'Click to add labels'}</span>}
      </div>
    );
  }
  return (
    <div ref={boxRef}>
      <LabelPicker projectId={projectId} local={local} labels={options} value={buf} onChange={setBuf} />
      <button type="button" className="btn sm primary" style={{ marginTop: 8 }} onClick={commit}><Check size={13} strokeWidth={3} /> Done</button>
    </div>
  );
}

/** Click the card number: three ready-to-copy versions of it (just the number, number + title, and a Markdown link back to this card). */
function CopyCardNumberModal({ task, onClose }) {
  const toast = useToast();
  const number = ticketLabel(task);
  const link = `${window.location.origin}/projects/${task.project.id}?task=${task.id}`;
  const rows = [
    ['Card number', number],
    ['Number + title', `${number}: ${task.title}`],
    ['Markdown', `[${number}](${link})`],
  ];
  const copy = async (text) => {
    try { await navigator.clipboard.writeText(text); }
    catch { // older browsers / non-secure pages: select a hidden text box and copy
      const t = Object.assign(document.createElement('textarea'), { value: text });
      document.body.appendChild(t); t.select(); document.execCommand('copy'); t.remove();
    }
    toast.success('Copied', text.length > 60 ? `${text.slice(0, 60)}…` : text);
  };
  return (
    <Modal title="Copy Card Number" onClose={onClose}>
      <div className="stack" style={{ gap: 14 }}>
        {rows.map(([label, text]) => (
          <div key={label}>
            <div className="xs faint" style={{ fontWeight: 700, letterSpacing: '0.06em', textTransform: 'uppercase', marginBottom: 4 }}>{label}</div>
            <div className="row" style={{ gap: 8 }}>
              <input className="input" readOnly value={text} onFocus={(e) => e.target.select()} aria-label={label} />
              <button className="btn primary" onClick={() => copy(text)}>Copy</button>
            </div>
          </div>
        ))}
      </div>
    </Modal>
  );
}

/** A one-line-looking text box that wraps long text and grows to fit it, so a long point is shown in full.
 *  Enter never inserts a newline (points are single lines); pass onEnter to handle it. */
function GrowText({ onEnter, onKeyDown, onInput, style, ...rest }) {
  const ref = useRef(null);
  const fit = () => { const el = ref.current; if (!el) return; el.style.height = 'auto'; el.style.height = `${el.scrollHeight + 2}px`; };
  useLayoutEffect(fit);
  return (
    <textarea ref={ref} rows={1} className="input sm" {...rest}
      style={{ flex: 1, resize: 'none', overflow: 'hidden', lineHeight: 1.45, ...style }}
      onInput={(e) => { fit(); onInput?.(e); }}
      onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); onEnter?.(e); } onKeyDown?.(e); }} />
  );
}

/** Bullet points under a subtask. They are listed under "Work Scope" in the Trello description of the main ticket. */
function PointsEditor({ points, disabled, onChange }) {
  const confirm = useConfirm();
  const [draft, setDraft] = useState('');
  const [subFor, setSubFor] = useState(null); // index of the point that is getting a sub-point
  const [subDraft, setSubDraft] = useState('');
  const list = points || [];
  // A sub-point is stored as its text with two leading spaces; a point has none.
  const lvl = (s) => (/^\s/.test(s) ? 1 : 0);
  const add = () => { const t = draft.trim(); if (!t) return; onChange([...list, t]); setDraft(''); };
  const addSub = () => {
    const t = subDraft.trim();
    if (t && subFor != null) { let j = subFor + 1; while (j < list.length && lvl(list[j])) j++; onChange([...list.slice(0, j), `  ${t}`, ...list.slice(j)]); }
    setSubDraft('');
    if (!t) setSubFor(null);
  };
  const removeAt = (i) => { let j = i + 1; if (!lvl(list[i])) while (j < list.length && lvl(list[j])) j++; onChange([...list.slice(0, i), ...list.slice(j)]); }; // removing a point removes its sub-points too
  /** Asks first; true = it was removed, false = kept. */
  const askRemove = async (i) => {
    const sub = lvl(list[i]) === 1;
    const ok = await confirm({ title: sub ? 'Remove this sub-point?' : 'Remove this point?', message: sub ? `“${list[i].trim()}” will be removed.` : 'It will be removed from the work scope and from the Trello description, together with its sub-points.', danger: true, confirmLabel: 'Yes, remove', cancelLabel: 'No, keep it' });
    if (ok) removeAt(i);
    return !!ok;
  };
  return (
    <div className="stack" style={{ gap: 6 }}>
      {list.map((pt, i) => {
        const sub = lvl(pt) === 1;
        return (
          <div key={`${i}-${pt}`} className="stack" style={{ gap: 6 }}>
            <div className="row" style={{ gap: 8, marginLeft: sub ? 28 : 0, alignItems: 'flex-start' }}>
              <span aria-hidden="true" style={{ paddingTop: 6 }}>{sub ? '◦' : '•'}</span>
              <GrowText defaultValue={pt.trim()} disabled={disabled} maxLength={300} aria-label={`${sub ? 'Sub-point' : 'Point'} ${i + 1}`}
                onBlur={async (e) => {
                  const el = e.target; const t = el.value.replace(/\s+/g, ' ').trim();
                  if (t === pt.trim()) return;
                  if (!t) { if (!(await askRemove(i))) el.value = pt.trim(); return; }
                  onChange(list.map((x, j) => (j === i ? (sub ? `  ${t}` : t) : x))); }}
                onEnter={(e) => e.currentTarget.blur()} />
              {!disabled && !sub && <button type="button" className="btn ghost sm" onClick={() => { setSubFor(subFor === i ? null : i); setSubDraft(''); }} title="Add a sub-point under this point. To remove a point, clear its text."><Plus size={13} /> Sub-point</button>}
              {!disabled && <button type="button" className="btn ghost icon sm" onClick={() => askRemove(i)} aria-label={sub ? 'Remove sub-point' : 'Remove point'} title={sub ? 'Remove sub-point' : 'Remove point (and its sub-points)'}><X size={14} /></button>}
            </div>
            {subFor === i && !disabled && (
              <div className="row" style={{ gap: 8, marginLeft: 28, alignItems: 'flex-start' }}>
                <span aria-hidden="true" className="faint" style={{ paddingTop: 6 }}>◦</span>
                <GrowText autoFocus placeholder="Add a sub-point and press Enter…" value={subDraft} maxLength={300}
                  onChange={(e) => setSubDraft(e.target.value.replace(/\n/g, ' '))} onEnter={addSub} onKeyDown={(e) => { if (e.key === 'Escape') setSubFor(null); }} onBlur={() => { addSub(); setSubFor(null); }} />
              </div>
            )}
          </div>
        );
      })}
      {!disabled && (
        <div className="row" style={{ gap: 8, alignItems: 'flex-start' }}>
          <span aria-hidden="true" className="faint" style={{ paddingTop: 6 }}>•</span>
          <GrowText placeholder="Add a point and press Enter…" value={draft} maxLength={300}
            onChange={(e) => setDraft(e.target.value.replace(/\n/g, ' '))} onEnter={add} onBlur={add} />
        </div>
      )}
      {disabled && list.length === 0 && <div className="faint small">No points yet.</div>}
    </div>
  );
}

/** A small caption above a header control, so every dropdown says what it is for. */
function Cap({ t, children }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
      <span style={{ fontSize: 10.5, fontWeight: 700, letterSpacing: '0.06em', textTransform: 'uppercase', color: 'var(--text-3)' }}>{t}</span>
      {children}
    </div>
  );
}

export default function TaskDrawer({ id, onClose }) {
  const { user, can } = useAuth();
  const toast = useToast();
  const confirm = useConfirm();
  const { version, bump } = useTimer();
  const changeStatus = useStatusChange();
  const live = useLive();
  const { data: fetched, loading, error, reload, setData } = useFetch(() => api.get(`/tasks/${id}`), [id, version]);
  const data = fetched || getCachedTask(id); // a recent copy (hover prefetch / last open) shows instantly while the fresh one loads
  useEffect(() => { if (fetched) setCachedTask(id, fetched); }, [fetched, id]);
  // the "also set tracked time" checkbox defaults to checked (when the user has permission) the first time the task loads, then stays under the user's own control
  useEffect(() => {
    if (!syncTrackedInit.current && data?.canSyncTracked !== undefined) { setSyncTracked(!!data.canSyncTracked); syncTrackedInit.current = true; }
  }, [data?.canSyncTracked]);
  const foreignKids = useForeignLive(data?.subtasks || []); // other people's running/paused-but-unsaved time on the subtasks; called unconditionally (hooks rule) even before data loads
  const [uploading, setUploading] = useState(false);
  // A subtask is a "point" inside its parent: clicking it opens it here (description + its own comments, time and history) without leaving the task.
  const [activeSubId, setActiveSubId] = useState(null);
  useEffect(() => { setActiveSubId(null); }, [id]);
  const { data: subFetched, setData: setSubData } = useFetch(() => (activeSubId ? api.get(`/tasks/${activeSubId}`) : Promise.resolve(null)), [activeSubId, version]);
  const [tab, setTab] = useState('comments');
  const [hideDetails, setHideDetails] = useState(false); // like Trello's "Hide details": comments only
  const [editingId, setEditingId] = useState(null);
  const [editText, setEditText] = useState('');
  const [subOpen, setSubOpen] = useState(false);
  const [editSub, setEditSub] = useState(null); // the work scope item being edited
  const [copyOpen, setCopyOpen] = useState(false); // the "Copy Card Number" popup
  const [estModal, setEstModal] = useState(null); // 'view' | 'edit': the main ticket's estimate history / editor
  const [logOpen, setLogOpen] = useState(false); // owner / project manager: add a time correction on a subtask
  const [editEntry, setEditEntry] = useState(null); // owner / project manager: edit or delete a tracked entry
  const [comment, setComment] = useState('');
  const [pending, setPending] = useState(null); // { file, preview } — an image staged (pasted or picked) for the next comment
  const [syncTracked, setSyncTracked] = useState(false); // estimate field: "also set tracked time to this value", defaulted once below once permissions are known
  const syncTrackedInit = useRef(false);
  const [params, setParams] = useSearchParams();
  const openTask = (tid) => { const p = new URLSearchParams(params); p.set('task', tid); setParams(p); };

  const task = data?.task;
  const subData = activeSubId && subFetched?.task?.id === activeSubId ? subFetched : null; // what the right-hand panel shows while a subtask is open
  const rp = subData || data;
  const rpTask = rp?.task;
  const subOnly = !!subData || !!data?.task?.parent; // subtasks have no comments: only time and activity
  const effTab = subOnly && tab === 'comments' ? 'time' : tab;
  const merged = !!data && !subData && !data.task.parent; // a main ticket: comments and activity in one feed, like Trello
  const feed = !rp ? [] : [
    ...rp.comments.map((c) => ({ kind: 'comment', key: `c-${c.id}`, c, at: c.createdAt })),
    ...(merged && !hideDetails ? rp.activity.map((a) => ({ kind: 'event', key: `a-${a.id}`, a, at: a.createdAt })) : []),
  ].sort((x, y) => new Date(y.at) - new Date(x.at));
  const project = data?.project || null; // the task response already carries the project (members, lists, labels): no second request

  if (error) return <Drawer onClose={onClose} header={<button className="btn ghost icon" onClick={onClose}><X size={18} /></button>}><Empty title="Can’t open this task">{error.message}</Empty></Drawer>;
  if (!task) return (
    <Drawer onClose={onClose} header={<Skeleton h={28} w="60%" />}>
      <div className="stack"><Skeleton h={90} /><Skeleton h={160} /><Skeleton h={200} /></div>
    </Drawer>
  );

  const members = (project?.members || []).filter((m) => m.role !== 'viewer'); // viewers are read-only, never assignable
  const canManage = data.canManage;
  const mine = task.assignee?.id === user.id || task.collaborators.some((c) => c.id === user.id);
  const canStatus = can.track && (canManage || mine);
  const isSub = !!task.parent;
  // Saved totals + time from running/paused timers that has not been saved yet => numbers move live.
  const liveSelf = live(task.id);
  const liveKids = live(data.subtasks.map((s) => s.id));
  const t = { ...task.totals, direct: task.totals.direct + liveSelf, children: task.totals.children + liveKids + foreignKids, total: task.totals.total + liveSelf + liveKids + foreignKids };
  t.used = t.derived ? t.children : t.total; // time that counts against the estimate

  const patch = async (body, { successMsg } = {}) => {
    try {
      const before = task.status;
      const r = await api.patch(`/tasks/${task.id}`, body);
      setData((d) => ({ ...d, task: r }));
      bump();
      if (before === 'completed' && r.status !== 'completed') toast.success('Task saved and reopened', 'It was Completed. Adding time reopened it as In Progress, so you can start the timer.');
      else if (successMsg) toast.success(successMsg);
      return r;
    } catch (e) { toast.error('Could not save', e.message); reload(); return null; }
  };
  const setStatus = async (status) => { if (await changeStatus(task, status)) reload(); };
  // A new work scope item shows in the list right away (the server already returned it); the refetch then brings the rest up to date.
  const showNewSub = (s) => {
    if (!s?.id) return;
    setData((d) => {
      if (!d?.task || (d.subtasks || []).some((x) => x.id === s.id)) return d;
      const tot = d.task.totals || {};
      const active = s.status !== 'cancelled';
      const count = (tot.subtaskCount || 0) + (active ? 1 : 0);
      const done = (tot.subtaskDone || 0) + (active && s.status === 'completed' ? 1 : 0);
      const progress = d.task.status === 'completed' ? 100 : count ? Math.round((done / count) * 100) : tot.progress;
      return { ...d, subtasks: [...(d.subtasks || []), s], task: { ...d.task, totals: { ...tot, subtaskCount: count, subtaskDone: done, progress } } };
    });
  };
  const deleteSub = async (s) => {
    const onCard = !!project?.trello && !task.chronosOnly && task.trello?.kind === 'card';
    const ok = await confirm({ title: 'Delete this work scope?', message: `“${s.title}” and its points will be removed${onCard ? ', and it will disappear from the Work Scope in the Trello description too' : ''}. This cannot be undone.`, danger: true, confirmLabel: 'Yes, delete', cancelLabel: 'No, keep it' });
    if (!ok) return;
    try {
      await api.del(`/tasks/${s.id}`);
      if (activeSubId === s.id) setActiveSubId(null);
      toast.success('Work scope deleted');
      bump(); // refetches this ticket (the fetch depends on version)
    } catch (e) { toast.error('Could not delete', e.message); } // e.g. it has tracked time: the server asks to cancel it instead
  };
  const toggleSub = async (s) => { await changeStatus(s, s.status === 'completed' ? 'in_progress' : 'completed'); reload(); };
  const remove = async () => {
    if (!(await confirm({ title: 'Delete this work?', message: 'This permanently removes it. Work that already has tracked time can’t be deleted — cancel it instead.', danger: true, confirmLabel: 'Delete' }))) return;
    try { await api.del(`/tasks/${task.id}`); toast.success('Deleted'); bump(); onClose(); } catch (e) { toast.error('Cannot delete', e.message); }
  };
  // Any file type is supported (matching Trello's own attachments: images, PDFs, docs, zips, …) — images get an inline thumbnail, everything else a file chip.
  const stageFile = (file) => {
    if (!file) return;
    if (pending?.preview) URL.revokeObjectURL(pending.preview);
    setPending({ file, preview: file.type.startsWith('image/') ? URL.createObjectURL(file) : null });
  };
  const clearPending = () => { if (pending?.preview) URL.revokeObjectURL(pending.preview); setPending(null); };
  const pickFile = (e) => { stageFile(e.target.files?.[0]); e.target.value = ''; }; // reset so picking the same file again still fires onChange
  const pasteImage = (e) => {
    if (subData) return; // subtasks are internal: there is no Trello card to attach files to
    const file = [...(e.clipboardData?.items || [])].find((i) => i.kind === 'file')?.getAsFile();
    if (file) { e.preventDefault(); stageFile(file); }
  };
  // Sends the typed text (if any) together with a pasted/attached file (if any) as ONE comment — mirrors Trello's own composer.
  const addComment = async () => {
    const text = comment.trim();
    if (!text && !pending) return;
    setUploading(true);
    try {
      let body = text;
      if (pending) {
        const { attachment } = await api.upload(`/tasks/${rpTask.id}/attachment`, pending.file);
        const isImage = pending.file.type.startsWith('image/');
        const safeName = pending.file.name.replace(/[[\]]/g, '');
        const fileLine = isImage ? `![${safeName}](${attachment.url})` : `[${safeName}](${attachment.url})`; // same syntax Trello uses, so it also reads well on the card
        body = `${fileLine}${text ? `\n\n${text}` : ''}`;
        // shows up in the Attachments section right away, without waiting for the next sync to pull it back in
        if (!rpTask.parent) {
          const entry = { trelloId: attachment.id, name: attachment.name || pending.file.name, url: attachment.url, bytes: attachment.bytes, mimeType: attachment.mimeType, date: attachment.date, previewUrl: attachment.previews?.length ? attachment.previews[attachment.previews.length - 1].url : null };
          setData((d) => ({ ...d, task: { ...d.task, attachments: [entry, ...(d.task.attachments || [])] } }));
        }
      }
      const c = await api.post(`/tasks/${rpTask.id}/comments`, { body });
      if (subData) setSubData((d) => ({ ...d, comments: [...d.comments, c] }));
      else setData((d) => ({ ...d, comments: [...d.comments, c] }));
      if (c.trelloSyncFailed) toast('Saved, but not synced to Trello', { type: 'warn', message: 'The comment is here, but posting it to the Trello card failed.' });
      setComment('');
      clearPending();
    } catch (e) { toast.error('Comment failed', e.message); } finally { setUploading(false); }
  };

  // ---- every field commits directly on change/blur — no separate edit mode
  const canTitleEdit = canManage || data.canEstimate || data.canEditRequirements;
  const onTrelloCard = !task.chronosOnly && task.trello?.kind === 'card';
  const linkedToTrello = new Set((project?.trello?.memberMap || []).map((m) => String(m.userId?.id || m.userId))); // Chronos people we can put on the Trello card
  const commitAssignee = async (newMainId, newCollaboratorIds = []) => {
    const stayIds = [newMainId, ...newCollaboratorIds].filter(Boolean);
    const leaving = !isSub ? assignedPeople.filter((m) => !stayIds.includes(m.id)) : [];
    if (leaving.length) {
      const trackedBy = (pid) => data.entries.some((e) => e.user?.id === pid) || data.subtasks.some((st) => st.assignee?.id === pid);
      const withHistory = leaving.filter((m) => trackedBy(m.id));
      if (!(await confirm({
        title: `Remove ${leaving.map((m) => m.name.split(' ')[0]).join(', ')} from this ticket?`,
        message: `${withHistory.length ? 'Their tracked time, comments and subtasks stay on the ticket and in reports. ' : ''}They are only taken off the assignee list${onTrelloCard ? ', and off the Trello card' : ''}. Use this when work moves on to someone else, for example from development to QA.`,
        confirmLabel: 'Remove',
      }))) { reload(); return; }
    } else if (!newMainId && task.assignee && !(await confirm({ title: 'Remove the assignee?', message: `“${task.title}” will have nobody assigned, so nobody can track time on it.`, confirmLabel: 'Remove assignee', danger: true }))) return;
    if (!isSub && onTrelloCard) {
      const missing = [newMainId, ...newCollaboratorIds].filter((pid) => pid && !linkedToTrello.has(pid)).map((pid) => members.find((m) => m.id === pid)?.name).filter(Boolean);
      if (missing.length) toast('Saved in Chronos, not on the Trello card', { type: 'warn', message: `${missing.join(', ')} ${missing.length > 1 ? 'are' : 'is'} not linked to a Trello account. Link them in People, Edit, so the card shows them too.` });
    }
    patch(isSub ? { assignee: newMainId || null } : { assignee: newMainId || null, collaborators: newCollaboratorIds });
  };
  const commitEstimate = async (seconds) => {
    const syncing = isSub && data.canSyncTracked && syncTracked && seconds !== task.estimateSeconds;
    if (syncing && Math.round(task.totals.direct) !== seconds
      && !(await confirm({ title: 'Update tracked time too?', message: `The estimate becomes ${fmtHM(seconds)} and the tracked time changes from ${fmtHM(task.totals.direct)} to ${fmtHM(seconds)}. Time entries are adjusted (a correction is added, or time is taken off the newest entries) and everything is recorded in the audit log.`, confirmLabel: 'Update both' }))) return;
    patch(syncing ? { estimateSeconds: seconds, syncTracked: true } : { estimateSeconds: seconds });
  };
  const assignedPeople = [task.assignee, ...(task.collaborators || [])].filter(Boolean); // parent task: everyone on it (the first is the main assignee)

  const addToTrello = async () => {
    const onTrelloList = (project?.trello?.lists || []).some((l) => l.id === task.localStage);
    if (!onTrelloList) return toast.error('Choose a Trello list first', 'Move the task into one of the Trello lists, then press Add to Trello.');
    if (!(await confirm({ title: 'Add this task to Trello?', message: 'A card is created on the Trello board, in this list. Subtasks and tracked time stay in Chronos only. Changes you make to the ticket afterwards are synced to the card.', confirmLabel: 'Add to Trello' }))) return;
    try { await api.post(`/tasks/${task.id}/add-to-trello`, {}); toast.success('Added to Trello'); bump(); } catch (e) { toast.error('Could not add to Trello', e.message); }
  };

  const header = (
    <>
      <div className="row between" style={{ alignItems: 'center', gap: 12 }}>
        <div className="row" style={{ alignItems: 'center', gap: 12, minWidth: 0, flex: '1 1 auto', flexWrap: 'wrap' }}>
          <div style={{ flex: '0 1 auto', minWidth: 120, maxWidth: '100%' }}>
            <InlineText value={task.title} disabled={!canTitleEdit} required requiredMessage="Title is required" maxLength={200} ariaLabel="Title"
              style={{ fontSize: 22, fontWeight: 700, margin: '8px 0 4px', display: 'block' }}
              inputStyle={{ fontSize: 19, fontWeight: 800, marginTop: 8, letterSpacing: '-0.02em' }}
              onCommit={(v) => patch({ title: v })} />
          </div>
          <div className="row small muted" style={{ flexWrap: 'wrap', gap: 6 }}>
            <span className="dot" style={{ '--c': task.project.color }} /> {task.project.name}
            {isSub && <><ChevronRight size={14} /><button className="btn ghost sm" style={{ padding: '2px 6px' }} onClick={() => openTask(task.parent)}>← parent task</button></>}
            <Badge color="var(--primary-2)" dot={false}>{isSub ? 'Work scope' : 'Task'}</Badge>{task.ticketNumber && <button type="button" className="ticket on" style={{ background: 'none', border: 0, color: 'inherit', cursor: 'pointer', padding: '0 0 0 4px' }} onClick={() => setCopyOpen(true)} title="Chronos ticket number (click to copy)">{ticketLabel(task)}</button>}
            {!isSub && !task.chronosOnly && task.trello?.kind === 'card' && task.trello.idShort != null && (
              <a className="chip" href={task.trello.shortUrl} target="_blank" rel="noreferrer" title="This ticket's card number in Trello">Trello #{task.trello.idShort}</a>
            )}
            {task.trello?.shortUrl && <a className="chip" href={task.trello.shortUrl} target="_blank" rel="noreferrer" title="Open this card in Trello"><ExternalLink size={11} /> Open in Trello</a>}
          </div>
        </div>
        <div className="row" style={{ flex: 'none' }}>
          {SHOW_DELETE_TICKET && canManage && <button className="btn ghost icon sm" onClick={remove} title="Delete"><Trash2 size={16} /></button>}
          <button className="btn ghost icon" onClick={onClose} aria-label="Close"><X size={19} /></button>
        </div>
      </div>
      {task.labels?.length > 0 && (
        <div className="row wrap" style={{ marginTop: 8, gap: 8 }}>
          <LabelChips labels={task.labels} />
        </div>
      )}
      <div className="row wrap" style={{ marginTop: 10, alignItems: 'flex-end' }}>
        {isSub && (<Cap t="Status"><Select className="sm" style={{ width: 150, color: STATUS[task.status].color, fontWeight: 700 }} value={task.status} disabled={!canStatus} onChange={(e) => setStatus(e.target.value)} aria-label="Status">
          {Object.entries(STATUS).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
        </Select></Cap>)}
        <Cap t="Priority">{canManage ? (
          <Select className="sm" style={{ width: 120 }} value={task.priority} onChange={(e) => patch({ priority: e.target.value })} aria-label="Priority">
            {Object.entries(PRIORITY).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
          </Select>
        ) : <PriorityBadge priority={task.priority} />}</Cap>
        {project?.trello && !isSub && (task.trello?.kind === 'card' || task.chronosOnly) && (
          <Cap t="List"><Select className="sm" style={{ width: 170 }} value={task.localStage || task.trello?.idList || ''} disabled={!canStatus} onChange={(e) => patch({ stageId: e.target.value })} aria-label="List" title={task.chronosOnly ? 'List (Chronos only: moving it never touches Trello)' : 'List (moving it to a Trello list moves the card in Trello)'}>
            <optgroup label="Trello lists">{project.trello.lists.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}</optgroup>
            {(project.localLists || []).length > 0 && <optgroup label="Chronos only">{project.localLists.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}</optgroup>}
          </Select></Cap>
        )}
        {task.chronosOnly && <span className="chip" title="Exists only in Chronos. Not in Trello.">Chronos only</span>}
        {task.chronosOnly && !isSub && canManage && project?.trello?.boardId && <button className="btn sm" onClick={addToTrello}>Add to Trello</button>}
        {isSub && isOverdue(task) && <span className="chip danger">Overdue</span>}
        {!isSub && (
          <>
            <Cap t="Assigned to"><div style={{ minWidth: 160 }} title={data.canReassign ? 'One or more people, the first is the main assignee' : undefined}>
              {!data.canReassign
                ? (assignedPeople.length
                  ? <div className="row wrap" style={{ gap: 6 }}>{assignedPeople.map((m) => <span key={m.id} className="chip"><Avatar user={m} size={18} /> {m.name.split(' ')[0]}</span>)}</div>
                  : <span className="faint small">Unassigned</span>)
                : <PeoplePicker members={members} value={assignedPeople.map((m) => m.id)} notOnTrello={onTrelloCard ? new Set(members.filter((m) => !linkedToTrello.has(m.id)).map((m) => m.id)) : undefined} onChange={(v) => commitAssignee(v[0] || '', v.slice(1))} />}
            </div></Cap>
            <Cap t="Due date"><div className="row" style={{ gap: 8, alignItems: 'stretch' }}>
              {canManage
                ? <input type="date" className="input sm" style={{ width: 150 }} aria-label="Due date" min={dateStr()} value={toInputDate(task.deadline)} onChange={(e) => patch({ deadline: e.target.value || null })} />
                : <span className="chip">{task.deadline ? fmtDate(task.deadline) : 'No due date'}</span>}
              {isOverdue(task) && <span className="chip danger" style={{ fontSize: 12.5, fontWeight: 600, padding: '0 12px', borderRadius: 9 }}>Overdue</span>}
            </div></Cap>
          </>
        )}
        <div className="right">{isSub ? <TimerButton task={task} big /> : <span className="xs faint">Time is tracked on work scope ↓</span>}</div>
      </div>
    </>
  );

  const saveEdit = async (c) => {
    const text = editText.trim();
    if (!text) return;
    try {
      const r = await api.patch(`/tasks/${rpTask.id}/comments/${c.id}`, { body: text });
      const upd = (d) => ({ ...d, comments: d.comments.map((x) => (x.id === c.id ? { ...x, ...r } : x)) });
      if (subData) setSubData(upd); else setData(upd);
      setEditingId(null);
      if (r.trelloSyncFailed) toast('Saved, but not updated on Trello', { type: 'warn', message: 'The comment changed here, but the Trello card still shows the old text.' });
    } catch (e) { toast.error('Could not save the comment', e.message); }
  };
  const deleteComment = async (c) => {
    if (!(await confirm({ title: 'Delete this comment?', message: c.trelloCommentId ? 'It is removed here and from the Trello card.' : 'It is removed permanently.', danger: true, confirmLabel: 'Delete' }))) return;
    try {
      const r = await api.del(`/tasks/${rpTask.id}/comments/${c.id}`);
      const upd = (d) => ({ ...d, comments: d.comments.filter((x) => x.id !== c.id) });
      if (subData) setSubData(upd); else setData(upd);
      if (r.trelloSyncFailed) toast('Deleted here, but not on Trello', { type: 'warn', message: 'The Trello card still shows this comment.' });
    } catch (e) { toast.error('Could not delete the comment', e.message); }
  };

  // Trello-style composer (toolbar + Save/Cancel). Same data flow as before: text + optional staged file → addComment().
  const commentComposer = can.track && (
    <div style={{ marginBottom: 16 }}>
      <CommentEditor value={comment} onChange={setComment} onSave={addComment} onCancel={clearPending} onPaste={pasteImage} busy={uploading} hasAttachment={!!pending}
        attach={rpTask.trello?.cardId ? { onPick: pickFile, busy: uploading } : null}
        note={<>
          {!subData && !task.chronosOnly && task.trello?.kind === 'card' && <div className="xs faint">Comments here are also posted on the Trello card.</div>}
          {(subData || task.chronosOnly || task.trello?.kind !== 'card') && <div className="xs faint">Internal: this comment stays in Chronos.</div>}
        </>}>
        {pending && (
          <div className="row" style={{ alignItems: 'center', gap: 10, padding: '8px 12px 0' }}>
            {pending.preview
              ? <img src={pending.preview} alt={pending.file.name} style={{ height: 60, borderRadius: 8, display: 'block' }} />
              : <div className="row" style={{ gap: 6, padding: '6px 10px', borderRadius: 8, background: 'var(--surface-2)', flex: 'none' }}><FileText size={16} /><span className="xs ellipsis" style={{ maxWidth: 140 }}>{pending.file.name}</span></div>}
            <span className="xs faint ellipsis">{pending.preview ? pending.file.name : `${Math.round(pending.file.size / 1024)} KB`}</span>
            <button className="btn ghost icon sm" onClick={clearPending} aria-label="Remove file" title="Remove"><X size={14} /></button>
          </div>
        )}
      </CommentEditor>
    </div>
  );

  return (
    <Drawer onClose={onClose} header={header}>
      <div className="td-cols">
        {/* ---- left: details ---- */}
        <div className="td-left">
          <div className="stack" style={{ gap: 18 }}>
            <LiveTotal task={task} totals={t} />

            {/* ---- time roll-up */}
            <section>
              <div className={`grid gap-3 ${isSub ? 'grid-cols-2' : 'grid-cols-3'}`}>
                <StatTile label="Estimate" value={fmtHM(t.estimate ?? 0)} actions={!isSub && (
                  <>
                    <button type="button" className="btn ghost sm" onClick={() => setEstModal('view')}>View</button>
                    {data.canEditMainEstimate && <button type="button" className="btn ghost sm" onClick={() => setEstModal('edit')}>Edit</button>}
                  </>
                )} />
                {isSub ? <StatTile label="Tracked" value={fmtHM(t.direct)} highlight /> : <StatTile label="Total effort" value={fmtHM(((data.subtasks || []).reduce((n, s) => n + Math.round((s.totals?.direct || 0) / 60), 0) + Math.round((t.direct || 0) / 60)) * 60)} highlight />}
                {!isSub && <StatTile label="Total work scope" value={String(t.subtaskCount || 0)} />}
              </div>
              <div style={{ marginTop: 14 }}><EstimateBar totals={{ ...t, total: t.used }} /></div>
              {estimateUsedUp(task.totals.used ?? task.totals.total, task.totals.estimate) && !['completed', 'cancelled'].includes(task.status) && (
                <div className="callout warn" style={{ marginTop: 12 }}><Info size={16} style={{ flex: 'none', marginTop: 2 }} /><span><b>Estimate fully used.</b> Timer is locked for this task. {data.canEstimate ? 'Increase the estimate (edit ✏️) to allow more tracking.' : 'Ask the owner or project manager to increase the estimate to keep tracking.'}</span></div>
              )}
              {!isSub && t.subtaskCount > 0 && <div className="small muted" style={{ marginTop: 10 }}>Total = direct time on this task + time on its subtasks · {t.subtaskDone}/{t.subtaskCount} subtasks done</div>}
            </section>

            {/* ---- details */}
            <section className="card" style={{ padding: 18 }}>
              <div className="form-grid">
                {isSub ? (
                  <Field label="Assignee" hint="A subtask has exactly one person.">
                    {!data.canReassign ? <div className="row"><Avatar user={task.assignee} size={26} /> {task.assignee?.name || 'Unassigned'}</div> : (
                      <Select value={task.assignee?.id || ''} onChange={(e) => commitAssignee(e.target.value)}>
                        <option value="">Unassigned</option>{members.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
                      </Select>
                    )}
                  </Field>
                ) : null}
                {isSub && (
                <Field label="Due date">
                  {canManage
                    ? <input type="date" className="input" min={dateStr()} value={toInputDate(task.deadline)} onChange={(e) => patch({ deadline: e.target.value || null })} />
                    : <div>{task.deadline ? fmtDate(task.deadline) : '—'}</div>}
                </Field>
                )}
                {isSub && (
                <Field label={isSub ? 'Estimate' : 'Estimate (total of subtasks)'} hint={isSub ? (data.canEstimate ? `Hours planned for this subtask (${fmtHM(task.totals.used ?? task.totals.total)} tracked so far). Use +15 m / +30 m / +1 h to add time.` : task.status === 'completed' ? 'Only the owner can change the hours of completed work.' : undefined) : 'Always the sum of its subtasks. Set the hours on each subtask.'}>
                  {!isSub || !data.canEstimate ? <div>{t.estimate == null ? 'No estimate' : fmtHM(task.estimateSeconds ?? t.estimate)}{!isSub && data.estimateDerived && <span className="faint xs"> · from subtasks</span>}</div> : (
                    <>
                      <DurationInput value={task.estimateSeconds} onChange={() => {}} onCommit={commitEstimate} />
                      {data.canSyncTracked && <label className="row xs" style={{ gap: 6, marginTop: 8 }}>
                        <input type="checkbox" checked={syncTracked} onChange={(e) => setSyncTracked(e.target.checked)} /> Also set tracked time to this value
                      </label>}
                    </>
                  )}
                </Field>
                )}
                {project?.trello && !isSub && (
                  <Field label="Labels" full>
                    <InlineLabels labels={task.labels} value={(task.labels || []).map((l) => l.trelloId).filter(Boolean)}
                      options={project.trello.labels} projectId={project.id} disabled={!canManage}
                      onCommit={(v) => patch({ labelIds: v })} />
                  </Field>
                )}
                {project && !project.trello?.boardId && !isSub && (
                  <Field label="Labels" full>
                    <InlineLabels local labels={task.labels} value={(task.labels || []).map((l) => l.trelloId).filter(Boolean)}
                      options={project.labels || []} projectId={project.id} disabled={!canManage}
                      onCommit={(v) => patch({ labelIds: v })} />
                  </Field>
                )}
                <Field label="Description" full hint={isSub ? 'Internal: never sent to Trello.' : task.trello?.kind === 'card' && !task.chronosOnly ? 'Same as the Trello card. The Work Scope list is built from the subtasks and their points; you edit the text above it.' : data.subtasks.length ? 'Internal: this ticket is not in Trello. The Work Scope list is built from the subtasks and their points; you edit the text above it.' : 'Internal: this ticket is not in Trello.'}>
                  <InlineText multiline rich value={task.description} displayValue={data.cardDescription ?? undefined} disabled={!data.canEditRequirements} emptyLabel="No description" className="desc-scroll"
                    placeholder="Add context, links, details…" onCommit={(v) => patch({ description: v })} />
                </Field>
              </div>
            </section>

            {/* ---- reminders (main tickets): pop-ups for everyone on the ticket and its work scope, Chronos only */}
            {!isSub && <TicketReminders taskId={task.id} status={task.status} me={user} canAdd={user.role !== 'viewer'} canRemoveAll={!!data.canAssign || user.role === 'owner'} />}

            {/* ---- attachments (Trello card files, pulled read-only — upload via the comment box on the right) */}
            {!isSub && task.trello?.kind === 'card' && (
              <section>
                <div className="card-title">
                  <h3>Attachments <span className="faint" style={{ fontWeight: 500 }}>{task.attachments?.length || 0}</span></h3>
                </div>
                {!task.attachments?.length ? (
                  <div className="faint small" style={{ padding: '6px 2px' }}>No files yet. Paste or attach an image from the comment box to add one.</div>
                ) : (
                  <div className="attachment-grid">
                    {task.attachments.map((a) => (
                      <a key={a.trelloId} href={a.url} target="_blank" rel="noreferrer" className="attachment-card">
                        {a.previewUrl ? <TrelloImage url={a.previewUrl} alt={a.name} plain style={{ width: '100%', height: 84, maxHeight: 84, margin: 0, objectFit: 'cover' }} /> : <div className="attachment-icon"><FileText size={22} /></div>}
                        <div className="attachment-meta">
                          <div className="ellipsis small" style={{ fontWeight: 600 }}>{a.name}</div>
                          <div className="xs faint">Added {a.date ? ago(a.date) : 'recently'}</div>
                        </div>
                        <ExternalLink size={13} className="attachment-open" />
                      </a>
                    ))}
                  </div>
                )}
              </section>
            )}

            {/* ---- subtasks */}
            {!isSub && (
              <section>
                <div className="card-title">
                  <h3>Work Scope <span className="faint" style={{ fontWeight: 500 }}>{t.subtaskDone}/{t.subtaskCount}</span></h3>
                  {(canManage || task.assignee?.id === user.id) && <button className="btn sm" onClick={() => setSubOpen(true)}><Plus size={14} /> Add work scope</button>}
                </div>
                {t.subtaskCount > 0 && <div style={{ marginBottom: 10 }}><Progress value={t.progress} thin /></div>}
                {data.subtasks.length > 0 && <div className="xs faint" style={{ margin: '0 0 10px' }}>Each sub task is shown under “Work Scope” in the {task.trello?.kind === 'card' && !task.chronosOnly ? 'Trello description' : 'description'}.</div>}
                {data.subtasks.length === 0 ? (
                  <div className="faint small" style={{ padding: '6px 2px' }}>No work scope yet. Break this task down to assign parts to different teammates and track time on each.</div>
                ) : data.subtasks.map((s) => {
                  const open = activeSubId === s.id;
                  return (
                  <div key={s.id} className={`subpoint ${open ? 'open' : ''}`}>
                    <div className="task-row" style={open ? { background: 'var(--surface-2)' } : undefined} onClick={() => { setActiveSubId(open ? null : s.id); setTab('comments'); }}>
                      <button className={`check ${s.status === 'completed' ? 'on' : ''}`} disabled={!can.track || !(canManage || s.assignee?.id === user.id)}
                        onClick={(e) => { e.stopPropagation(); toggleSub(s); }} aria-label="Toggle complete"><Check size={13} strokeWidth={3} /></button>
                      <div className="grow">
                        <div style={{ fontWeight: 600, textDecoration: s.status === 'completed' ? 'line-through' : 'none', opacity: s.status === 'completed' ? 0.6 : 1 }} className="ellipsis">{s.ticketCode && <span className="ticket">{s.ticketCode}</span>}{s.title}</div>
                        <div className="xs faint">{STATUS[s.status].label}{s.deadline && ` · due ${fmtDate(s.deadline)}`} · Worked <LiveHM base={s.totals.direct} ids={s.id} />{s.totals.estimate != null && ` · Est. ${fmtHM(s.totals.estimate)}`}</div>
                      </div>
                      <Avatar user={s.assignee} size={26} />
                      <TimerButton task={s} />
                      {can.track && (canManage || s.assignee?.id === user.id) && (
                        <span className="row" style={{ gap: 2 }}>
                          <button className="btn ghost icon sm" title="Edit work scope" aria-label="Edit work scope" onClick={(e) => { e.stopPropagation(); setEditSub(s); }}><Pencil size={14} /></button>
                          <button className="btn ghost icon sm" title="Delete work scope" aria-label="Delete work scope" onClick={(e) => { e.stopPropagation(); deleteSub(s); }}><Trash2 size={14} /></button>
                        </span>
                      )}
                    </div>
                    {open && (
                      <div className="stack" style={{ padding: '10px 12px 14px 44px', gap: 10 }}>
                        {!subData ? <Skeleton h={56} /> : (
                          <PointsEditor points={subData.task.points} disabled={!subData.canEditRequirements}
                            onChange={async (v) => { try { const r = await api.patch(`/tasks/${s.id}`, { points: v }); setSubData((d) => ({ ...d, task: r })); bump(); } catch (e) { toast.error('Could not save', e.message); } }} />
                        )}
                      </div>
                    )}
                  </div>
                  );
                })}
              </section>
            )}
          </div>
        </div>

        {/* ---- right: comments and activity (Trello-style side panel) ---- */}
        <div className="td-right">
          <div className="td-right-head">
            {subOnly && <div className="row between" style={{ marginBottom: 10 }}><h3>Work scope time and activity</h3></div>}
            {subData && (
              <div className="row between" style={{ marginBottom: 10, gap: 8 }}>
                <div className="small ellipsis"><b>{subData.task.ticketCode || 'Subtask'}</b> · {subData.task.title}</div>
                <button className="btn ghost sm" onClick={() => setActiveSubId(null)}><X size={13} /> Back to task</button>
              </div>
            )}
            <div className="td-tabs-row">
              <div className="tabs line">
                {!subOnly && <button className={tab === 'comments' ? 'on' : ''} onClick={() => setTab('comments')}>{merged ? 'Comments & activity' : 'Comments'} <span className="n">{rp.comments.length}</span></button>}
                <button className={effTab === 'time' ? 'on' : ''} onClick={() => setTab('time')}>Time <span className="n">{rp.entries.length}</span></button>
                {!merged && <button className={effTab === 'activity' ? 'on' : ''} onClick={() => setTab('activity')}>Activity</button>}
              </div>
              {merged && effTab === 'comments' && <button type="button" className="td-link" onClick={() => setHideDetails((v) => !v)}>{hideDetails ? 'Show details' : 'Hide details'}</button>}
            </div>
          </div>

          <div className="td-right-scroll">
            {effTab === 'comments' && (
              <>
                {commentComposer}
                <div className="stack">
                  {feed.length === 0 && <div className="faint small">No comments yet. Start the conversation.</div>}
                  {feed.map((it) => it.kind === 'event' ? (
                    <div key={it.key} className="row" style={{ alignItems: 'flex-start' }}>
                      <Avatar user={it.a.actor || { name: '?' }} size={32} />
                      <div style={{ flex: 1, minWidth: 0, paddingTop: 2 }}>
                        <div className="small">{it.a.source === 'trello' ? <><b>{it.a.actor?.name}</b> {it.a.summary}</> : <>{it.a.actor?.name && <b>{it.a.actor.name}</b>} {it.a.summary}</>}</div>
                        <div className="xs faint">{ago(it.at)}{it.a.source === 'trello' ? ' · Trello' : ''}</div>
                      </div>
                    </div>
                  ) : (
                    <div key={it.key} className="row" style={{ alignItems: 'flex-start' }}>
                      <Avatar user={it.c.user} size={32} />
                      <div className="card" style={{ padding: '10px 14px', flex: 1, minWidth: 0, borderRadius: 14 }}>
                        <div className="row small">
                          <b>{it.c.user?.name || it.c.trelloAuthorName || 'Trello'}</b>
                          {it.c.source === 'trello' && <Badge color="#0079bf" dot={false}>via Trello</Badge>}
                          {it.c.source !== 'trello' && it.c.trelloCommentId && <Badge color="#0079bf" dot={false}>on Trello</Badge>}
                          <span className="faint">{ago(it.c.createdAt)}{it.c.editedAt ? ' · edited' : ''}</span>
                        </div>
                        {editingId === it.c.id ? (
                          <div className="stack" style={{ gap: 8, marginTop: 8 }}>
                            <textarea className="input" rows={3} autoFocus value={editText} onChange={(e) => setEditText(e.target.value)} />
                            <div className="row"><button className="btn sm primary" disabled={!editText.trim()} onClick={() => saveEdit(it.c)}>Save</button><button className="btn sm ghost" onClick={() => setEditingId(null)}>Cancel</button></div>
                          </div>
                        ) : <CommentBody text={it.c.body} />}
                        {editingId !== it.c.id && it.c.source !== 'trello' && (it.c.user?.id === user.id || user.role === 'owner') && (
                          <div className="row xs faint" style={{ gap: 6, marginTop: 6 }}>
                            {it.c.user?.id === user.id && <><button type="button" className="link" onClick={() => { setEditingId(it.c.id); setEditText(it.c.body); }}>Edit</button><span>•</span></>}
                            <button type="button" className="link" onClick={() => deleteComment(it.c)}>Delete</button>
                          </div>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </>
            )}

            {/* Add time by hand: on your own subtask, or anyone's for the admin. No approval step. */}
            {effTab === 'time' && (isSub || subData) && rpTask.assignee && (user.role === 'owner' || rpTask.assignee.id === user.id) && can.track && <div className="row" style={{ marginBottom: 10 }}><button className="btn sm" onClick={() => setLogOpen(true)}><PenLine size={14} /> Add time</button></div>}
            {effTab === 'time' && (rp.entries.length === 0 ? <Empty icon={Clock} title="No time tracked yet">Start the timer on a work scope item to record time.</Empty> : rp.entries.map((e) => (
              <div key={e.id} className="entry" style={{ '--pc': e.user.color }}>
                <div className="bar" />
                <div className="grow" style={{ minWidth: 0 }}>
                  <div className="row small between">
                    <div className="row small" style={{ minWidth: 0 }}><Avatar user={e.user} size={22} /><b className="ellipsis">{e.user.name}</b></div>
                    <div className="row" style={{ gap: 6, flex: 'none' }}>
                      <b className="tnum">{fmtHM(e.durationSeconds)}</b>
                      {(user.role === 'owner' || e.user.id === user.id) && <button className="btn ghost icon sm" onClick={() => setEditEntry(e)} aria-label="Edit tracked time" title="Edit tracked time"><Pencil size={14} /></button>}
                    </div>
                  </div>
                  <div className="row wrap xs faint" style={{ marginTop: 4, gap: 6 }}>
                    <span>{fmtDay(e.workDate)}</span>
                    {e.task.id !== rpTask.id && <span className="chip">↳ {e.task.title}</span>}
                    {e.source === 'manual' && <span className="chip">manual</span>}
                    {e.overlap && <span className="chip warn">overlap</span>}
                  </div>
                  {e.description && <div className="xs muted ellipsis" style={{ marginTop: 4 }}>{e.description}</div>}
                </div>
              </div>
            )))}

            {effTab === 'activity' && (rp.activity.length === 0 ? <div className="faint small">No recorded activity yet.</div> : (
              <div className="timeline">
                {rp.activity.map((a) => <div key={a.id} className="ev"><div className="small">{a.source === 'trello' ? <><b>{a.actor?.name}</b> {a.summary}</> : a.summary}</div><div className="xs faint">{a.source === 'trello' ? <>Trello · {ago(a.createdAt)}</> : <>{a.actor?.name} · {ago(a.createdAt)}</>}</div></div>)}
              </div>
            ))}
          </div>
        </div>
      </div>

      {copyOpen && task.ticketNumber && <CopyCardNumberModal task={task} onClose={() => setCopyOpen(false)} />}
      {estModal === 'view' && <EstimateHistoryModal history={data.estimateHistory || []} onClose={() => setEstModal(null)} />}
      {estModal === 'edit' && <EstimateEditModal task={task} manual={!!task.estimateManual} onClose={() => setEstModal(null)} onSave={async (v) => { const r = await patch({ estimateSeconds: v }, { successMsg: v == null ? 'Estimate is the total of the subtasks again' : 'Estimate updated' }); if (r) reload(); else throw new Error('save failed'); }} />}
      {logOpen && <TimeEntryModal task={rpTask} onClose={() => setLogOpen(false)} onSaved={() => { bump(); }} />}
      {editEntry && <TimeEntryModal entry={editEntry} onClose={() => setEditEntry(null)} onSaved={() => { bump(); }} />}
      {editSub && <SubtaskEditModal sub={editSub} members={members} canAssign={canManage} onClose={() => setEditSub(null)} onSaved={() => { setEditSub(null); bump(); }} />}
      {subOpen && <TaskFormModal parent={task} trello={project?.trello} members={members} onClose={() => setSubOpen(false)} onSaved={(created) => { showNewSub(created); bump(); }} />}
    </Drawer>
  );
}
