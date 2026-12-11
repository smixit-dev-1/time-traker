import { useMemo, useState } from 'react';
import { api } from './api';
import { useAuth, useToast } from './context';
import { Field, Modal, Select, useFetch } from './ui';
import { dateStr, fmtHM, ticketLabel } from './format';

/**
 * "Add time" from the Time management page, all in one popup: workspace, subtask, date, duration and note.
 * The admin can pick any assigned subtask (a reason is then required when it is someone else's); everyone else only sees the
 * subtasks assigned to them. Saving uses the same API as the Add time button on a ticket, so the new time shows in totals,
 * reports and the dashboard like any other entry.
 */
export default function AddTimeModal({ projects, onClose, onSaved }) {
  const { user, can } = useAuth();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const clientId = useMemo(() => crypto.randomUUID(), []); // same key on retries => never duplicates
  const [projectId, setProjectId] = useState('');
  const [personId, setPersonId] = useState(user.id); // admin: whose time this is (defaults to themselves); everyone else always adds their own
  const people = useFetch(() => (can.owner ? api.get('/users') : Promise.resolve([])), [can.owner]);
  const who = can.owner ? personId : user.id;
  // workspaces the chosen person works in (team member, manager or lead); the admin's own list is every workspace
  const wsList = useMemo(() => (!can.owner || who === user.id ? projects : projects.filter((p) => p.manager?.id === who || p.lead?.id === who || (p.members || []).some((m) => m.id === who))), [projects, can.owner, who, user.id]);
  const [f, setF] = useState({ mainId: '', taskId: '', workDate: dateStr(), h: 1, m: 0, description: '' });
  const set = (k) => (e) => setF((x) => ({ ...x, [k]: e.target.value }));
  const tasksQ = useFetch(async () => { // every card of the project, in pages (a big board has more than one reply can hold)
    if (!projectId) return [];
    const out = [];
    for (let skip = 0; skip < 50000; skip += 800) {
      const rows = await api.get(`/tasks?project=${projectId}&limit=800&skip=${skip}`);
      out.push(...rows);
      if (rows.length < 800) break;
    }
    return out;
  }, [projectId]);
  const allSubs = useMemo(() => {
    const all = Array.isArray(tasksQ.data) ? tasksQ.data : [];
    const byId = new Map(all.map((t) => [t.id, t]));
    const parentId = (t) => (t.parent && typeof t.parent === 'object' ? t.parent.id : t.parent);
    return all
      .filter((t) => parentId(t) && t.assignee && t.status !== 'cancelled' && t.assignee.id === who)
      .map((t) => ({ t, parent: byId.get(parentId(t)) }))
      .sort((a, b) => a.t.title.localeCompare(b.t.title));
  }, [tasksQ.data, who]);
  // main tickets that have at least one subtask assigned to the chosen person
  const mains = useMemo(() => {
    const seen = new Map();
    allSubs.forEach(({ parent }) => parent && !seen.has(parent.id) && seen.set(parent.id, parent));
    return [...seen.values()].sort((a, b) => a.title.localeCompare(b.title));
  }, [allSubs]);
  const subs = useMemo(() => allSubs.filter(({ parent }) => f.mainId && parent?.id === f.mainId), [allSubs, f.mainId]);

  const chosen = subs.find((x) => x.t.id === f.taskId)?.t;
  const forSelf = !!chosen && chosen.assignee.id === user.id;
  const needsReason = !!chosen && !forSelf; // the admin adding time for someone else
  const seconds = (Number(f.h) || 0) * 3600 + (Number(f.m) || 0) * 60;
  const save = async () => {
    setBusy(true);
    try {
      const r = await api.post('/time-entries', { taskId: chosen.id, workDate: f.workDate, durationSeconds: seconds, description: f.description, clientId });
      toast.success(forSelf ? `Added ${fmtHM(seconds)}` : `Added ${fmtHM(seconds)} to ${chosen.assignee.name.split(' ')[0]}`);
      onSaved?.(r.entry);
      onClose();
    } catch (e) { toast.error('Could not save', e.message); } finally { setBusy(false); }
  };

  return (
    <Modal title="Add time" onClose={onClose}
      footer={<><button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn primary" onClick={save} disabled={busy || !chosen || seconds < 60 || (needsReason && f.description.trim().length < 3)}>{busy ? 'Saving…' : 'Add time'}</button></>}>
      <div className="form-grid">
        {can.owner && (
          <Field label="Person" full>
            <Select value={personId} onChange={(e) => { setPersonId(e.target.value); setProjectId(''); setF((x) => ({ ...x, mainId: '', taskId: '' })); }}>
              <option value={user.id}>Me ({user.name})</option>
              {(people.data || []).filter((u) => u.id !== user.id && u.active !== false).map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
            </Select>
          </Field>
        )}
        <Field label="Workspace" full>
          <Select value={projectId} onChange={(e) => { setProjectId(e.target.value); setF((x) => ({ ...x, mainId: '', taskId: '' })); }}>
            <option value="">Select a workspace</option>
            {wsList.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </Select>
        </Field>
        <Field label="Main ticket" full hint={projectId && !tasksQ.loading && mains.length === 0 ? (who === user.id ? 'You have no subtasks assigned to you in this workspace.' : 'This person has no subtasks assigned in this workspace.') : undefined}>
          <Select value={f.mainId} onChange={(e) => setF((x) => ({ ...x, mainId: e.target.value, taskId: '' }))} disabled={!projectId}>
            <option value="">{projectId ? 'Select a main ticket' : 'Select a workspace first'}</option>
            {mains.map((m) => <option key={m.id} value={m.id}>{`${ticketLabel(m) ? `${ticketLabel(m)} ` : ''}${m.title}`}</option>)}
          </Select>
        </Field>
        <Field label="Subtask" full hint="Time is recorded on subtasks.">
          <Select value={f.taskId} onChange={set('taskId')} disabled={!f.mainId}>
            <option value="">{f.mainId ? 'Select a subtask' : 'Select a main ticket first'}</option>
            {subs.map(({ t }) => <option key={t.id} value={t.id}>{`${ticketLabel(t) ? `${ticketLabel(t)} ` : ''}${t.title}`}</option>)}
          </Select>
        </Field>
        <Field label="Work date"><input type="date" className="input" max={dateStr()} value={f.workDate} onChange={set('workDate')} /></Field>
        <Field label="Duration" full>
          <div className="row">
            <input type="number" min="0" max="24" className="input" value={f.h} onChange={set('h')} style={{ width: 90 }} /> <span className="muted">h</span>
            <input type="number" min="0" max="59" step="5" className="input" value={f.m} onChange={set('m')} style={{ width: 90 }} /> <span className="muted">min</span>
            <div className="pills right">{[[0, 30], [1, 0], [2, 0], [4, 0]].map(([h, m]) => <button key={h * 60 + m} type="button" onClick={() => setF((x) => ({ ...x, h, m }))}>{m ? `${m} m` : `${h} h`}</button>)}</div>
          </div>
        </Field>
        <Field label={needsReason ? 'Reason (required)' : 'Note (optional)'} full>
          <textarea className="textarea" style={{ minHeight: 70 }} value={f.description} onChange={set('description')} placeholder={needsReason ? 'e.g. Timer was left off; actual work was 2 h' : 'What did you work on?'} />
        </Field>
      </div>
      {chosen && seconds >= 60 && <p className="small muted" style={{ marginTop: 12 }}>Will add <b>{fmtHM(seconds)}</b> for {chosen.assignee.name.split(' ')[0]}.</p>}
    </Modal>
  );
}
