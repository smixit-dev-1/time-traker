import { useMemo, useState } from 'react';
import { useStickyState } from '../sticky';
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { Clock, ClipboardList, ListChecks, CheckSquare, AlertTriangle, CalendarDays, Info, FilterX } from 'lucide-react';
import { api } from '../api';
import { useAuth } from '../context';
import { Avatar, ChartTip, ErrorState, PageSkeleton, Select, useFetch } from '../ui';
import { STATUS, fmtHM, hoursOf, dateStr } from '../format';
import { CHART_PALETTE } from '../theme';

const axis = { fill: 'var(--text-3)', fontSize: 11 };
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/* ------------------------------------------------------------------ period */
const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const addD = (s, n) => { const d = new Date(`${s}T12:00:00`); d.setDate(d.getDate() + n); return ymd(d); };
const lastDay = (y, m) => ymd(new Date(y, m, 0)); // m is 1-12

const PRESETS = [
  ['all', 'All time'], ['today', 'Today'], ['week', 'This week'], ['7d', 'Last 7 days'], ['30d', 'Last 30 days'], ['month', 'This month'], ['lastmonth', 'Last month'],
  ['year', 'This year'], ['pickmonth', 'Pick a month'], ['pickyear', 'Pick a year'], ['custom', 'Custom range'],
];

function rangeOf(p) {
  const today = dateStr();
  const y = Number(today.slice(0, 4));
  const m = Number(today.slice(5, 7));
  switch (p.mode) {
    case 'all': return [null, null]; // no dates: the server covers all work
    case 'today': return [today, today];
    case 'week': { const dow = (new Date(`${today}T12:00:00`).getDay() + 6) % 7; return [addD(today, -dow), today]; }
    case '7d': return [addD(today, -6), today];
    case '30d': return [addD(today, -29), today];
    case 'month': return [`${y}-${pad(m)}-01`, today];
    case 'lastmonth': { const ly = m === 1 ? y - 1 : y; const lm = m === 1 ? 12 : m - 1; return [`${ly}-${pad(lm)}-01`, lastDay(ly, lm)]; }
    case 'year': return [`${y}-01-01`, today];
    case 'pickmonth': { const [py, pm] = (p.month || `${y}-${pad(m)}`).split('-').map(Number); return [`${py}-${pad(pm)}-01`, lastDay(py, pm)]; }
    case 'pickyear': return [`${p.year}-01-01`, `${p.year}-12-31`];
    default: return [p.from || addD(today, -29), p.to || today];
  }
}
const longDate = (s) => new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(`${s}T12:00:00`));

/* ------------------------------------------------------------------ pieces */
/** Two counts in one card: main tickets and work scope items (subtasks, or a ticket with no subtasks). */
function Pair({ tickets, items }) {
  return (
    <span className="dash-pair">
      <span>{tickets}<small>{tickets === 1 ? 'ticket' : 'tickets'}</small></span>
      <span className="dash-pair-sep" aria-hidden="true" />
      <span>{items}<small>work scope</small></span>
    </span>
  );
}

function Kpi({ icon: Icon, label, value, sub, tone = 'indigo', hint }) {
  return (
    <div className={`dash-kpi ${tone}`} title={hint}>
      <div className="dash-kpi-top"><span className="dash-kpi-ico"><Icon size={17} /></span><span className="dash-kpi-lbl">{label}</span></div>
      <div className="dash-kpi-val tnum">{value}</div>
      {sub && <div className="dash-kpi-sub">{sub}</div>}
    </div>
  );
}

function Meter({ value, max, color = 'var(--primary)' }) {
  const pct = max > 0 ? Math.min(100, (value / max) * 100) : 0;
  return <div className="progress thin" style={{ minWidth: 70 }}><span style={{ width: `${pct}%`, background: color }} /></div>;
}

const pctOf = (a, b) => (b > 0 ? `${Math.round((a / b) * 100)}%` : '0%');

function Filters({ f, setF, data, canPeople }) {
  const years = useMemo(() => { const y = new Date().getFullYear(); return [y, y - 1, y - 2, y - 3, y - 4]; }, []);
  const set = (patch) => setF((x) => ({ ...x, ...patch }));
  return (
    <div className="dash-filters">
      <div className="dash-filter">
        <label>Workspace</label>
        <Select value={f.project} onChange={(e) => set({ project: e.target.value })} style={{ minWidth: 190 }}>
          <option value="">All workspaces</option>
          {(data?.workspaceOptions || []).map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
        </Select>
      </div>
      {canPeople && (
        <div className="dash-filter">
          <label>Person</label>
          <Select value={f.user} onChange={(e) => set({ user: e.target.value })} style={{ minWidth: 190 }}>
            <option value="">Everyone</option>
            {(data?.peopleOptions || []).map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
          </Select>
        </div>
      )}
      <div className="dash-filter">
        <label>Period</label>
        <Select value={f.mode} onChange={(e) => set({ mode: e.target.value })} style={{ minWidth: 160 }}>
          {PRESETS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
        </Select>
      </div>
      {f.mode === 'pickmonth' && (
        <div className="dash-filter"><label>Month</label><input type="month" className="input" style={{ minWidth: 150 }} value={f.month} max={`${new Date().getFullYear() + 1}-12`} onChange={(e) => e.target.value && set({ month: e.target.value })} /></div>
      )}
      {f.mode === 'pickyear' && (
        <div className="dash-filter"><label>Year</label>
          <Select value={String(f.year)} onChange={(e) => set({ year: Number(e.target.value) })} style={{ minWidth: 110 }}>{years.map((y) => <option key={y} value={String(y)}>{y}</option>)}</Select>
        </div>
      )}
      {f.mode === 'custom' && (
        <>
          <div className="dash-filter"><label>From</label><input type="date" className="input" style={{ minWidth: 150 }} value={f.from} max={f.to || undefined} onChange={(e) => e.target.value && set({ from: e.target.value })} /></div>
          <div className="dash-filter"><label>To</label><input type="date" className="input" style={{ minWidth: 150 }} value={f.to} min={f.from || undefined} onChange={(e) => e.target.value && set({ to: e.target.value })} /></div>
        </>
      )}
      {(f.project || f.user || f.mode !== 'all') && (
        <button type="button" className="dash-clear" onClick={() => setF({ ...f, project: "", user: "", mode: "all" })}><FilterX size={15} /> Clear filters</button>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ page */
export default function Dashboard() {
  const { user } = useAuth();
  const today = dateStr();
  const [f, setF] = useStickyState('dashboard', { project: '', user: '', mode: 'all', month: today.slice(0, 7), year: Number(today.slice(0, 4)), from: addD(today, -29), to: today });
  const [from, to] = rangeOf(f);
  const { data, error, loading, reload } = useFetch(
    () => api.get(`/dashboard/overview?${from ? `from=${from}&to=${to}` : 'all=1'}${f.project ? `&project=${f.project}` : ''}${f.user ? `&user=${f.user}` : ''}`),
    [from, to, f.project, f.user],
  );

  if (error && !data) return <div className="page"><ErrorState error={error} retry={reload} /></div>;
  if (!data) return <div className="page"><PageSkeleton /></div>;

  const t = data.totals;
  const inPeriod = data.allTime ? 'all time' : 'in this period';
  const canPeople = data.canPeople;
  const picked = f.user ? data.peopleOptions.find((u) => u.id === f.user) : null;
  const who = canPeople ? (picked ? picked.name : 'Everyone') : 'Your work';
  const ws = f.project ? data.workspaceOptions.find((w) => w.id === f.project)?.name : 'All workspaces';
  const chart = data.series.map((s) => ({
    label: data.monthly ? `${MONTHS[Number(s.key.slice(5, 7)) - 1]} ${s.key.slice(2, 4)}` : `${Number(s.key.slice(8))} ${MONTHS[Number(s.key.slice(5, 7)) - 1]}`,
    hours: hoursOf(s.seconds),
  }));
  const statusTotal = Object.values(data.byStatus).reduce((a, b) => a + b, 0);

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Dashboard</h1>
          <p>{who} · {ws} · {from ? `${longDate(from)} – ${longDate(to)}` : 'All time'}{loading && <span className="faint"> · updating…</span>}</p>
        </div>
      </div>

      <Filters f={f} setF={setF} data={data} canPeople={canPeople} />

      <div className="dash-kpis">
        <Kpi icon={Clock} tone="indigo" label="Hours worked" value={fmtHM(t.trackedSeconds)} sub={t.activeDays ? `${t.activeDays} active day${t.activeDays === 1 ? '' : 's'} · avg ${fmtHM(t.avgPerActiveDay)} / day` : 'No time tracked in this period'} hint="Time tracked in the selected period" />
        <Kpi icon={ClipboardList} tone="teal" label="Assigned hours" value={fmtHM(t.assignedSeconds)} sub={t.assignedSeconds ? `${pctOf(t.trackedSeconds, t.assignedSeconds)} worked so far` : 'No estimates yet'} hint="Total estimate of the work assigned in this period" />
        <Kpi icon={ListChecks} tone="sky" label="Tickets & work scope" value={<Pair tickets={t.tasks} items={t.items} />} sub={`${inPeriod}, completed or pending`} hint="Main tickets and their work scope items (each subtask, or the ticket itself when it has no subtasks), whatever their status. With a period picked: the work created, due, completed or worked on in it. Cancelled work is not counted." />
        <Kpi icon={CheckSquare} tone="green" label="Completed" value={<Pair tickets={t.completedTickets ?? 0} items={t.completed} />} sub={t.items ? `${pctOf(t.completed, t.items)} of the work scope done` : 'Nothing to complete'} hint="Main tickets and work scope items completed (with a period picked: completed in it)" />
        <Kpi icon={AlertTriangle} tone={t.overdue ? 'rose' : 'amber'} label="Overdue now" value={<Pair tickets={t.overdueTickets ?? 0} items={t.overdue} />} sub={t.overdue ? `still open and past due date, of ${t.open} open` : 'Nothing is past its due date'} hint="Work scope items still open and past their due date as of today, out of the work in the cards beside it" />
        {/* The "People" card (who tracked time / everyone in scope) is hidden on request; the People table below still shows it per person. */}
        {!canPeople && <Kpi icon={CalendarDays} tone="violet" label="Active days" value={t.activeDays} sub="days with time tracked" />}
      </div>

      <div className="grid g-main" style={{ marginTop: 18 }}>
        <div className="card">
          <div className="card-title"><h3>Hours worked</h3><small>{data.monthly ? 'per month' : 'per day'} · hours</small></div>
          {t.trackedSeconds === 0 ? <div className="faint small" style={{ padding: '30px 0', textAlign: 'center' }}>No time tracked in this period.</div> : (
            <div style={{ height: 250 }}>
              <ResponsiveContainer>
                <BarChart data={chart} margin={{ left: -18, right: 8, top: 8 }}>
                  <CartesianGrid stroke="var(--border)" vertical={false} />
                  <XAxis dataKey="label" tick={axis} tickLine={false} axisLine={false} interval="preserveStartEnd" minTickGap={14} />
                  <YAxis tick={axis} tickLine={false} axisLine={false} unit="h" />
                  <Tooltip content={<ChartTip fmt={(v) => `${v} h`} />} cursor={{ fill: 'var(--surface-2)' }} />
                  <Bar dataKey="hours" name="Tracked" fill={CHART_PALETTE[0]} radius={[6, 6, 0, 0]} maxBarSize={34} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}
        </div>

        <div className="card">
          <div className="card-title"><h3>Total work scope by status</h3><small>{statusTotal} item{statusTotal === 1 ? '' : 's'}</small></div>
          {statusTotal === 0 ? <div className="faint small" style={{ padding: '30px 0', textAlign: 'center' }}>No work in this period.</div> : (
            <>
              <div className="segbar">{Object.entries(STATUS).map(([k, v]) => data.byStatus[k] > 0 && <span key={k} style={{ width: `${(data.byStatus[k] / statusTotal) * 100}%`, background: v.color }} title={`${v.label}: ${data.byStatus[k]}`} />)}</div>
              <div className="legend" style={{ marginTop: 16 }}>
                {Object.entries(STATUS).filter(([k]) => k !== 'cancelled').map(([k, v]) => <div key={k} className="li"><span className="swatch" style={{ '--c': v.color }} />{v.label}<span>{data.byStatus[k] || 0}</span></div>)}
              </div>
            </>
          )}
        </div>
      </div>

      {canPeople && (
        <div className="card" style={{ marginTop: 18, padding: 0, overflow: 'hidden' }}>
          <div className="card-title" style={{ padding: '16px 18px 4px' }}><h3>People</h3><small>{f.user ? 'one person' : 'click a person to filter'} · hours worked vs assigned</small></div>
          {data.people.length === 0 ? <div className="faint small" style={{ padding: 18 }}>No people in this view.</div> : (
            <div className="table-wrap">
              <table className="table dash-table">
                <thead><tr><th>Person</th><th title="Main tickets this person has work on">Main tickets</th><th title="Work scope items assigned to this person: each subtask, or the ticket itself when it has no subtasks">Assigned work scope</th><th>Assigned hours</th><th>Hours worked</th><th style={{ width: 150 }}>Progress</th><th title="Main tickets completed">Completed main tickets</th><th title="Work scope items completed">Completed work scope</th><th title="Open work scope items past their due date">Overdue work scope</th></tr></thead>
                <tbody>
                  {data.people.map((p) => (
                    <tr key={p.user.id} style={{ cursor: 'pointer' }} onClick={() => setF((x) => ({ ...x, user: x.user === p.user.id ? '' : p.user.id }))}>
                      <td><div className="row" style={{ gap: 8 }}><Avatar user={p.user} size={26} /><div><div className="small" style={{ fontWeight: 600 }}>{p.user.name}</div>{p.user.title && <div className="xs faint">{p.user.title}</div>}</div></div></td>
                      <td className="tnum">{p.tickets ?? 0}</td>
                      <td className="tnum">{p.assignedItems}</td>
                      <td className="tnum">{fmtHM(p.assignedSeconds)}</td>
                      <td className="tnum" style={{ fontWeight: 700 }}>{fmtHM(p.trackedSeconds)}</td>
                      <td><div className="row" style={{ gap: 8 }}><Meter value={p.trackedSeconds} max={Math.max(p.assignedSeconds, 1)} color={p.trackedSeconds > p.assignedSeconds && p.assignedSeconds > 0 ? 'var(--warn)' : p.user.color} /><span className="xs faint tnum" style={{ width: 36 }}>{pctOf(p.trackedSeconds, p.assignedSeconds)}</span></div></td>
                      <td className="tnum">{p.completedTickets ?? 0}</td>
                      <td className="tnum">{p.completed}</td>
                      <td>{p.overdue ? <span className="chip danger">{p.overdue}</span> : <span className="faint">0</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      <div className="card" style={{ marginTop: 18, padding: 0, overflow: 'hidden' }}>
        <div className="card-title" style={{ padding: '16px 18px 4px' }}><h3>Workspaces</h3><small>hours worked vs assigned</small></div>
        {data.workspaces.length === 0 ? <div className="faint small" style={{ padding: 18 }}>No workspaces in this view.</div> : (
          <div className="table-wrap">
            <table className="table dash-table">
              <thead><tr><th>Workspace</th><th title="Main tickets in this workspace">Main tickets</th><th title="Each subtask, or the ticket itself when it has no subtasks">Work scope items</th><th>Assigned hours</th><th>Hours worked</th><th style={{ width: 150 }}>Progress</th><th title="Main tickets completed">Completed main tickets</th><th title="Work scope items completed">Completed work scope</th></tr></thead>
              <tbody>
                {data.workspaces.map((w) => (
                  <tr key={w.id} style={{ cursor: 'pointer' }} onClick={() => setF((x) => ({ ...x, project: x.project === w.id ? '' : w.id }))}>
                    <td><div className="row" style={{ gap: 8 }}><span className="dot" style={{ '--c': w.color }} /><span className="small" style={{ fontWeight: 600 }}>{w.name}</span></div></td>
                    <td className="tnum">{w.tasks}</td>
                    <td className="tnum">{w.items}</td>
                    <td className="tnum">{fmtHM(w.assignedSeconds)}</td>
                    <td className="tnum" style={{ fontWeight: 700 }}>{fmtHM(w.trackedSeconds)}</td>
                    <td><div className="row" style={{ gap: 8 }}><Meter value={w.trackedSeconds} max={Math.max(w.assignedSeconds, 1)} color={w.color} /><span className="xs faint tnum" style={{ width: 36 }}>{pctOf(w.trackedSeconds, w.assignedSeconds)}</span></div></td>
                    <td className="tnum">{w.completedTickets ?? 0}</td><td className="tnum">{w.completed}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* The "Work scope items" list and its footnote were removed on request. People who only see their own work still get this note. */}
      {!canPeople && (
        <p className="xs faint" style={{ marginTop: 14 }}>
          <Info size={12} style={{ verticalAlign: '-2px' }} /> Showing only your own work, {user.name.split(' ')[0]}.
        </p>
      )}
    </div>
  );
}
