import { useRef, useState } from 'react';
import { Download, FileSpreadsheet, Upload, AlertTriangle, Check, RotateCcw, ArrowRight, Plus, PencilLine } from 'lucide-react';
import { api } from './api';
import { useToast } from './context';
import { Modal, Select } from './ui';
import { STATUS } from './format';

/**
 * Admin-only Excel import. Upload -> the server checks the whole file and works out every change (nothing is saved) ->
 * the admin sees the changes laid out like the board -> Apply saves them, Discard throws them away.
 * A file with any problem cannot be applied: the problems are listed so they can be fixed in Excel first.
 */
const KIND = {
  new: { label: 'New', cls: 'new' },
  update: { label: 'Updated', cls: 'upd' },
  same: { label: 'No change', cls: 'same' },
};
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const cap = { fontWeight: 600, textTransform: 'uppercase', letterSpacing: '.04em' };

export default function ImportTasksModal({ project, defaultListId, defaultStatus, onClose, onDone }) {
  const toast = useToast();
  const fileRef = useRef(null);
  const linked = !!project.trello?.boardId;
  const lists = [...(project.trello?.lists || []), ...(project.localLists || []).map((l) => ({ ...l, local: true }))];
  const hasLists = lists.length > 0; // any board list (Trello list or custom list) -> the sheet's List column and the default-list choice apply
  const [file, setFile] = useState(null);
  const scoped = !!(defaultListId || defaultStatus); // opened from one list / column: only that list's tickets
  const [defaultList, setDefaultList] = useState(defaultListId || (linked ? lists[0]?.id : '') || ''); // only used for new rows whose List cell is empty
  const [preview, setPreview] = useState(null); // { fileErrors, rows }
  const [applyErrors, setApplyErrors] = useState(null); // problems found when re-checking just before saving
  const [onlyChanges, setOnlyChanges] = useState(true);
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [progress, setProgress] = useState(null); // { done, total }
  const [outcome, setOutcome] = useState(null);

  const runPreview = async (f, listId) => {
    setBusy(true);
    setApplyErrors(null);
    try {
      setPreview(await api.upload('/tasks/import/preview', f, { project: project.id, defaultList: listId || undefined, defaultStatus, scopeList: defaultListId || undefined, scopeStatus: !defaultListId ? defaultStatus || undefined : undefined }));
    } catch (e) { toast.error('Could not read the file', e.message); setPreview(null); } finally { setBusy(false); }
  };
  const pick = (e) => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (!f) return;
    if (!/\.xlsx$/i.test(f.name)) { toast.error('Not an Excel file', 'Choose an .xlsx file.'); return; }
    setFile(f);
    runPreview(f, defaultList);
  };
  const changeList = (id) => { setDefaultList(id); if (file) runPreview(file, id); };
  const discard = () => { setPreview(null); setFile(null); setApplyErrors(null); };

  const exportTickets = async () => {
    try { await api.download(`/tasks/import/template?project=${project.id}${defaultListId ? `&list=${encodeURIComponent(defaultListId)}` : ''}${!defaultListId && defaultStatus ? `&status=${encodeURIComponent(defaultStatus)}` : ''}`, `${project.name.replace(/[^\w-]+/g, '_')}-tickets.xlsx`); }
    catch (e) { toast.error('Could not export the tickets', e.message); }
  };

  const rows = preview?.rows || [];
  const problems = applyErrors || [...(preview?.fileErrors || []), ...rows.flatMap((r) => r.errors.map((e) => ({ ...e, ticket: r.ticket })))];
  const count = (k) => rows.filter((r) => r.kind === k).length;
  const toApply = rows.filter((r) => r.kind !== 'same');
  const subCount = (k) => rows.reduce((n, r) => n + r.subs.filter((s) => s.kind === k).length, 0);
  const canApply = !!preview && !problems.length && toApply.length > 0 && !busy;

  const apply = async () => {
    const body = { project: project.id, defaultList: defaultList || undefined, defaultStatus, scope: preview.scope || null };
    setBusy(true);
    // 1) check the whole file again right before saving: if anything changed or is wrong, nothing is saved
    try { await api.post('/tasks/import/commit', { ...body, check: true, rows: toApply.map((r) => r.raw) }); }
    catch (e) {
      setBusy(false);
      if (e.data?.errors) setApplyErrors(e.data.errors); else toast.error('Nothing was changed', e.message);
      return;
    }
    // 2) save, a few tickets per request (Trello needs several calls per ticket)
    const chunkSize = linked ? 5 : 25;
    const out = { created: 0, updated: 0, failed: 0, done: [], problems: [] };
    const byN = new Map(rows.map((r) => [r.n, r]));
    const assigned = {};
    let processed = 0;
    setProgress({ done: 0, total: toApply.length });
    try {
      for (let i = 0; i < toApply.length; i += chunkSize) {
        const chunk = toApply.slice(i, i + chunkSize);
        const r = await api.post('/tasks/import/commit', { ...body, rows: chunk.map((x) => x.raw) });
        for (const x of r.results) {
          const row = byN.get(x.n);
          if (x.status === 'created') { out.created += 1; out.done.push({ ...row, ticket: x.ticket || '', kind: 'new' }); }
          else if (x.status === 'updated') { out.updated += 1; out.done.push(row); }
          else if (x.status === 'error') { out.failed += 1; out.problems.push({ n: x.n, ticket: row?.ticket, title: row?.view.title, msg: x.error }); }
        }
        for (const [uid, n] of Object.entries(r.assigned || {})) assigned[uid] = (assigned[uid] || 0) + n;
        processed += chunk.length;
        setProgress({ done: processed, total: toApply.length });
      }
    } catch (e) {
      const left = toApply.slice(processed);
      out.failed += left.length;
      for (const row of left) out.problems.push({ n: row.n, ticket: row.ticket, title: row.view.title, msg: `Not saved: ${e.data?.errors?.[0]?.msg || e.message}` });
    }
    try { await api.post('/tasks/import/finish', { project: project.id, created: out.created, updated: out.updated, failed: out.failed, assigned }); } catch { /* summary only */ }
    setBusy(false);
    setProgress(null);
    setOutcome(out);
    if (out.created || out.updated) onDone?.();
  };

  // ---------------------------------------------------------------- after saving
  if (outcome) {
    const saved = outcome.created + outcome.updated;
    const tone = outcome.failed === 0 ? 'var(--success)' : saved ? 'var(--warn)' : 'var(--danger)';
    return (
      <Modal title="Import finished" onClose={onClose} wide
        footer={<>
          <button className="btn" onClick={() => { setOutcome(null); discard(); }}><RotateCcw size={15} /> Import another file</button>
          <button className="btn primary" onClick={onClose}>Done</button>
        </>}>
        <div className="row" style={{ gap: 14, alignItems: 'center', marginBottom: 16 }}>
          <span style={{ width: 48, height: 48, borderRadius: 999, flex: 'none', display: 'grid', placeItems: 'center', background: `color-mix(in srgb, ${tone} 18%, transparent)`, color: tone }}>
            {saved ? <Check size={26} /> : <AlertTriangle size={26} />}
          </span>
          <div className="row wrap" style={{ gap: 8 }}>
            <span className="chip imp-k new">{outcome.created} created</span>
            <span className="chip imp-k upd">{outcome.updated} updated</span>
            {outcome.failed > 0 && <span className="chip danger">{outcome.failed} failed</span>}
          </div>
        </div>
        {outcome.done.length > 0 && (
          <div className="table-wrap" style={{ maxHeight: 260, overflowY: 'auto' }}>
            <table className="table">
              <thead><tr><th>Ticket</th><th>Title</th>{hasLists && <th>List</th>}<th /></tr></thead>
              <tbody>{outcome.done.map((r) => (
                <tr key={r.n}><td className="imp-mono xs">{r.ticket || '—'}</td><td>{r.view.title}</td>{hasLists && <td>{r.view.list}</td>}<td><span className={`chip imp-k ${KIND[r.kind].cls}`}>{r.kind === 'new' ? 'Created' : 'Updated'}</span></td></tr>
              ))}</tbody>
            </table>
          </div>
        )}
        {outcome.problems.length > 0 && <ProblemTable title="Not saved" problems={outcome.problems} />}
      </Modal>
    );
  }

  // ---------------------------------------------------------------- upload / preview
  const footer = preview ? (
    <>
      <button className="btn" onClick={discard} disabled={busy}>Discard</button>
      <button className="btn primary" onClick={apply} disabled={!canApply}>
        {progress ? `Saving ${progress.done}/${progress.total}…` : busy ? 'Checking…' : toApply.length ? `Apply ${plural(toApply.length, 'change')}` : 'Nothing to apply'}
      </button>
    </>
  ) : <button className="btn" onClick={onClose} disabled={busy}>Cancel</button>;

  return (
    <Modal title="Import tasks from Excel" onClose={busy ? () => {} : onClose} wide footer={footer}>
      <div className={`imp ${preview ? 'has-preview' : ''}`}>
        {!preview ? (
          <div style={{ display: 'grid', gap: 14 }}>
            <div className="row" style={{ justifyContent: 'space-between', gap: 8 }}>
              <span className="xs muted" style={cap}>Excel file</span>
              <button className="btn sm" onClick={exportTickets}><Download size={14} /> Export tickets</button>
            </div>
            <input ref={fileRef} type="file" accept=".xlsx" hidden onChange={pick} />
            <button type="button" className={`imp-drop ${dragging ? 'over' : ''}`} onClick={() => fileRef.current?.click()} disabled={busy}
              onDragOver={(e) => { e.preventDefault(); if (!busy) setDragging(true); }}
              onDragLeave={() => setDragging(false)}
              onDrop={(e) => { e.preventDefault(); setDragging(false); if (!busy) pick({ target: { files: e.dataTransfer.files, value: '' } }); }}>
              {busy ? <><FileSpreadsheet size={26} style={{ color: 'var(--success)' }} /><b>{file?.name}</b><span className="xs muted">Checking…</span></>
                : <><Upload size={26} style={{ color: 'var(--primary)' }} /><b>Choose or drop an .xlsx file</b><span className="xs faint">Up to 200 tickets</span></>}
            </button>
            <div className="row wrap" style={{ gap: 16, alignItems: 'flex-end' }}>
              {hasLists && !scoped && (
                <label style={{ display: 'grid', gap: 4 }}>
                  <span className="xs muted" style={cap}>Default list</span>
                  <Select className="sm" style={{ width: 220 }} value={defaultList} onChange={(e) => changeList(e.target.value)} disabled={busy}>{!linked && <option value="">Status columns (no list)</option>}{lists.map((l) => <option key={l.id} value={l.id}>{l.name}{l.local && linked ? ' (Chronos only)' : ''}</option>)}</Select>
                </label>
              )}
              {defaultStatus && (
                <div style={{ display: 'grid', gap: 4 }}>
                  <span className="xs muted" style={cap}>Column</span>
                  <span className="chip">{project.statusLabels?.[defaultStatus] || STATUS[defaultStatus]?.label}</span>
                </div>
              )}
            </div>
          </div>
        ) : (
          <>
            {/* the file */}
            <div className="row wrap" style={{ gap: 10, justifyContent: 'space-between' }}>
              <span className="row" style={{ gap: 8, minWidth: 0 }}>
                <FileSpreadsheet size={18} style={{ color: 'var(--success)', flex: 'none' }} />
                <b className="imp-trunc">{file?.name}</b>
                {preview.scope && <span className="chip" title="This file can only change these tickets">Only {preview.scope.name}</span>}
              </span>
              {hasLists && !problems.length && !preview.scope && (
                <label className="row xs muted" style={{ gap: 6 }}>
                  <span style={cap}>Default list</span>
                  <Select className="sm" style={{ width: 190 }} value={defaultList} onChange={(e) => changeList(e.target.value)} disabled={busy}>{!linked && <option value="">Status columns (no list)</option>}{lists.map((l) => <option key={l.id} value={l.id}>{l.name}{l.local && linked ? ' (Chronos only)' : ''}</option>)}</Select>
                </label>
              )}
            </div>

            {problems.length > 0 ? (
              <ProblemTable title={`${plural(problems.length, 'problem')} · fix in Excel and upload again`} problems={problems} />
            ) : (
              <>
                {/* summary */}
                <div className="row wrap" style={{ gap: 8, margin: '14px 0 10px', justifyContent: 'space-between' }}>
                  <div className="row wrap" style={{ gap: 6 }}>
                    <span className="chip imp-k new"><Plus size={11} /> {count('new')} new</span>
                    <span className="chip imp-k upd"><PencilLine size={11} /> {count('update')} updated</span>
                    <span className="chip">{count('same')} no change</span>
                    {(subCount('new') > 0 || subCount('update') > 0) && <span className="chip">Work scope: {subCount('new')} new · {subCount('update')} updated</span>}
                  </div>
                  <label className="row xs muted" style={{ gap: 6 }}><input type="checkbox" checked={onlyChanges} onChange={(e) => setOnlyChanges(e.target.checked)} /> Only changes</label>
                </div>
                <ChangeTable rows={onlyChanges ? toApply : rows} hasLists={hasLists} />
              </>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}

/** The changes laid out like the Excel file: each ticket row followed by its work scope rows; changed cells show old → new. */
function ChangeTable({ rows, hasLists }) {
  if (!rows.length) return <div className="imp-empty muted small">No changes. The file matches the board.</div>;
  return (
    <div className="table-wrap imp-table-wrap">
      <table className="table imp-table">
        <thead>
          <tr>
            <th>Ticket no.</th><th>Title / Work scope</th><th>Description</th>{hasLists && <th>List</th>}<th>Priority</th>
            <th>Assigned to</th><th>Due date</th><th>Labels</th><th>Estimate</th><th>Worked</th><th />
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const v = r.view;
            const ch = (...fields) => r.changes.find((c) => fields.includes(c.field));
            return [
              <tr key={r.n} className={`imp-main ${KIND[r.kind].cls}`}>
                <td className="imp-mono xs">{r.ticket || <span className="faint">new</span>}</td>
                <Cell c={ch('Title')} strong>{v.title}</Cell>
                <Cell c={ch('Description')} long>{v.description}</Cell>
                {hasLists && <Cell c={ch('List')}>{v.list}</Cell>}
                <Cell c={ch('Priority')}>{v.priority}</Cell>
                <Cell c={ch('Assigned to')}>{v.assignees.join(', ')}</Cell>
                <Cell c={ch('Due date')}>{v.deadline}</Cell>
                <Cell c={ch('Labels')}>{v.labels.join(', ')}</Cell>
                <Cell c={ch('Estimate')}>{v.estimate}</Cell>
                <Cell c={ch('Worked', 'Worked total')}>{v.worked}</Cell>
                <td><span className={`chip imp-k ${KIND[r.kind].cls}`}>{KIND[r.kind].label}</span></td>
              </tr>,
              ...r.subs.map((s) => {
                const sc = (f) => s.changes.find((c) => c.field === f);
                return (
                  <tr key={`${r.n}-${s.n}`} className={`imp-subrow ${KIND[s.kind].cls}`}>
                    <td className="imp-mono xs faint">{s.ticket || 'new'}</td>
                    <Cell c={sc('Title')}><span className="imp-sub-mark">{s.kind === 'new' ? '+' : s.kind === 'update' ? '~' : '↳'}</span> {s.title}</Cell>
                    <td />{hasLists && <td />}<td />
                    <Cell c={sc('Assigned to')}>{s.assignee}</Cell>
                    <Cell c={sc('Due date')}>{s.deadline}</Cell>
                    <td />
                    <Cell c={sc('Estimate')}>{s.estimate}</Cell>
                    <Cell c={sc('Worked')}>{s.worked}</Cell>
                    <td>{s.kind !== 'same' && <span className={`chip imp-k ${KIND[s.kind].cls}`}>{KIND[s.kind].label}</span>}</td>
                  </tr>
                );
              }),
              r.keptSubs > 0 && (
                <tr key={`${r.n}-kept`} className="imp-subrow"><td /><td colSpan={hasLists ? 10 : 9} className="xs faint">{plural(r.keptSubs, 'work scope item')} not in the file, kept as they are</td></tr>
              ),
            ];
          })}
        </tbody>
      </table>
    </div>
  );
}

/** One cell: the value, or (when it changes) the old value struck through and the new one. */
function Cell({ c, children, strong, long }) {
  if (!c) return <td className={long ? 'imp-long' : undefined} title={long && typeof children === 'string' ? children : undefined}>{strong ? <b>{children}</b> : children || <span className="faint">—</span>}</td>;
  return (
    <td className={`imp-changed ${long ? 'imp-long' : ''}`} title={`${c.from || '—'}\n→\n${c.to || '—'}`}>
      {long ? <span className="imp-to">Changed</span> : <><span className="imp-from">{c.from || '—'}</span> <ArrowRight size={11} style={{ verticalAlign: -1 }} /> <span className="imp-to">{c.to || '—'}</span></>}
    </td>
  );
}

function ProblemTable({ title, problems }) {
  return (
    <div className="imp-problems">
      <div className="row" style={{ gap: 8, color: 'var(--danger)', fontWeight: 600, margin: '14px 0 8px' }}><AlertTriangle size={16} /> {title}</div>
      <div className="table-wrap" style={{ maxHeight: 360, overflowY: 'auto' }}>
        <table className="table">
          <thead><tr><th>Row</th><th>Ticket</th><th>Column</th><th>Problem</th></tr></thead>
          <tbody>{problems.map((p, i) => (
            <tr key={`${p.n}-${i}`}>
              <td>{p.n}</td>
              <td className="imp-mono xs">{p.ticket || p.title || '—'}</td>
              <td className="xs">{p.field || '—'}</td>
              <td className="xs" style={{ color: 'var(--danger)' }}>{p.msg}</td>
            </tr>
          ))}</tbody>
        </table>
      </div>
    </div>
  );
}
