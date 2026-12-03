// Ticket reminders: the pop-ups people get on a reminder day (ReminderStack, on every page) and the "Reminders" part of a ticket
// (TicketReminders, in the ticket panel). Reminders live in Chronos only: nothing is sent to Trello.
import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { BellRing, X, Plus, ExternalLink } from 'lucide-react';
import { api } from './api';
import { useConfirm, useToast } from './context';
import { Field, Modal, Select, useOnPathChange, useRefreshOnReturn } from './ui';
import { dateStr, fmtDay, ticketLabel } from './format';

const CHANGED = 'chronos:reminders-changed'; // fired after a reminder is set or removed, so the pop-ups refresh at once
const RECHECK_MS = 15 * 60 * 1000; // also look again now and then: a new day starts, or someone set a reminder for today

/**
 * Today's reminders for the signed-in person, bottom right. Each one stays until it is closed with ×; closing it hides it for
 * today only (an "every day" reminder comes back tomorrow).
 */
export function ReminderStack() {
  const nav = useNavigate();
  const [items, setItems] = useState([]);
  const load = useCallback(async () => {
    try { const r = await api.get('/reminders/due'); setItems(r.items || []); } catch { /* not important enough to show an error */ }
  }, []);
  useEffect(() => {
    load();
    const t = setInterval(load, RECHECK_MS);
    window.addEventListener(CHANGED, load);
    return () => { clearInterval(t); window.removeEventListener(CHANGED, load); };
  }, [load]);
  useOnPathChange(load);
  useRefreshOnReturn(load);

  const close = (r) => {
    setItems((x) => x.filter((i) => i.id !== r.id)); // gone at once; the server remembers it was closed today
    api.post(`/reminders/${r.id}/dismiss`, {}).catch(() => {});
  };
  if (!items.length) return null;
  return (
    <div className="reminders" role="region" aria-label="Reminders">
      {items.map((r) => (
        <div key={r.id} className="reminder" role="alert">
          <BellRing size={19} className="t-ico" />
          <div style={{ minWidth: 0, flex: 1 }}>
            <b>Reminder{r.repeat === 'daily' ? ' · every day' : ''}</b>
            <span className="reminder-task">{ticketLabel(r.task) && <span className="faint">{ticketLabel(r.task)} </span>}{r.task.title}</span>
            {r.note && <span className="reminder-note">{r.note}</span>}
            <span className="faint xs">This work is still pending{r.task.project?.name ? ` · ${r.task.project.name}` : ''}</span>
            <button type="button" className="btn sm" style={{ marginTop: 8 }} onClick={() => nav(`/projects/${r.task.project.id}?task=${r.task.id}`)}><ExternalLink size={13} /> Open ticket</button>
          </div>
          <button type="button" className="btn ghost icon sm" onClick={() => close(r)} aria-label="Close reminder" title="Close (it will not show again today)"><X size={15} /></button>
        </div>
      ))}
    </div>
  );
}

const describe = (r) => (r.repeat === 'daily'
  ? `Every day from ${fmtDay(r.date)}${r.until ? ` until ${fmtDay(r.until)}` : ''}`
  : `On ${fmtDay(r.date)}`);

/** The Reminders part of a main ticket: what is set, set a new one, remove one. */
export function TicketReminders({ taskId, status, canAdd, canRemoveAll, me }) {
  const done = status === 'completed' || status === 'cancelled'; // a finished ticket shows no pop-ups (they come back if it is reopened)
  const toast = useToast();
  const confirm = useConfirm();
  const [data, setData] = useState(null);
  const [adding, setAdding] = useState(false);
  const load = useCallback(() => api.get(`/reminders?task=${taskId}`).then(setData).catch(() => setData({ items: [] })), [taskId]);
  useEffect(() => { load(); }, [load]);
  const changed = () => { load(); window.dispatchEvent(new Event(CHANGED)); };
  const remove = async (r) => {
    if (!(await confirm({ title: 'Remove this reminder?', message: `${describe(r)}${r.note ? ` — “${r.note}”` : ''}. Only the reminder is removed; the ticket stays as it is.`, danger: true, confirmLabel: 'Remove reminder', cancelLabel: 'Keep it' }))) return;
    try { await api.del(`/reminders/${r.id}`); toast.success('Reminder removed'); changed(); } catch (e) { toast.error('Could not remove the reminder', e.message); }
  };
  const items = data?.items || [];
  return (
    <section>
      <div className="card-title">
        <h3>Reminders <span className="faint" style={{ fontWeight: 500 }}>{items.length}</span></h3>
        {canAdd && <button className="btn sm" onClick={() => setAdding(true)}><Plus size={14} /> Add reminder</button>}
      </div>
      {done && items.length > 0 && (
        <div className="callout warn" style={{ marginBottom: 8, fontSize: 12.5 }}>
          This ticket is {status === 'completed' ? 'Completed' : 'Cancelled'}, so its reminders are not shown to anyone. They show again if the ticket is reopened.
        </div>
      )}
      {!data ? null : items.length === 0 ? (
        <div className="faint small" style={{ padding: '6px 2px' }}>No reminders. Everyone on this ticket and its work scope gets a pop-up on the reminder day, until they close it.</div>
      ) : (
        <div className="stack" style={{ gap: 6 }}>
          {items.map((r) => {
            const over = r.repeat === 'once' ? r.date < data.today : !!r.until && r.until < data.today;
            return (
              <div key={r.id} className="row" style={{ gap: 10, padding: '6px 2px', opacity: over ? 0.55 : 1 }}>
                <BellRing size={15} style={{ flex: 'none', color: 'var(--primary)' }} />
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div className="small" style={{ fontWeight: 600 }}>{describe(r)}{over ? ' · over' : ''}</div>
                  <div className="xs faint">{r.note ? `${r.note} · ` : ''}set by {r.createdBy?.name || 'someone'}</div>
                </div>
                {(canRemoveAll || r.createdBy?.id === me?.id) && <button type="button" className="btn ghost icon sm" onClick={() => remove(r)} aria-label="Remove reminder" title="Remove reminder"><X size={14} /></button>}
              </div>
            );
          })}
        </div>
      )}
      {adding && <ReminderModal taskId={taskId} onClose={() => setAdding(false)} onSaved={() => { setAdding(false); changed(); }} />}
    </section>
  );
}

function ReminderModal({ taskId, onClose, onSaved }) {
  const toast = useToast();
  const today = dateStr();
  const [f, setF] = useState({ repeat: 'once', date: today, until: '', note: '' });
  const [busy, setBusy] = useState(false);
  const set = (k) => (e) => setF((x) => ({ ...x, [k]: e.target.value }));
  const save = async () => {
    setBusy(true);
    try {
      await api.post('/reminders', { task: taskId, repeat: f.repeat, date: f.date, until: f.repeat === 'daily' ? f.until || null : null, note: f.note });
      toast.success('Reminder set', f.repeat === 'daily' ? 'It shows every day to the people on this ticket.' : 'It shows on that day to the people on this ticket.');
      onSaved();
    } catch (e) { toast.error('Could not set the reminder', e.message); } finally { setBusy(false); }
  };
  return (
    <Modal title="Add reminder" onClose={onClose}
      footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" onClick={save} disabled={busy || !f.date || (f.repeat === 'daily' && f.until && f.until < f.date)}>{busy ? 'Saving…' : 'Set reminder'}</button></>}>
      <div className="form-grid">
        <Field label="Repeat">
          <Select value={f.repeat} onChange={set('repeat')}>
            <option value="once">Once, on a day</option>
            <option value="daily">Every day</option>
          </Select>
        </Field>
        <Field label={f.repeat === 'daily' ? 'From' : 'Day'}><input type="date" className="input" min={today} value={f.date} onChange={set('date')} /></Field>
        {f.repeat === 'daily' && (
          <Field label="Until (optional)" hint="Leave empty to keep reminding every day until the ticket is done or the reminder is removed.">
            <input type="date" className="input" min={f.date || today} value={f.until} onChange={set('until')} />
          </Field>
        )}
        <Field label="Note (optional)" full><input className="input" maxLength={200} value={f.note} onChange={set('note')} placeholder="e.g. Send the status update to the client" /></Field>
      </div>
      <p className="xs faint" style={{ marginTop: 12 }}>Shown to the ticket’s assignee, its collaborators and everyone assigned to its work scope. The pop-up stays until each person closes it. It stops once the ticket is Completed or Cancelled.</p>
    </Modal>
  );
}
