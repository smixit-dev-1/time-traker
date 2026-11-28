import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { useStickyState } from '../sticky';
import { createPortal } from 'react-dom';
import { AlertTriangle, CalendarClock, CheckCircle2, ChevronRight, Clock3, Hourglass, Info, MousePointerClick, X } from 'lucide-react';
import { Avatar, Avatars, Empty, Select } from '../ui';
import { STATUS, addDaysStr, dateStr, fmtDate, ticketLabel, weekStart } from '../format';

// Waterfall delay view of a project, as a calendar: every day is a column, every ticket with a due date is a row.
// The cells from the day a ticket was created to its due date are coloured as the plan; the cells after the due date,
// up to the day it was finished (or today while it is still open), are coloured as the delay.
// Read-only and self-contained: it only uses the tasks the project page has already loaded.

const DAY = 86400000;
const CELL = 30; // px per day column
const NAME_W = 300; // px for the ticket column (code, title and the assigned people)
const DELAY_W = 92; // px for the delay column
const dayOf = (d) => new Date(`${dateStr(new Date(d))}T00:00:00`).getTime(); // local calendar day, so times of day never shift a cell
const daysBetween = (a, b) => Math.round((b - a) / DAY);
const strDay = (s) => (s ? new Date(`${s}T00:00:00`).getTime() : null); // 'YYYY-MM-DD' -> local midnight
// quick date-range picks: [key, label, () => [from, to]] as 'YYYY-MM-DD' ('' = open end)
const RANGES = [
  ['all', 'All dates', () => ['', '']],
  ['week', 'This week', () => [weekStart(), addDaysStr(weekStart(), 6)]],
  ['month', 'This month', () => { const n = new Date(); return [dateStr().slice(0, 8) + '01', dateStr(new Date(n.getFullYear(), n.getMonth() + 1, 0))]; }],
  ['last30', 'Last 30 days', () => [addDaysStr(dateStr(), -29), dateStr()]],
  ['next30', 'Next 30 days', () => [dateStr(), addDaysStr(dateStr(), 29)]],
];
const MONTH = new Intl.DateTimeFormat(undefined, { month: 'short', year: 'numeric' });
const WEEKDAY = new Intl.DateTimeFormat(undefined, { weekday: 'narrow' });

function rowOf(t, today) {
  const due = dayOf(t.deadline);
  const start = Math.min(dayOf(t.createdAt || t.deadline), due);
  const done = t.status === 'completed';
  const end = done ? Math.max(start, dayOf(t.completedAt || t.updatedAt || t.deadline)) : today;
  const late = Math.max(0, daysBetween(due, end));
  const state = done ? (late ? 'finished_late' : 'finished') : late ? 'late' : 'on_track';
  return { t, start, due, end, late, state, left: done ? 0 : Math.max(0, daysBetween(today, due)) };
}

const STATE = {
  late: { label: 'Late (still open)', color: 'var(--danger)' },
  finished_late: { label: 'Finished late', color: 'var(--warn, #e08a2b)' },
  finished: { label: 'Finished on time', color: 'var(--success)' },
  on_track: { label: 'Planned (start → due)', color: 'var(--primary)' },
};

// hover / focus feedback for the calendar rows (the cells have their own inline colours, so the hover is drawn as an overlay)
const WF_CSS = `
.wf-row:hover .wf-name, .wf-row:hover .wf-delay { background: var(--surface-2) !important; }
.wf-row:hover .wf-cell { box-shadow: inset 0 0 0 999px color-mix(in srgb, var(--primary) 7%, transparent); }
.wf-row:focus-visible { outline: 2px solid var(--primary); outline-offset: -2px; }
.wf-name, .wf-delay { transition: background 0.12s; }
.wf-row .wf-name > *, .wf-row .wf-delay > *, .wf-row .wf-bars { transition: opacity 0.15s, filter 0.15s; }
.wf-row.wf-dim .wf-name > *, .wf-row.wf-dim .wf-delay > * { opacity: 0.4; }
.wf-row.wf-dim .wf-bars { opacity: 0.22; filter: grayscale(0.6); }
.wf-row.wf-hit .wf-name { box-shadow: inset 3px 0 0 var(--primary), inset 0 0 0 999px color-mix(in srgb, var(--primary) 7%, transparent); }
.wf-dates { display: inline-flex; align-items: center; gap: 4px; padding: 0 4px 0 10px; border: 1px solid var(--border-strong); border-radius: 10px; background: var(--surface-solid); transition: border-color 0.15s, box-shadow 0.15s; }
.wf-dates:focus-within { border-color: var(--primary); box-shadow: 0 0 0 3px color-mix(in srgb, var(--primary) 18%, transparent); }
.wf-dates input.input { border: 0 !important; background: transparent !important; box-shadow: none !important; padding-left: 4px; padding-right: 4px; }
.wf-dates .wf-lbl { font-size: 11px; font-weight: 700; letter-spacing: 0.04em; text-transform: uppercase; color: var(--text-3); }
.wf-panel { background: var(--surface-solid); border: 1px solid var(--border-strong); border-radius: 14px; box-shadow: 0 1px 2px rgba(0,0,0,0.05); }
.wf-panel-row { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 14px 22px; padding: 14px 16px; }
.wf-panel-row + .wf-panel-row { border-top: 1px solid var(--border); }
.wf-field { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.wf-flabel { font-size: 10.5px; font-weight: 700; letter-spacing: 0.07em; text-transform: uppercase; color: var(--text-3); }
.wf-seg { display: inline-flex; padding: 3px; gap: 2px; border: 1px solid var(--border-strong); border-radius: 10px; background: var(--surface-2); }
.wf-seg button { height: 28px; padding: 0 12px; border: 0; border-radius: 7px; background: transparent; color: var(--text-2); font-size: 12.5px; font-weight: 600; white-space: nowrap; cursor: pointer; transition: background 0.15s, color 0.15s; }
.wf-seg button:hover:not(:disabled) { color: var(--text); }
.wf-seg button.on { background: var(--surface-solid); color: var(--primary); box-shadow: 0 1px 3px rgba(0,0,0,0.12); }
.wf-seg button:disabled { opacity: 0.45; cursor: not-allowed; }
.wf-seg button:focus-visible { outline: 2px solid var(--primary); outline-offset: 1px; }
.wf-stats { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; }
@media (max-width: 900px) { .wf-stats { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
.wf-stat { display: flex; align-items: center; gap: 12px; padding: 10px 14px; border: 1px solid var(--border); border-radius: 12px; background: var(--surface-solid); }
.wf-stat-ic { width: 34px; height: 34px; border-radius: 10px; display: inline-flex; align-items: center; justify-content: center; flex: none; }
.wf-stat small { display: block; font-size: 11px; font-weight: 600; color: var(--text-3); letter-spacing: 0.02em; }
.wf-stat b { display: block; font-size: 20px; line-height: 1.15; font-weight: 750; }
.wf-caret { width: 20px; height: 20px; padding: 0; border: 0; border-radius: 6px; background: transparent; color: var(--text-2); display: inline-flex; align-items: center; justify-content: center; flex: none; cursor: pointer; }
.wf-caret:hover { background: var(--surface-2); color: var(--text); }
.wf-caret:focus-visible { outline: 2px solid var(--primary); outline-offset: 1px; }
.wf-caret svg { transition: transform 0.15s; }
.wf-day { cursor: pointer; }
.wf-day:hover { box-shadow: inset 0 0 0 999px color-mix(in srgb, var(--primary) 9%, transparent); }
.wf-day:focus-visible { outline: 2px solid var(--primary); outline-offset: -2px; }
`;

const DAY_FMT = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
/** Is the ticket "running" on day d: from its start to its due date, and on through the delay (a ticket finished on time stops on the day it was finished). */
const covers = (r, d) => d >= r.start && d <= (r.state === 'finished' ? r.end : Math.max(r.due, r.end));
const lateOn = (r, d) => r.late > 0 && d > r.due && d <= r.end;

const TIP_W = 300;
const TIP_STATE = { late: 'Late', finished_late: 'Finished late', finished: 'On time', on_track: 'On track' };

/** The hover card for a calendar row. It keeps its own state, so moving the mouse never re-renders the calendar. */
const WfTooltip = forwardRef(function WfTooltip(_props, ref) {
  const [tip, setTip] = useState(null); // { r, x, y }
  const box = useRef(null);
  useImperativeHandle(ref, () => ({
    show: (r, e) => setTip({ r, x: e.clientX, y: e.clientY }), // called on enter and on every move (so it comes back after a scroll hid it)
    hide: () => setTip(null),
  }), []);
  useEffect(() => {
    if (!tip) return undefined;
    const off = () => setTip(null); // a scrolled page would leave the card behind
    window.addEventListener('scroll', off, true);
    return () => window.removeEventListener('scroll', off, true);
  }, [!!tip]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!tip || typeof document === 'undefined') return null;

  const { r } = tip;
  const st = STATE[r.state];
  const tone = r.state === 'on_track' ? STATE.on_track.color : st.color;
  const assigned = [r.t.assignee, ...(r.t.collaborators || [])].filter((u, i, a) => u && a.findIndex((x) => x?.id === u.id) === i);
  const finished = r.state === 'finished' || r.state === 'finished_late';
  const delay = r.late
    ? { text: `${r.late} day${r.late === 1 ? '' : 's'} late`, color: st.color }
    : finished ? { text: r.due > r.end ? `${daysBetween(r.end, r.due)} day${daysBetween(r.end, r.due) === 1 ? '' : 's'} early` : 'On the due date', color: STATE.finished.color }
      : { text: r.left === 0 ? 'Due today' : `${r.left} day${r.left === 1 ? '' : 's'} left`, color: r.left === 0 ? 'var(--warn, #e08a2b)' : 'var(--text-2)' };
  const status = STATUS[r.t.status];

  // keep the card on screen: flip to the left of / above the cursor near the edges
  const h = box.current?.offsetHeight || 230;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const left = tip.x + 16 + TIP_W > vw - 8 ? Math.max(8, tip.x - 16 - TIP_W) : tip.x + 16;
  const top = tip.y + 18 + h > vh - 8 ? Math.max(8, tip.y - 12 - h) : tip.y + 18;

  const line = (label, value) => (
    <div style={{ display: 'contents' }}>
      <span style={{ color: 'var(--text-3)', fontSize: 11.5 }}>{label}</span>
      <span style={{ fontSize: 12, fontWeight: 600, minWidth: 0 }}>{value}</span>
    </div>
  );
  return createPortal(
    <div ref={box} role="tooltip" style={{ position: 'fixed', left, top, width: TIP_W, zIndex: 1000, pointerEvents: 'none', background: 'var(--surface-solid)', color: 'var(--text)', border: '1px solid var(--border-strong)', borderRadius: 12, boxShadow: '0 12px 32px -8px rgba(0,0,0,0.35), 0 2px 6px rgba(0,0,0,0.12)', overflow: 'hidden', fontFamily: 'inherit' }}>
      <div style={{ height: 3, background: tone }} />
      <div style={{ padding: '10px 12px 8px', display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-3)', whiteSpace: 'nowrap' }}>{ticketLabel(r.t)}</span>
          <span style={{ marginLeft: 'auto', fontSize: 10.5, fontWeight: 700, padding: '2px 8px', borderRadius: 99, color: tone, background: `color-mix(in srgb, ${tone} 14%, transparent)`, whiteSpace: 'nowrap' }}>{TIP_STATE[r.state]}</span>
        </div>
        <div style={{ fontSize: 13, fontWeight: 700, lineHeight: 1.35, display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>{r.t.title}</div>
      </div>
      <div style={{ padding: '8px 12px 10px', borderTop: '1px solid var(--border)', display: 'grid', gridTemplateColumns: '78px minmax(0, 1fr)', columnGap: 10, rowGap: 7, alignItems: 'center' }}>
        {line('Assigned', assigned.length
          ? <span style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}><Avatars users={assigned} max={3} size={18} /><span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{assigned.map((u) => u.name).join(', ')}</span></span>
          : <span style={{ color: 'var(--text-3)', fontWeight: 500 }}>Unassigned</span>)}
        {status && line('Status', <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><span style={{ width: 7, height: 7, borderRadius: 99, background: status.color }} />{status.label}</span>)}
        {line('Start', fmtDate(r.start))}
        {line('Due', fmtDate(r.due))}
        {line('Finished', finished ? fmtDate(r.end) : <span style={{ color: 'var(--text-3)', fontWeight: 500 }}>Still open</span>)}
        {line('Delay', <span style={{ color: delay.color, fontWeight: 700 }}>{delay.text}</span>)}
      </div>
      <div style={{ padding: '7px 12px', borderTop: '1px solid var(--border)', background: 'color-mix(in srgb, var(--surface-2) 60%, transparent)', display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, color: 'var(--text-3)' }}>
        <MousePointerClick size={12} /> Click to open the ticket
      </div>
    </div>,
    document.body,
  );
});

export default function Waterfall({ all, people, me, onOpen, storeKey = 'waterfall' }) {
  const today = dayOf(new Date());
  const [defaultWho] = useState(() => (people.some((m) => m.id === me.id) || all.some((t) => t.assignee?.id === me.id) ? me.id : '')); // where "Clear filters" goes back to
  // filters are remembered until logout (see sticky.js)
  const [who, setWho] = useStickyState(`${storeKey}.who`, defaultWho);
  const [lateOnly, setLateOnly] = useStickyState(`${storeKey}.late`, false);
  const [range, setRange] = useStickyState(`${storeKey}.range`, { key: 'all', from: '', to: '' }); // date range filter ('' = open end)
  const [focusDay, setFocusDay] = useState(null); // a day picked in the calendar header: only the tickets running that day stay highlighted
  // Subtasks shown under their main task or collapsed: a mode for all tasks, plus the tasks opened / closed by hand against it
  const [subMode, setSubMode] = useStickyState(`${storeKey}.subs`, 'with'); // 'with' (subtasks shown) | 'main' (main tasks only)
  const [flipped, setFlipped] = useState(() => new Set()); // main-task ids toggled by hand against subMode
  const isCollapsed = (id) => (subMode === 'main') !== flipped.has(id);
  const toggleGroup = (id) => setFlipped((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const setAllSubs = (mode) => { setSubMode(mode); setFlipped(new Set()); };
  const fromMs = strDay(range.from);
  const toMs = strDay(range.to);
  const scroller = useRef(null);
  const tipRef = useRef(null); // the hover card (see WfTooltip)
  const pickRange = (key) => { const [from, to] = RANGES.find((x) => x[0] === key)[2](); setRange({ key, from, to }); };
  const setEnd = (k) => (e) => setRange((r) => ({ ...r, key: e.target.value || r[k === 'from' ? 'to' : 'from'] ? '' : 'all', [k]: e.target.value }));
  const filtered = who !== defaultWho || lateOnly || !!range.from || !!range.to || focusDay != null;
  const clearFilters = () => { setWho(defaultWho); setLateOnly(false); setRange({ key: 'all', from: '', to: '' }); setFocusDay(null); };

  const { groups, stats, noDue } = useMemo(() => {
    const live = all.filter((t) => t.status !== 'cancelled');
    const subsOf = (id) => live.filter((s) => s.parent === id);
    const involves = (t) => !who || t.assignee?.id === who || (t.collaborators || []).some((c) => c.id === who);
    // a ticket is in the range when any part of it (start → due → finished / today) falls inside it
    const inRange = (r) => (fromMs == null || Math.max(r.due, r.end) >= fromMs) && (toMs == null || r.start <= toMs);
    const out = [];
    let missing = 0;
    live.filter((t) => !t.parent).forEach((t) => {
      const subs = subsOf(t.id).filter((s) => s.deadline && (!who || s.assignee?.id === who)).map((s) => rowOf(s, today)).filter(inRange);
      const mine = involves(t);
      if (mine && !t.deadline) missing += 1;
      const mainRow = mine && t.deadline ? rowOf(t, today) : null;
      const main = mainRow && inRange(mainRow) ? mainRow : null;
      if (!main && !subs.length) return;
      out.push({ main, subs, parent: t });
    });
    const s = { late: 0, finished_late: 0, finished: 0, on_track: 0, days: 0 };
    out.flatMap((g) => [g.main, ...g.subs].filter(Boolean)).forEach((r) => { s[r.state] += 1; s.days += r.late; });
    // worst first: open and late, then finished late, then the rest by due date
    const rank = (g) => Math.max(...[g.main, ...g.subs].filter(Boolean).map((r) => (r.state === 'late' ? 1e6 : r.state === 'finished_late' ? 5e5 : 0) + r.late));
    const firstDue = (g) => g.main?.due ?? g.subs[0]?.due ?? 0;
    out.sort((a, b) => rank(b) - rank(a) || firstDue(a) - firstDue(b));
    return { groups: out, stats: s, noDue: missing };
  }, [all, who, today, fromMs, toMs]);

  const shown = lateOnly
    ? groups.map((g) => ({ ...g, main: g.main && g.main.late ? g.main : null, subs: g.subs.filter((r) => r.late) })).filter((g) => g.main || g.subs.length)
    : groups;

  // the calendar's days: from the earliest start to the latest due / finish date (always including today), with a little room on both sides.
  // With a date range picked, the calendar shows exactly that range (an open end still follows the tickets).
  const days = useMemo(() => {
    const rows = shown.flatMap((g) => [g.main, ...g.subs].filter(Boolean));
    let lo = fromMs ?? Math.min(today, ...rows.map((r) => r.start)) - 2 * DAY;
    let hi = toMs ?? Math.max(today, ...rows.map((r) => Math.max(r.due, r.end))) + 3 * DAY;
    if (hi < lo) [lo, hi] = [hi, lo];
    const out = [];
    for (let d = dayOf(lo); d <= hi; d = dayOf(d + DAY * 1.5)) out.push(d); // dayOf + 1.5 days keeps the step right across daylight-saving changes
    return out;
  }, [shown, today, fromMs, toMs]);

  // the picked day (ignored once it is outside the calendar, e.g. after the date range changes) and what runs on it
  const focus = focusDay != null && days.includes(focusDay) ? focusDay : null;
  const focusInfo = useMemo(() => {
    if (focus == null) return null;
    const rows = shown.flatMap((g) => [g.main, ...g.subs].filter(Boolean));
    return { running: rows.filter((r) => covers(r, focus)).length, late: rows.filter((r) => lateOn(r, focus)).length, due: rows.filter((r) => r.due === focus).length };
  }, [focus, shown]);
  const pickDay = (d) => setFocusDay((cur) => (cur === d ? null : d));

  // month bands for the header
  const months = useMemo(() => {
    const out = [];
    days.forEach((d) => {
      const k = MONTH.format(d);
      if (out.length && out[out.length - 1].k === k) out[out.length - 1].n += 1;
      else out.push({ k, n: 1 });
    });
    return out;
  }, [days]);

  // open with today in view
  const todayIdx = days.indexOf(today);
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    el.scrollLeft = todayIdx >= 0 ? Math.max(0, NAME_W + todayIdx * CELL - el.clientWidth / 2) : 0; // today not in the range: start at the range's first day
  }, [todayIdx, who, lateOnly, fromMs, toMs]);

  const cols = `${NAME_W}px ${DELAY_W}px repeat(${days.length}, ${CELL}px)`;
  const stickyName = { position: 'sticky', left: 0, zIndex: 2, background: 'var(--surface-solid)' };
  const stickyDelay = { position: 'sticky', left: NAME_W, zIndex: 2, background: 'var(--surface-solid)', borderRight: '1px solid var(--border-strong)', boxShadow: '6px 0 8px -6px rgba(0,0,0,0.2)' };
  const isWeekend = (d) => [0, 6].includes(new Date(d).getDay());

  // the collapse arrow in front of a main task (an empty slot when it has no subtasks, so the codes stay lined up)
  const Caret = ({ g }) => {
    if (!g?.subs.length) return <span aria-hidden="true" style={{ width: 20, flex: 'none' }} />;
    const open = !isCollapsed(g.parent.id);
    const label = `${open ? 'Hide' : 'Show'} ${g.subs.length} subtask${g.subs.length === 1 ? '' : 's'}`;
    const stop = (e) => e.stopPropagation(); // the row itself opens the ticket
    return (
      <button type="button" className="wf-caret" aria-expanded={open} aria-label={label} title={label}
        onClick={(e) => { stop(e); toggleGroup(g.parent.id); }} onKeyDown={stop} onMouseEnter={() => tipRef.current?.hide()} onMouseMove={stop}>
        <ChevronRight size={15} strokeWidth={2.5} style={{ transform: open ? 'rotate(90deg)' : 'none' }} />
      </button>
    );
  };

  const Row = ({ r, sub, group }) => {
    const st = STATE[r.state];
    const open = () => onOpen(r.t.id);
    const assigned = [r.t.assignee, ...(r.t.collaborators || [])].filter((u, i, a) => u && a.findIndex((x) => x?.id === u.id) === i); // assignee first, no duplicates
    const chip = r.late
      ? { text: `+${r.late}d late`, color: st.color }
      : r.state === 'finished' ? { text: 'On time', color: STATE.finished.color }
        : r.left === 0 ? { text: 'Due today', color: 'var(--warn, #e08a2b)' }
          : { text: `${r.left}d left`, color: STATE.on_track.color };
    const barBg = (k) => {
      if (k === 'plan') return `linear-gradient(180deg, color-mix(in srgb, ${STATE.on_track.color} 72%, #fff), ${STATE.on_track.color})`;
      if (k === 'done') return `linear-gradient(180deg, color-mix(in srgb, ${STATE.finished.color} 72%, #fff), ${STATE.finished.color})`;
      return `repeating-linear-gradient(135deg, ${st.color} 0 7px, color-mix(in srgb, ${st.color} 80%, #000) 7px 14px)`; // delay: striped, so lateness stands out
    };
    // Bars are drawn as ONE continuous piece per part (not one piece per day cell), so no day line or stripe seam cuts through them.
    const first = days[0];
    const last = days[days.length - 1];
    const seg = (a, b, kind) => {
      const A = Math.max(a, first);
      const B = Math.min(b, last);
      if (A > B) return null;
      return { kind, x: daysBetween(first, A) * CELL, w: (daysBetween(A, B) + 1) * CELL, clipL: a < first, clipR: b > last };
    };
    const segs = (r.state === 'finished'
      ? [seg(r.start, r.end, 'done'), seg(r.end + DAY, r.due, 'spare')]
      : [seg(r.start, r.due, 'plan'), r.late ? seg(r.due + DAY, r.end, 'delay') : null]).filter(Boolean);
    const joined = segs.some((s) => s.kind === 'plan') && segs.some((s) => s.kind === 'delay'); // plan and delay meet at the due date
    const dueIn = r.due >= first && r.due <= last;
    return (
      <div className={`wf-row${focus == null ? '' : covers(r, focus) ? ' wf-hit' : ' wf-dim'}`} role="button" tabIndex={0} onClick={open} onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && open()}
        onMouseEnter={(e) => tipRef.current?.show(r, e)} onMouseMove={(e) => tipRef.current?.show(r, e)} onMouseLeave={() => tipRef.current?.hide()} onMouseDown={() => tipRef.current?.hide()}
        aria-label={`${ticketLabel(r.t)} ${r.t.title}. Start ${fmtDate(r.start)} · Due ${fmtDate(r.due)}${r.state.startsWith('finished') ? ` · Finished ${fmtDate(r.end)}` : ''}${r.late ? ` · ${r.late} day${r.late === 1 ? '' : 's'} late` : ''}`}
        style={{ display: 'grid', gridTemplateColumns: cols, cursor: 'pointer', borderBottom: '1px solid var(--border)', position: 'relative' }}>
        <div className="wf-name row" style={{ ...stickyName, gap: 8, padding: `10px 10px 10px ${sub ? 58 : 12}px`, minWidth: 0 }}>
          {!sub && <Caret g={group} />}
          {sub && <span aria-hidden="true" style={{ position: 'absolute', left: 43, top: 0, bottom: '50%', width: 9, borderLeft: '2px solid var(--border-strong)', borderBottom: '2px solid var(--border-strong)', borderBottomLeftRadius: 7 }} />}
          <span aria-hidden="true" style={{ width: 8, height: 8, borderRadius: 99, background: r.late ? st.color : r.state === 'finished' ? STATE.finished.color : STATE.on_track.color, flex: 'none' }} />
          <span className="xs faint" style={{ whiteSpace: 'nowrap', fontWeight: 600 }}>{ticketLabel(r.t)}</span>
          <span className={`ellipsis ${sub ? 'small muted' : 'small'}`} style={{ fontWeight: sub ? 500 : 650, flex: '1 1 auto', minWidth: 0 }}>{r.t.title}</span>
          {/* assigned people: the assignee first, then collaborators (hover an avatar for the name) */}
          <span style={{ flex: 'none', marginLeft: 'auto', display: 'inline-flex' }}>
            {assigned.length ? <Avatars users={assigned} max={3} size={22} /> : <Avatar user={null} size={22} />}
          </span>
        </div>
        <div className="wf-delay" style={{ ...stickyDelay, display: 'flex', alignItems: 'center', justifyContent: 'flex-end', padding: '0 10px' }}>
          <span style={{ fontSize: 11, fontWeight: 700, padding: '3px 9px', borderRadius: 999, whiteSpace: 'nowrap', color: chip.color, background: `color-mix(in srgb, ${chip.color} 13%, transparent)` }}>{chip.text}</span>
        </div>
        {days.map((d) => (
          <div key={d} className="wf-cell" style={d === focus
            ? { background: 'color-mix(in srgb, var(--primary) 11%, transparent)', borderLeft: '1px solid color-mix(in srgb, var(--primary) 45%, transparent)', borderRight: '1px solid color-mix(in srgb, var(--primary) 45%, transparent)' }
            : { background: d === today ? 'color-mix(in srgb, var(--danger) 7%, transparent)' : isWeekend(d) ? 'color-mix(in srgb, var(--surface-2) 60%, transparent)' : undefined, borderLeft: '1px solid color-mix(in srgb, var(--border) 28%, transparent)' }} />
        ))}
        {/* the bars: one layer over the day columns; it slides under the sticky ticket / delay columns when scrolled */}
        <div className="wf-bars" aria-hidden="true" style={{ position: 'absolute', top: 0, bottom: 0, left: NAME_W + DELAY_W, width: days.length * CELL, zIndex: 1, pointerEvents: 'none' }}>
          {segs.map((s) => {
            const padL = s.clipL || (joined && s.kind === 'delay') ? 0 : 3;
            const padR = s.clipR || (joined && s.kind === 'plan') ? 0 : 3;
            const rL = s.clipL || (joined && s.kind === 'delay') ? 0 : 9;
            const rR = s.clipR || (joined && s.kind === 'plan') ? 0 : 9;
            if (s.kind === 'spare') {
              return <div key={s.kind} style={{ position: 'absolute', top: 10, bottom: 10, left: s.x, width: s.w - padR, border: '1.5px dashed color-mix(in srgb, var(--success) 70%, transparent)', borderLeft: 0, borderRadius: `0 ${rR}px ${rR}px 0`, boxSizing: 'border-box' }} />;
            }
            return (
              <div key={s.kind} style={{ position: 'absolute', top: 9, bottom: 9, left: s.x + padL, width: s.w - padL - padR, background: barBg(s.kind), opacity: s.kind === 'plan' && r.late ? 0.6 : 1,
                boxShadow: '0 1px 3px rgba(0,0,0,0.18)', borderRadius: `${rL}px ${rR}px ${rR}px ${rL}px`, display: 'flex', alignItems: 'center', overflow: 'hidden' }}>
                {s.kind === 'delay' && !s.clipL && <span style={{ paddingLeft: 9, color: '#fff', fontSize: 10.5, fontWeight: 800, whiteSpace: 'nowrap', textShadow: '0 1px 1px rgba(0,0,0,0.4)' }}>+{r.late}d</span>}
              </div>
            );
          })}
          {dueIn && (
            <div title="Due date" style={{ position: 'absolute', top: '50%', left: (daysBetween(first, r.due) + 1) * CELL, width: 10, height: 10, transform: 'translate(-50%, -50%)', borderRadius: 99, background: 'var(--surface-solid)', border: '2.5px solid var(--text)', boxSizing: 'border-box', boxShadow: '0 1px 3px rgba(0,0,0,0.3)', zIndex: 1 }} />
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="stack" style={{ gap: 14 }}>
      {/* the view's own styles: always rendered (also when there is nothing to draw), so the filters and cards are never unstyled */}
      <style>{WF_CSS}</style>
      {/* 1. filters: one panel, each control with its own label */}
      <div className="wf-panel">
        <div className="wf-panel-row">
          <div className="wf-field">
            <span className="wf-flabel">Person</span>
            <Select className="sm" style={{ width: 190 }} value={who} onChange={(e) => setWho(e.target.value)} aria-label="Person">
              <option value="">Everyone</option>
              {people.map((m) => <option key={m.id} value={m.id}>{m.id === me.id ? `${m.name} (me)` : m.name}</option>)}
            </Select>
          </div>
          <div className="wf-field">
            <span className="wf-flabel">Show</span>
            <div className="wf-seg" role="group" aria-label="Show">
              <button className={!lateOnly ? 'on' : ''} aria-pressed={!lateOnly} onClick={() => setLateOnly(false)}>All</button>
              <button className={lateOnly ? 'on' : ''} aria-pressed={lateOnly} onClick={() => setLateOnly(true)}>Late only</button>
            </div>
          </div>
          {(() => {
            // highlighted only when every main task (with subtasks) on screen is in that state; a mix highlights neither
            const ids = shown.filter((g) => g.subs.length).map((g) => g.parent.id);
            const none = !ids.length;
            const allOpen = !none && ids.every((id) => !isCollapsed(id));
            const allShut = !none && ids.every((id) => isCollapsed(id));
            return (
              <div className="wf-field">
                <span className="wf-flabel">Subtasks</span>
                <div className="wf-seg" role="group" aria-label="Subtasks">
                  <button className={allOpen ? 'on' : ''} aria-pressed={allOpen} disabled={none} onClick={() => setAllSubs('with')} title={none ? 'No subtasks to show' : 'Show every main task with its subtasks'}>With subtasks</button>
                  <button className={allShut ? 'on' : ''} aria-pressed={allShut} disabled={none} onClick={() => setAllSubs('main')} title={none ? 'No subtasks to hide' : 'Show only the main tasks'}>Main tasks only</button>
                </div>
              </div>
            );
          })()}
          <button className="btn sm" style={{ marginLeft: 'auto' }} onClick={clearFilters} disabled={!filtered} title={filtered ? 'Reset the person, Late only, the dates and the picked day' : 'No filters to clear'}><X size={14} /> Clear filters</button>
        </div>
        <div className="wf-panel-row" style={{ alignItems: 'center' }}>
          <span className="wf-flabel" style={{ minWidth: 84 }}>Date range</span>
          <div className="pills">{RANGES.map(([k, l]) => <button key={k} className={range.key === k ? 'on' : ''} onClick={() => pickRange(k)}>{l}</button>)}</div>
          <div className="wf-dates" role="group" aria-label="Custom date range">
            <span className="wf-lbl">From</span>
            <input type="date" className="input sm" style={{ width: 132 }} value={range.from} max={range.to || undefined} onChange={setEnd('from')} aria-label="From date" />
            <span className="wf-lbl" style={{ margin: '0 4px' }}>To</span>
            <input type="date" className="input sm" style={{ width: 132 }} value={range.to} min={range.from || undefined} onChange={setEnd('to')} aria-label="To date" />
          </div>
        </div>
      </div>

      {/* 2. the numbers: compact cards with an icon each */}
      <div className="wf-stats">
        {[
          { label: 'Late now', value: stats.late, icon: AlertTriangle, color: 'var(--danger)', hot: stats.late > 0 },
          { label: 'Finished late', value: stats.finished_late, icon: Clock3, color: 'var(--warn, #e08a2b)', hot: stats.finished_late > 0 },
          { label: 'On time / on track', value: stats.finished + stats.on_track, icon: CheckCircle2, color: 'var(--success)', hot: false },
          { label: 'Total days late', value: stats.days, icon: Hourglass, color: 'var(--danger)', hot: stats.days > 0 },
        ].map(({ label, value, icon: Icon, color, hot }) => (
          <div key={label} className="wf-stat">
            <span className="wf-stat-ic" style={{ color, background: `color-mix(in srgb, ${color} 13%, transparent)` }}><Icon size={17} /></span>
            <div style={{ minWidth: 0 }}><small>{label}</small><b style={{ color: hot ? color : undefined }}>{value}</b></div>
          </div>
        ))}
      </div>

      {/* 3. legend on the left, the tip (or what is on the picked day) on the right, right above the calendar */}
      <div className="row wrap between" style={{ gap: 10, minHeight: 30 }}>
        <div className="row wrap xs muted" style={{ gap: 14 }}>
          {Object.entries(STATE).map(([k, v]) => <span key={k} className="row" style={{ gap: 6 }}><span style={{ width: 10, height: 10, borderRadius: 3, background: v.color, display: 'inline-block' }} />{v.label}</span>)}
          <span className="row" style={{ gap: 6 }}><span style={{ width: 10, height: 10, borderRadius: 99, border: '2.5px solid var(--text)', boxSizing: 'border-box', display: 'inline-block' }} />Due date</span>
        </div>
        {shown.length > 0 && (focusInfo ? (
          <div className="row wrap" style={{ gap: 8, padding: '4px 6px 4px 10px', borderRadius: 10, background: 'color-mix(in srgb, var(--primary) 9%, transparent)', border: '1px solid color-mix(in srgb, var(--primary) 30%, transparent)' }}>
            <CalendarClock size={14} style={{ color: 'var(--primary)' }} />
            <b className="xs">{DAY_FMT.format(focus)}</b>
            <span className="xs muted">
              {focusInfo.running} ticket{focusInfo.running === 1 ? '' : 's'} running
              {focusInfo.late > 0 && <> · <b style={{ color: 'var(--danger)' }}>{focusInfo.late} late</b> on this day</>}
              {focusInfo.due > 0 && <> · {focusInfo.due} due this day</>}
            </span>
            <button className="btn sm ghost" onClick={() => setFocusDay(null)}>Clear</button>
          </div>
        ) : <span className="row xs faint" style={{ gap: 6 }}><Info size={13} /> Click a date in the calendar to highlight only the tickets running that day</span>)}
      </div>

      {shown.length === 0 ? (
        (fromMs != null || toMs != null)
          ? <Empty icon={CalendarClock} title={lateOnly ? 'Nothing late in this date range' : 'No tickets in this date range'}>Pick another range, or choose “All dates”.</Empty>
          : <Empty icon={CalendarClock} title={lateOnly ? 'Nothing is late' : 'No tickets with a due date'}>{lateOnly ? 'Every ticket here is on time.' : 'Give a ticket a due date to see it on the calendar.'}</Empty>
      ) : (
        <div ref={scroller} style={{ overflow: 'auto', maxHeight: '65vh', border: '1px solid var(--border-strong)', borderRadius: 14, background: 'var(--surface-solid)', boxShadow: '0 1px 2px rgba(0,0,0,0.06), 0 10px 28px -14px rgba(0,0,0,0.25)' }}>
          <div style={{ width: NAME_W + DELAY_W + days.length * CELL }}>
            {/* header: months, then day numbers with the weekday */}
            <div style={{ position: 'sticky', top: 0, zIndex: 3, background: 'linear-gradient(180deg, transparent, var(--surface-2)), var(--surface-solid)', /* the tint sits on a SOLID base: --surface-2 is see-through, and rows scroll under this header */ borderBottom: '1px solid var(--border-strong)' }}>
              <div style={{ display: 'grid', gridTemplateColumns: `${NAME_W}px ${DELAY_W}px ${months.map((m) => `${m.n * CELL}px`).join(' ')}` }}>
                <div style={{ ...stickyName, zIndex: 4 }} /><div style={{ ...stickyDelay, zIndex: 4 }} />
                {months.map((m, i) => <div key={i} className="xs" style={{ fontWeight: 800, letterSpacing: '0.06em', textTransform: 'uppercase', color: 'var(--primary)', padding: '9px 8px 3px', borderLeft: '1px solid var(--border)', whiteSpace: 'nowrap', overflow: 'hidden' }}>{m.k}</div>)}
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: cols }}>
                <div className="xs faint" style={{ ...stickyName, zIndex: 4, padding: '6px 14px', fontWeight: 700, letterSpacing: '0.06em', textTransform: 'uppercase' }}>Ticket</div>
                <div className="xs faint" style={{ ...stickyDelay, zIndex: 4, padding: '6px 10px', textAlign: 'right', fontWeight: 700, letterSpacing: '0.06em', textTransform: 'uppercase' }}>Delay</div>
                {days.map((d) => (
                  <div key={d} className="wf-day" role="button" tabIndex={0} aria-pressed={d === focus} onClick={() => pickDay(d)} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pickDay(d); } }}
                    style={{ textAlign: 'center', padding: '3px 0 6px', borderLeft: '1px solid color-mix(in srgb, var(--border) 28%, transparent)', background: d === focus ? 'color-mix(in srgb, var(--primary) 16%, transparent)' : isWeekend(d) ? 'color-mix(in srgb, var(--surface-2) 70%, transparent)' : undefined, color: d === focus ? 'var(--primary)' : isWeekend(d) ? 'var(--text-3)' : undefined }}
                    title={`${d === today ? 'Today · ' : ''}${fmtDate(d)}: ${d === focus ? 'click again to clear' : 'click to highlight the tickets on this day'}`}>
                    <div style={{ fontSize: 9.5, opacity: 0.75, lineHeight: 1.3, fontWeight: 600 }}>{WEEKDAY.format(d)}</div>
                    <div className="xs" style={{ fontWeight: 700, margin: '1px auto 0', width: 22, lineHeight: '22px', borderRadius: 99, background: d === today ? 'var(--danger)' : d === focus ? 'var(--primary)' : undefined, color: d === today || d === focus ? '#fff' : undefined, boxShadow: d === today ? '0 2px 6px color-mix(in srgb, var(--danger) 45%, transparent)' : undefined, outline: d === today && d === focus ? '2px solid var(--primary)' : undefined, outlineOffset: 1 }}>{new Date(d).getDate()}</div>
                  </div>
                ))}
              </div>
            </div>
            {shown.map((g) => (
              <div key={g.parent.id} style={{ borderBottom: '1px solid var(--border-strong)' }}>
                {g.main ? <Row r={g.main} group={g} /> : (
                  <div style={{ display: 'grid', gridTemplateColumns: cols, borderBottom: '1px solid var(--border)' }}>
                    <div className="xs faint row" style={{ ...stickyName, gap: 8, padding: '7px 14px 7px 12px', fontWeight: 600, minWidth: 0 }}>
                      <Caret g={g} /><span className="ellipsis">{ticketLabel(g.parent)} {g.parent.title}</span>
                    </div>
                    <div style={stickyDelay} />
                  </div>
                )}
                {!isCollapsed(g.parent.id) && g.subs.map((r) => <Row key={r.t.id} r={r} sub />)}
              </div>
            ))}
          </div>
        </div>
      )}
      <WfTooltip ref={tipRef} />
      {noDue > 0 && <div className="xs faint">{noDue} ticket{noDue === 1 ? '' : 's'} {who ? 'for this person ' : ''}have no due date and are not shown.</div>}
    </div>
  );
}
