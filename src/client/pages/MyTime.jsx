import { useEffect, useMemo, useState } from 'react';
import { useStickyState } from '../sticky';
import { Plus, Pencil, Clock, AlertTriangle, Zap, PenLine, FilterX, Search, ChevronLeft, ChevronRight } from 'lucide-react';
import { api, qs } from '../api';
import { useAuth, useTimer } from '../context';
import { Empty, ErrorState, Select, Skeleton, useFetch } from '../ui';
import { TimeEntryModal, useOpenTask } from '../components';
import AddTimeModal from '../AddTimeModal';
import { addDaysStr, dateStr, fmtDay, fmtHM, ticketLabel, trelloNumber, weekStart } from '../format';

/* My Time: all of your time entries in one table, narrowed down with filters (period, workspace, source, search).
   There is no approval step: you can change or delete your own entries at any time (the admin can change anyone's). */

const pad = (n) => String(n).padStart(2, '0');
const PERIODS = [
  ['all', 'All time'], ['today', 'Today'], ['week', 'This week'], ['lastweek', 'Last week'], ['7d', 'Last 7 days'], ['30d', 'Last 30 days'], ['month', 'This month'], ['lastmonth', 'Last month'],
  ['year', 'This year'], ['pickmonth', 'Pick a month'], ['pickyear', 'Pick a year'], ['custom', 'Custom range'],
];
function rangeOf(f) {
  const today = dateStr();
  const y = Number(today.slice(0, 4));
  const m = Number(today.slice(5, 7));
  const lastDay = (yy, mm) => dateStr(new Date(yy, mm, 0));
  switch (f.period) {
    case 'today': return [today, today];
    case '7d': return [addDaysStr(today, -6), today];
    case '30d': return [addDaysStr(today, -29), today];
    case 'year': return [`${y}-01-01`, today];
    case 'pickmonth': { const [py, pm] = (f.month || `${y}-${pad(m)}`).split('-').map(Number); return [`${py}-${pad(pm)}-01`, lastDay(py, pm)]; }
    case 'pickyear': { const py = f.year || y; return [`${py}-01-01`, `${py}-12-31`]; }
    case 'week': return [weekStart(), today];
    case 'lastweek': { const s = addDaysStr(weekStart(), -7); return [s, addDaysStr(s, 6)]; }
    case 'month': return [`${y}-${pad(m)}-01`, today];
    case 'lastmonth': { const ly = m === 1 ? y - 1 : y; const lm = m === 1 ? 12 : m - 1; return [`${ly}-${pad(lm)}-01`, lastDay(ly, lm)]; }
    case 'custom': return [f.from || '', f.to || ''];
    default: return ['', '']; // all time
  }
}
const EMPTY = { period: 'all', from: '', to: '', month: '', year: 0, project: '', source: '', q: '', person: '' }; // person (admin only): '' = everyone (the admin's default), 'me', or a user id
const LIMIT = 500; // the server returns at most this many entries per request
const trelloNo = (t) => trelloNumber(t) ?? trelloNumber(t?.parent); // a subtask has no card of its own: use its main ticket's
const stamp = (e) => new Date(e.endedAt || e.createdAt || 0).getTime(); // when the entry was recorded
/** Page numbers to show: first, last, and the pages around the current one, with gaps as '…'. */
function pageList(cur, pages) {
  const out = [];
  for (let i = 1; i <= pages; i += 1) {
    if (i === 1 || i === pages || Math.abs(i - cur) <= 1) out.push(i);
    else if (out[out.length - 1] !== '…') out.push('…');
  }
  return out;
}

export default function MyTime() {
  const { version, bump } = useTimer();
  const open = useOpenTask();
  const [f, setF] = useStickyState('mytime', EMPTY);
  const set = (p) => setF((x) => ({ ...x, ...p }));
  const [adding, setAdding] = useState(false); // the Add time flow
  const [modal, setModal] = useState(null); // {entry}
  const [from, to] = rangeOf(f);
  // Dates go to the server; the other filters work on the loaded rows, so the Workspace list always shows every workspace you have time in.
  const { user, can } = useAuth();
  const person = can.owner ? (f.person || 'all') : 'me'; // only the admin can look at other people's time; everyone is the admin's default
  const who = person === 'all' ? {} : person === 'me' ? { mine: 1 } : { user: person };
  const { data, error, reload } = useFetch(() => api.get(`/time-entries${qs({ ...who, from: from || undefined, to: to || undefined })}`), [from, to, version, person]);
  const people = useFetch(() => (can.owner ? api.get('/users') : Promise.resolve([])), [can.owner]);

  const all = data?.entries || [];
  // Workspace choices: only workspaces you belong to (team member, manager or lead), plus any workspace that holds your own time
  // (e.g. you were moved off its team later). Never other people's workspaces, not even for the admin.
  const ws = useFetch(() => api.get('/projects'), []);
  const projects = useMemo(() => {
    const byId = new Map();
    const isMine = (p) => p.manager?.id === user.id || p.lead?.id === user.id || (p.members || []).some((m) => m.id === user.id);
    (ws.data || []).filter(isMine).forEach((p) => byId.set(p.id, { id: p.id, name: p.name, color: p.color }));
    all.forEach((e) => { if (!byId.has(e.project.id)) byId.set(e.project.id, e.project); });
    return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
  }, [ws.data, all, user.id]);
  // a remembered workspace you no longer belong to: fall back to "All workspaces"
  useEffect(() => { if (f.project && ws.data && data && !projects.some((p) => p.id === f.project)) set({ project: '' }); }, [projects]); // eslint-disable-line react-hooks/exhaustive-deps
  const rows = useMemo(() => {
    const q = f.q.trim().toLowerCase();
    return all.filter((e) => (!f.project || e.project.id === f.project)
      && (!f.source || e.source === f.source)
      && (!q || [e.task.title, e.task.parent?.title, e.project.name, e.description, ticketLabel(e.task), trelloNo(e.task) != null ? `trello #${trelloNo(e.task)}` : ''].some((s) => (s || '').toLowerCase().includes(q))))
      // latest first: newest work date on top; on the same day, the most recently recorded entry first
      .sort((a, b) => b.workDate.localeCompare(a.workDate) || stamp(b) - stamp(a));
  }, [all, f.project, f.source, f.q]);

  // ---- pagination (the totals above always cover every matching row, not only this page)
  const [pageSize, setPageSize] = useStickyState('mytime.pageSize', 20);
  const [page, setPage] = useState(1);
  const pages = Math.max(1, Math.ceil(rows.length / pageSize));
  useEffect(() => { setPage(1); }, [f, person, pageSize]); // new filters: back to the first page
  const cur = Math.min(page, pages);
  const pageRows = rows.slice((cur - 1) * pageSize, cur * pageSize);

  const total = rows.reduce((s, e) => s + e.durationSeconds, 0);
  const filtered = JSON.stringify({ ...f, month: '', year: 0 }) !== JSON.stringify(EMPTY); // the remembered month / year only count while their period is chosen
  const today = dateStr();
  const thisYear = Number(today.slice(0, 4));

  if (error && !data) return <div className="page"><ErrorState error={error} retry={reload} /></div>;

  return (
    <div className="page">
      <div className="page-head">
        <div><h1>Time management</h1><p>Your timesheet time recorded by the timer.</p></div>
      </div>

      {/* ---- filters */}
      <div className="dash-filters">
        <div className="dash-filter">
          <label>Period</label>
          <Select value={f.period} onChange={(e) => set({ period: e.target.value, ...(e.target.value === 'custom' && !f.from ? { from: addDaysStr(today, -29), to: today } : {}) })} style={{ minWidth: 150 }}>
            {PERIODS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </Select>
        </div>
        {f.period === 'pickmonth' && (
          <div className="dash-filter"><label>Month</label><input type="month" className="input" style={{ minWidth: 150 }} value={f.month || today.slice(0, 7)} onChange={(e) => e.target.value && set({ month: e.target.value })} /></div>
        )}
        {f.period === 'pickyear' && (
          <div className="dash-filter"><label>Year</label>
            <Select value={String(f.year || thisYear)} onChange={(e) => set({ year: Number(e.target.value) })} style={{ minWidth: 110 }}>{Array.from({ length: 6 }, (_, i) => thisYear - i).map((y) => <option key={y} value={String(y)}>{y}</option>)}</Select>
          </div>
        )}
        {f.period === 'custom' && (
          <>
            <div className="dash-filter"><label>From</label><input type="date" className="input" style={{ minWidth: 150 }} value={f.from} max={f.to || undefined} onChange={(e) => set({ from: e.target.value })} /></div>
            <div className="dash-filter"><label>To</label><input type="date" className="input" style={{ minWidth: 150 }} value={f.to} min={f.from || undefined} onChange={(e) => set({ to: e.target.value })} /></div>
          </>
        )}
        {can.owner && (
          <div className="dash-filter">
            <label>Person</label>
            <Select value={person} onChange={(e) => set({ person: e.target.value === 'all' ? '' : e.target.value })} style={{ minWidth: 170 }}>
              <option value="all">Everyone</option>
              <option value="me">Me</option>
              {(people.data || []).filter((u) => u.id !== user.id && u.active !== false).map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
            </Select>
          </div>
        )}
        <div className="dash-filter">
          <label>Workspace</label>
          <Select value={f.project} onChange={(e) => set({ project: e.target.value })} style={{ minWidth: 170 }}>
            <option value="">All workspaces</option>
            {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </Select>
        </div>
        <div className="dash-filter">
          <label>Source</label>
          <Select value={f.source} onChange={(e) => set({ source: e.target.value })} style={{ minWidth: 130 }}>
            <option value="">Timer & manual</option>
            <option value="timer">Timer</option>
            <option value="manual">Manual</option>
          </Select>
        </div>
        <div className="dash-filter">
          <label>Search</label>
          {/* same height, border and radius as the dropdowns next to it */}
          <div style={{ position: 'relative', width: 260, maxWidth: '100%' }}>
            <Search size={16} style={{ position: 'absolute', left: 12, top: '50%', transform: 'translateY(-50%)', color: 'var(--text-3)', pointerEvents: 'none' }} />
            <input className="input" type="search" style={{ paddingLeft: 36, width: '100%' }} placeholder="Ticket, number, workspace or note" aria-label="Search time entries" value={f.q} onChange={(e) => set({ q: e.target.value })} />
          </div>
        </div>
        {filtered && <button type="button" className="dash-clear" onClick={() => setF(EMPTY)}><FilterX size={15} /> Clear filters</button>}
      </div>

      {/* ---- totals of what the table shows */}
      <div className="row wrap" style={{ gap: 24, marginBottom: 14, alignItems: 'flex-end' }}>
        <div><div className="xs faint">Total</div><b className="tnum" style={{ fontSize: 22 }}>{fmtHM(total)}</b></div>
        {can.track && <button type="button" className="btn primary" style={{ marginLeft: 'auto' }} onClick={() => setAdding(true)}><Plus size={15} /> Add time</button>}
        <span className="xs faint" style={can.track ? undefined : { marginLeft: 'auto' }}>{rows.length} entr{rows.length === 1 ? 'y' : 'ies'}{all.length >= LIMIT ? ` · latest ${LIMIT} loaded, pick a period to see older time` : ''}</span>
      </div>

      {/* ---- table */}
      {!data ? <div className="stack"><Skeleton h={44} /><Skeleton h={44} /><Skeleton h={44} /></div> : rows.length === 0 ? (
        <div className="card"><Empty icon={Clock} title={filtered ? 'No time matches these filters' : 'No time tracked yet'}>{filtered ? 'Try another period or clear the filters.' : 'Start the timer on one of your subtasks to record time.'}</Empty></div>
      ) : (
        <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Date</th>{person !== 'me' && <th>Person</th>}<th>Ticket no.</th><th>Ticket</th><th>Workspace</th><th>Note</th><th>Source</th><th style={{ textAlign: 'right' }}>Time</th><th aria-label="Actions" /></tr></thead>
              <tbody>
                {pageRows.map((e) => {
                  const editable = true; // always your own entry here: no approval lock
                  return (
                    <tr key={e.id}>
                      <td className="small" style={{ whiteSpace: 'nowrap' }}>{e.workDate === today ? 'Today' : fmtDay(e.workDate)}</td>
                      {person !== 'me' && <td className="small" style={{ whiteSpace: 'nowrap' }}>{e.user?.name}</td>}
                      <td className="small" style={{ whiteSpace: 'nowrap' }}>
                        {/* the Trello card number when the workspace is connected to Trello (subtasks: their main card's number); our own ticket number only otherwise */}
                        {trelloNo(e.task) != null
                          ? <span className="ticket trello-no" title="Card number in Trello">Trello #{trelloNo(e.task)}</span>
                          : <span className="ticket on" style={{ marginLeft: 0 }}>{ticketLabel(e.task) || '—'}</span>}
                      </td>
                      <td style={{ maxWidth: 360 }}>
                        <div className="ellipsis small" style={{ fontWeight: 600, cursor: 'pointer' }} onClick={() => open(e.task.id)} title="Open the ticket">
                          {e.task.parent && <span className="faint">{e.task.parent.title} › </span>}{e.task.title}
                        </div>
                        {e.overlap && <span className="chip warn xs" style={{ marginTop: 4 }}><AlertTriangle size={10} /> overlaps another entry</span>}
                      </td>
                      <td><div className="row" style={{ gap: 6 }}><span className="dot" style={{ '--c': e.project.color }} /><span className="small">{e.project.name}</span></div></td>
                      <td className="small muted" style={{ maxWidth: 260 }}><div className="ellipsis" title={e.description || ''}>{e.description || <span className="faint">—</span>}</div></td>
                      <td><span className="chip xs">{e.source === 'timer' ? <><Zap size={10} /> timer</> : <><PenLine size={10} /> manual</>}</span></td>
                      <td className="tnum" style={{ textAlign: 'right', fontWeight: 700 }}>{fmtHM(e.durationSeconds)}</td>
                      <td style={{ width: 44 }}>{editable && <button className="btn ghost icon sm" onClick={() => setModal({ entry: e })} aria-label="Edit" title="Edit"><Pencil size={15} /></button>}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="row wrap between" style={{ gap: 12, padding: '10px 14px', borderTop: '1px solid var(--border)' }}>
            <span className="xs faint tnum">Showing {(cur - 1) * pageSize + 1}–{Math.min(cur * pageSize, rows.length)} of {rows.length}</span>
            <div className="row" style={{ gap: 4 }}>
              <button className="btn ghost sm" disabled={cur <= 1} onClick={() => setPage(cur - 1)} aria-label="Previous page"><ChevronLeft size={15} /> Prev</button>
              {pageList(cur, pages).map((n, i) => (n === '…'
                ? <span key={`gap${i}`} className="xs faint" style={{ padding: '0 4px' }}>…</span>
                : <button key={n} className={`btn sm ${n === cur ? 'primary' : 'ghost'}`} style={{ minWidth: 34, justifyContent: 'center' }} onClick={() => setPage(n)} aria-current={n === cur ? 'page' : undefined}>{n}</button>))}
              <button className="btn ghost sm" disabled={cur >= pages} onClick={() => setPage(cur + 1)} aria-label="Next page">Next <ChevronRight size={15} /></button>
            </div>
            <div className="row" style={{ gap: 8 }}>
              <span className="xs faint">Rows per page</span>
              <Select className="sm" value={String(pageSize)} onChange={(e) => setPageSize(Number(e.target.value))} style={{ width: 80 }}>
                {[10, 20, 50, 100].map((n) => <option key={n} value={String(n)}>{n}</option>)}
              </Select>
            </div>
          </div>
        </div>
      )}

      {adding && <AddTimeModal projects={ws.data || []} onClose={() => setAdding(false)} onSaved={() => { bump(); }} />}
      {modal && <TimeEntryModal entry={modal.entry} onClose={() => setModal(null)} onSaved={() => { bump(); }} />}
    </div>
  );
}
