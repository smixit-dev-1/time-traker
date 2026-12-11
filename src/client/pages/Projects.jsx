import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Plus, FolderKanban, RefreshCw, History, Search, ChevronDown, Zap } from 'lucide-react';
import ProjectDetail from './ProjectDetail';
import { api } from '../api';
import { PeoplePicker } from '../components';
import { useAuth, useTimer, useToast } from '../context';
import { ErrorState, Empty, Field, Modal, Select, Skeleton, useFetch } from '../ui';
import { PROJECT_STATUS, fmtDateY, fmtTime, toInputDate } from '../format';

/**
 * "Sync now" opens this: past sync runs for the current project (time + status), newest first, plus a live
 * "Running" row when one is in progress right now. Both come from the server (`project.trello.syncing`, the
 * actual lock, and the AuditEvent log) — not guessed from the client's own state — so it's correct no matter who
 * or what started the sync (your own click, another tab/device, or the automatic background refresh). While a
 * sync is running, this polls every 30s so the row updates to its real result on its own once it finishes.
 */
function SyncHistoryModal({ projectId, tick = 0, onClose }) {
  const { data, error, reload } = useFetch(() => api.get(`/trello/projects/${projectId}/sync-log`), [projectId]);
  useEffect(() => { if (tick) reload(); }, [tick]); // eslint-disable-line react-hooks/exhaustive-deps -- a round of this tab's own sync just ended: same moment as the button
  useEffect(() => {
    if (!data?.running) return undefined;
    const t = setInterval(reload, 30000);
    return () => clearInterval(t);
  }, [data?.running, reload]);
  const empty = data && data.events.length === 0 && !data.running;
  return (
    <Modal title="Sync history" onClose={onClose} wide>
      {error ? <p className="muted">{error.message}</p>
        : !data ? <Skeleton h={120} />
        : empty ? <p className="muted">No syncs yet.</p>
        : (
          <div className="table-wrap" style={{ maxHeight: 360, overflowY: 'auto' }}><table className="table">
            <thead><tr><th>Started</th><th>Ended</th><th>Took</th><th>By</th><th>Result</th><th>Status</th></tr></thead>
            <tbody>
              {data.running && (
                <tr>
                  <td className="small" style={{ whiteSpace: 'nowrap' }}>{fmtDateY(data.running)} · {fmtTime(data.running)}</td>
                  <td className="small">—</td>
                  <td className="small">—</td>
                  <td className="small">—</td>
                  <td className="small">Pulling changes from Trello…{data.progress?.total ? ` ${Math.min(data.progress.done, data.progress.total)} of ${data.progress.total} cards` : ''}</td>
                  <td>
                    <span className="chip" style={{ color: 'var(--primary)', borderColor: 'rgba(124,124,255,.4)', background: 'rgba(124,124,255,.1)' }}>
                      <RefreshCw size={11} className="spin" style={{ marginRight: 4 }} /> Running
                    </span>
                  </td>
                </tr>
              )}
              {data.events.map((e) => {
                const failed = e.meta?.status === 'error';
                const started = e.meta?.startedAt; // older records were saved without it
                const ended = e.meta?.endedAt || e.createdAt;
                const secs = started ? Math.max(0, Math.round((new Date(ended) - new Date(started)) / 1000)) : null;
                return (
                  <tr key={e.id}>
                    <td className="small" style={{ whiteSpace: 'nowrap' }}>{started ? `${fmtDateY(started)} · ${fmtTime(started)}` : '—'}</td>
                    <td className="small" style={{ whiteSpace: 'nowrap' }}>{fmtDateY(ended)} · {fmtTime(ended)}</td>
                    <td className="small" style={{ whiteSpace: 'nowrap' }}>{secs == null ? '—' : secs >= 60 ? `${Math.floor(secs / 60)}m ${secs % 60}s` : `${secs}s`}</td>
                    <td className="small">{e.actor ? e.actor.name : 'Automatic'}</td>
                    <td className="small" style={{ overflowWrap: 'anywhere' }}>{e.summary}</td>
                    <td>
                      <span className="chip" style={failed
                        ? { color: 'var(--danger)', borderColor: 'rgba(248,113,113,.4)', background: 'rgba(248,113,113,.1)' }
                        : { color: 'var(--success)', borderColor: 'rgba(34,197,94,.4)', background: 'rgba(34,197,94,.1)' }}>
                        {failed ? 'Failed' : 'Success'}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table></div>
        )}
    </Modal>
  );
}

export const PALETTE = ['#5468ff', '#8f7bff', '#d874c6', '#e5484d', '#e08a2b', '#3fb950', '#1e9b7a', '#0a84ff'];

export function ProjectFormModal({ project, onClose, onSaved, title, submitLabel, simple, hideDates }) {
  // simple = the short "new internal workspace" form: no status, manager or dates (it starts Active, run by whoever creates it)
  const { can, user: me } = useAuth();
  const toast = useToast();
  const { data: users } = useFetch(() => api.get('/users'), []);
  const [busy, setBusy] = useState(false);
  const [f, setF] = useState({
    name: project?.name || '', description: project?.description || '', status: project?.status || (simple ? 'active' : 'planning'),
    manager: project?.manager?.id || '', startDate: toInputDate(project?.startDate), targetDate: toInputDate(project?.targetDate),
    color: project?.color || PALETTE[Math.floor(Math.random() * PALETTE.length)], members: project?.members?.map((m) => m.id) || [],
  });
  const set = (k) => (e) => setF((x) => ({ ...x, [k]: e.target.value }));
  const managers = (users || []).filter((u) => ['owner', 'manager'].includes(u.role) && u.active);
  const staff = (users || []).filter((u) => u.role !== 'viewer' && u.active && !(simple && u.id === me?.id)); // in the short form the creator is the manager and is always on the team

  const save = async () => {
    setBusy(true);
    try {
      const body = { name: f.name, description: f.description, status: f.status, color: f.color };
      if (!hideDates) { body.startDate = f.startDate || null; body.targetDate = f.targetDate || null; } // hidden = left out, so dates already saved stay as they are
      if (can.owner && f.manager) body.manager = f.manager;
      let r;
      if (project) r = await api.patch(`/projects/${project.id}`, body);
      else r = await api.post('/projects', { ...body, members: f.members });
      toast.success(project ? 'Project updated' : 'Project created');
      onSaved(r);
      onClose();
    } catch (e) { toast.error('Could not save project', e.message); } finally { setBusy(false); }
  };

  return (
    <Modal wide title={title || (project ? 'Edit project' : 'New project')} onClose={onClose}
      footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" onClick={save} disabled={busy || !f.name.trim()}>{busy ? 'Saving…' : project ? 'Save changes' : submitLabel || 'Create project'}</button></>}>
      <div className="form-grid">
        <Field label={simple ? 'Workspace name' : 'Project name'} full><input className="input" autoFocus value={f.name} onChange={set('name')} placeholder="e.g. Website Redesign" /></Field>
        <Field label="Description" full><textarea className="textarea" style={{ minHeight: 70 }} value={f.description} onChange={set('description')} placeholder={simple ? 'What is this workspace for?' : 'What is the objective of this project?'} /></Field>
        {!simple && <Field label="Status"><Select value={f.status} onChange={set('status')}>{Object.entries(PROJECT_STATUS).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}</Select></Field>}
        {!simple && (can.owner ? (
          <Field label="Project manager"><Select value={f.manager} onChange={set('manager')}><option value="">Me</option>{managers.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}</Select></Field>
        ) : <Field label="Project manager"><div className="input" style={{ opacity: 0.8 }}>{project?.manager?.name || 'You'}</div></Field>)}
        {!simple && !hideDates && <Field label="Start date"><input type="date" className="input" value={f.startDate} onChange={set('startDate')} /></Field>}
        {!simple && !hideDates && <Field label="Target completion"><input type="date" className="input" value={f.targetDate} onChange={set('targetDate')} /></Field>}
        <Field label="Colour" full>
          <div className="row">{PALETTE.map((c) => <button key={c} type="button" aria-label={c} onClick={() => setF({ ...f, color: c })} style={{ width: 30, height: 30, borderRadius: 10, background: c, outline: f.color === c ? '3px solid var(--text)' : 'none', outlineOffset: 2 }} />)}</div>
        </Field>
        {!project && (
          simple ? (
            <Field label="Workspace team" full hint="Tick the people who should see this workspace and be given work in it. You are always included. You can change this later in the workspace's Team tab.">
              <PeoplePicker full team members={staff} value={f.members} onChange={(v) => setF((x) => ({ ...x, members: v }))} emptyLabel="Select people…" hint="Click outside to save." />
            </Field>
          ) : (
            <Field label={simple ? 'Workspace team' : 'Project team'} full hint="Only team members can be assigned work. You can change this later.">
            <div className="row wrap">
              {staff.map((u) => {
                const on = f.members.includes(u.id);
                return <button key={u.id} type="button" className="chip" style={{ padding: '6px 11px', borderColor: on ? 'var(--primary)' : undefined, background: on ? 'rgba(124,124,255,.18)' : undefined, color: on ? 'var(--text)' : undefined }}
                  onClick={() => setF({ ...f, members: on ? f.members.filter((i) => i !== u.id) : [...f.members, u.id] })}>{on ? '✓' : '+'} {u.name}</button>;
              })}
            </div>
            </Field>
          )
        )}
      </div>
    </Modal>
  );
}

const LAST = 'chronos.project';

/** Search box that lists every project; pick one to open it. */
function ProjectPicker({ projects, selected, onPick }) {
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const [hi, setHi] = useState(0);
  const box = useRef(null);
  const cur = projects.find((p) => p.id === selected);
  const found = useMemo(() => projects.filter((p) => p.name.toLowerCase().includes(q.trim().toLowerCase())), [projects, q]);
  useEffect(() => {
    const away = (e) => { if (box.current && !box.current.contains(e.target)) { setOpen(false); setQ(''); } };
    document.addEventListener('mousedown', away);
    return () => document.removeEventListener('mousedown', away);
  }, []);
  const pick = (p) => { onPick(p.id); setOpen(false); setQ(''); };
  const key = (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true); setHi((i) => Math.min(i + 1, found.length - 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setHi((i) => Math.max(i - 1, 0)); }
    else if (e.key === 'Enter' && open && found[hi]) { e.preventDefault(); pick(found[hi]); }
    else if (e.key === 'Escape') { setOpen(false); setQ(''); e.currentTarget.blur(); }
  };
  return (
    <div className="ppick" ref={box}>
      <div className="search"><Search size={16} />
        <input className="input" role="combobox" aria-expanded={open} aria-label="Search projects" placeholder={cur ? cur.name : 'Search projects…'} value={q}
          onFocus={() => setOpen(true)} onChange={(e) => { setQ(e.target.value); setOpen(true); setHi(0); }} onKeyDown={key} />
        <ChevronDown size={16} className="ppick-chev" />
      </div>
      {open && (
        <div className="ppick-list" role="listbox">
          {found.length === 0 ? <div className="faint small" style={{ padding: 14 }}>No project matches “{q}”.</div> : found.map((p, i) => (
            <button key={p.id} role="option" aria-selected={p.id === selected} className={`${i === hi ? 'hi' : ''} ${p.id === selected ? 'on' : ''}`} onMouseEnter={() => setHi(i)} onClick={() => pick(p)}>
              <span className="dot-c" style={{ background: p.color }} /><span className="grow ellipsis">{p.name}</span>
              {p.trello && p.trelloAccount && <span className="xs ellipsis" style={{ maxWidth: 220 }}><b>{p.trelloAccount.name}</b>{p.trelloAccount.username && <span className="muted"> @{p.trelloAccount.username}</span>}</span>}
              {p.trello &&<span className="chip" style={{ color: '#4c9aff' }}>Trello</span>}
              <span className="xs faint">{p.manager?.name}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
const remembered = () => { try { return localStorage.getItem(LAST) || ''; } catch { return ''; } };
/** Make the Projects tab open this project (used by the Workspaces tab). */
export const rememberProject = (id) => { try { localStorage.setItem(LAST, id); } catch { /* private mode */ } };

/** Projects as tabs: pick a project and its board opens right below. */
export default function Projects() {
  const { can, user } = useAuth();
  const toast = useToast();
  const { version } = useTimer();
  const { data, error, reload } = useFetch(() => api.get('/projects'), [version]);
  const [picked, setPicked] = useState(remembered);
  const [syncing, setSyncing] = useState(false);
  const [syncTick, setSyncTick] = useState(0);
  const [historyOpen, setHistoryOpen] = useState(false);

  const list = useMemo(() => [...(data || [])].sort((x, y) => (x.status === 'archived') - (y.status === 'archived')), [data]);
  const sel = list.find((p) => p.id === picked)?.id || list[0]?.id || '';
  const cur = list.find((p) => p.id === sel);
  const canSync = !!cur?.trello && (can.owner || cur.manager?.id === user.id);
  // A sync running elsewhere (auto-refresh, another tab/device) — not just this click. Matches the server's own
  // staleness rule (trelloSync.js): a lock older than 2 minutes is treated as crashed, not actually running, so a
  // sync that died mid-run (e.g. killed by a serverless time limit) without clearing it never shows as stuck forever.
  // (75 s lock rule, and a big sync between two passes: its last pass ended less than 90 s ago. Same rules as trelloSync.js.)
  const serverSyncing = (!!cur?.trello?.syncing && Date.now() - new Date(cur.trello.syncing).getTime() < 75000)
    || (!!cur?.trello?.syncJob?.at && Date.now() - new Date(cur.trello.syncJob.at).getTime() < 90000);
  const busy = syncing || serverSyncing;
  // The project list is loaded once, so a sync started elsewhere (auto refresh, another tab) never reached the button while the
  // history window, which asks the server itself, already said "Running". Re-read the project every 10 s while this tab is visible.
  // Only while a sync is actually running (so the button flips back to "Sync now" when it ends); when nothing is running there are no repeated calls.
  useEffect(() => {
    if (!serverSyncing) return undefined;
    const t = setInterval(() => { if (!document.hidden) reload(); }, 60000);
    return () => clearInterval(t);
  }, [serverSyncing, reload]);
  // A big board cannot be read inside one request (the host stops a request after about a minute), so the server reads it in passes and
  // says "partial" until it is done. This keeps asking for the next pass (the board fills up as it goes) until the sync is complete.
  const [progress, setProgress] = useState(null); // { done, total } cards of the current sync
  const syncNow = async () => {
    setSyncing(true); setProgress(null);
    const pause = (ms) => new Promise((r) => setTimeout(r, ms));
    let cutOff = 0; let waited = 0;
    try {
      for (let pass = 0; pass < 60; pass += 1) {
        let r;
        try { r = await api.post(`/trello/projects/${sel}/sync`, { quiet: true }); } catch (e) {
          // the host can cut a pass off (502/503/504, or the connection drops): what it saved is kept, so just ask again
          if ([0, 502, 503, 504].includes(e.status) && ++cutOff <= 4) { await pause(5000); continue; }
          throw e;
        }
        const x = r.result || {};
        if (x.skipped === 'busy') { // another pass of this same sync is running (the server hands over between passes by itself): keep waiting for it
          if (++waited > 80) { toast.error('Sync is taking long', 'It keeps running on the server. Open Sync history to follow it, or press Sync now again later.'); return; }
          if (waited % 3 === 0) reload(); // shows its progress
          await pause(8000); continue;
        }
        waited = 0;
        if (x.partial) { setProgress(x.progress); setSyncTick((n) => n + 1); reload(); continue; }
        if (x.missing) toast.error('Some tickets could not be saved', `${x.missing} of ${x.trelloCards} Trello cards are missing here. Press Sync now again.`);
        else toast.success('Synced with Trello', x.trelloCards ? `All ${x.trelloCards} Trello cards are here (${x.created || 0} new, ${x.updated || 0} updated).` : `${x.created || 0} new, ${x.updated || 0} updated, ${x.subtasks || 0} checklist changes.`);
        setSyncTick((n) => n + 1); reload();
        return;
      }
      toast.error('Sync did not finish', 'Press Sync now again to continue.');
    } catch (e) { toast.error('Sync failed', e.message); reload(); } finally { setSyncing(false); setProgress(null); }
  };
  const job = cur?.trello?.syncJob; // the server may be a pass ahead of what this tab last heard: show whichever is further along
  const prog = progress || job ? { done: Math.max(progress?.done || 0, job?.done || 0), total: progress?.total || job?.total || 0 } : null;
  const [liveBusy, setLiveBusy] = useState(false);
  const live = !!cur?.trello?.webhookId; // Trello tells us about changes right away
  const toggleLive = async () => {
    setLiveBusy(true);
    try {
      await api.post(`/trello/projects/${sel}/live`, { enabled: !live });
      toast.success(live ? 'Live updates off' : 'Live updates on', live ? undefined : 'Trello changes now appear here within seconds.');
      reload();
    } catch (e) { toast.error('Could not change live updates', e.message); } finally { setLiveBusy(false); }
  };
  const choose = (id) => { setPicked(id); try { localStorage.setItem(LAST, id); } catch { /* private mode */ } };

  if (error && !data) return <div className="page"><ErrorState error={error} retry={reload} /></div>;
  return (
    <div className="page wide">
      <div className="page-head" style={{ flexWrap: 'wrap', gap: 16 }}>
        <div><h1>Projects</h1><p>{data ? `${data.length} project${data.length === 1 ? '' : 's'} you have access to` : 'Loading…'}</p></div>
        {data && list.length > 0 && <div style={{ flex: '1 1 260px', minWidth: 220, maxWidth: 520 }}><ProjectPicker projects={list} selected={sel} onPick={choose} /></div>}
        {can.manage && (
          <div className="row" style={{ gap: 8, alignItems: 'center' }}>
            {cur?.trello && canSync && <button className="btn ghost" onClick={toggleLive} disabled={liveBusy} title={live ? 'Trello changes appear here within seconds. Click to turn off.' : 'Turn on to get Trello changes within seconds, without syncing.'}><Zap size={16} /> Live: {live ? 'On' : 'Off'}</button>}
            {cur?.trello && canSync && <button className="btn ghost" onClick={() => setHistoryOpen(true)}><History size={16} /> Sync history</button>}
            <button className="btn" onClick={syncNow} disabled={busy || !canSync} title={!cur?.trello ? 'This project is not linked to a Trello board' : !canSync ? 'Only the admin or this project’s manager can sync' : busy ? 'Sync in progress…' : cur.trello.syncError || 'Pulls the latest changes from Trello now.'}>
              <RefreshCw size={16} className={busy ? 'spin' : ''} /> {busy ? `Syncing…${prog?.total ? ` ${Math.min(prog.done, prog.total)}/${prog.total}` : ''}` : 'Sync now'}
            </button>
          </div>
        )}
      </div>
      {historyOpen && <SyncHistoryModal projectId={sel} tick={syncTick} onClose={() => setHistoryOpen(false)} />}

      {!data ? <Skeleton h={250} /> : list.length === 0 ? (
        <div className="card"><Empty icon={FolderKanban} title="No projects yet"
          action={can.manage && <Link to="/workspaces" className="btn primary"><Plus size={16} /> Go to Workspaces</Link>}>
          {can.manage ? 'Add an internal workspace or a Trello workspace from the Workspaces tab.' : 'You haven’t been added to a project yet.'}</Empty></div>
      ) : (
        <>
          <ProjectDetail key={sel} id={sel} embedded syncTick={syncTick} />
        </>
      )}
    </div>
  );
}
