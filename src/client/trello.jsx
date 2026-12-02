import { useMemo, useState } from 'react';
import { AlertTriangle, Check, Download, ExternalLink, KeyRound, Link2, Plus, Trash2 } from 'lucide-react';
import { api, qs } from './api';
import { useAuth, useConfirm, useTimer, useToast } from './context';
import { Field, Modal, Select, Skeleton, useFetch } from './ui';

// Trello label colours (the "_dark" / "_light" variants share the base colour)
const COLORS = { green: '#61bd4f', yellow: '#f2d600', orange: '#ff9f1a', red: '#eb5a46', purple: '#c377e0', blue: '#0079bf', sky: '#00c2e0', lime: '#51e898', pink: '#ff78cb', black: '#344563' };
export const labelColor = (c = '') => COLORS[String(c).split('_')[0]] || '#8b90a8';
// Fallback text for a label with no custom name, e.g. "sky_dark" -> "Sky" — so a label is never just a bare, unreadable bar.
const labelText = (l) => l.name || (l.color ? String(l.color).split('_')[0].replace(/^\w/, (c) => c.toUpperCase()) : 'Label');

/** Coloured Trello labels. Always shows readable text — its own name, or its colour name (e.g. "Blue") as a fallback when it has none. */
export function LabelChips({ labels = [] }) {
  if (!labels?.length) return null;
  return (
    <div className="row wrap" style={{ gap: 4 }}>
      {labels.map((l, i) => (
        <span key={l.trelloId || i} className="lbl" style={{ '--c': labelColor(l.color) }} title={labelText(l)}>{labelText(l)}</span>
      ))}
    </div>
  );
}

/**
 * Pick labels from the board's labels (project.trello.labels). value = array of Trello label ids.
 * With `projectId`, the owner also gets "+ New label": it is created in Chronos AND on the Trello board.
 */
export function LabelPicker({ labels = [], value = [], onChange, projectId, local }) {
  const { user } = useAuth();
  const toast = useToast();
  const { bump } = useTimer();
  const [extra, setExtra] = useState([]); // labels created in this session (the project reloads in the background)
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [color, setColor] = useState('blue');
  const [busy, setBusy] = useState(false);
  const all = [...labels, ...extra.filter((e) => !labels.some((l) => l.id === e.id))];
  const canCreate = !!projectId && user?.role === 'owner';
  const toggle = (id) => onChange(value.includes(id) ? value.filter((x) => x !== id) : [...value, id]);
  const create = async () => {
    setBusy(true);
    try {
      const { label } = await api.post(`/projects/${projectId}/labels`, { name, color });
      setExtra((x) => [...x, label]);
      onChange([...value, label.id]);
      setName(''); setCreating(false);
      toast.success('Label created', local ? 'It can now be used on every ticket of this workspace.' : 'It now exists in Chronos and on the Trello board.');
      bump();
    } catch (e) { toast.error('Could not create the label', e.message); } finally { setBusy(false); }
  };
  return (
    <div>
      <div className="row wrap" style={{ gap: 6 }}>
        {!all.length && <span className="faint small">{local ? 'No labels yet.' : 'This board has no labels.'}</span>}
        {all.map((l) => {
          const on = value.includes(l.id);
          return (
            <button key={l.id} type="button" onClick={() => toggle(l.id)} aria-pressed={on} title={l.name || l.color}
              className="lbl pick" style={{ '--c': labelColor(l.color), opacity: on ? 1 : 0.45, outline: on ? '2px solid var(--text)' : 'none', outlineOffset: 1 }}>
              {on && <Check size={11} strokeWidth={3} />} {l.name || l.color}
            </button>
          );
        })}
        {canCreate && !creating && <button type="button" className="btn sm ghost" onClick={() => setCreating(true)}><Plus size={13} /> New label</button>}
      </div>
      {canCreate && creating && (
        <div style={{ marginTop: 8, padding: 10, border: '1px solid var(--border)', borderRadius: 10 }}>
          <input className="input sm" autoFocus maxLength={40} placeholder="Label name, e.g. Bug" value={name} onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && name.trim()) { e.preventDefault(); create(); } }} />
          <div className="row wrap" style={{ gap: 6, margin: '8px 0' }}>
            {Object.keys(COLORS).map((c) => (
              <button key={c} type="button" title={c} aria-label={c} aria-pressed={color === c} onClick={() => setColor(c)}
                style={{ width: 24, height: 24, borderRadius: 6, background: COLORS[c], border: 0, cursor: 'pointer', outline: color === c ? '2px solid var(--text)' : 'none', outlineOffset: 2 }} />
            ))}
          </div>
          <div className="row" style={{ gap: 8 }}>
            <button type="button" className="btn sm primary" onClick={create} disabled={busy || !name.trim()}>{busy ? 'Creating…' : 'Create label'}</button>
            <button type="button" className="btn sm" onClick={() => setCreating(false)} disabled={busy}>Cancel</button>
            {!local && <span className="xs faint">Also created on the Trello board.</span>}
          </div>
        </div>
      )}
    </div>
  );
}

/** Import a Trello board as a workspace. Step 1: choose the connected Trello account. Step 2: choose one of its boards, or paste a board link. */
export function TrelloImportModal({ onClose, onImported, title = 'Import from Trello' }) {
  const toast = useToast();
  const { user } = useAuth();
  const accounts = useFetch(() => api.get('/trello/accounts'), []);
  const [picked, setPicked] = useState('');
  const [space, setSpace] = useState(''); // '' = every Trello workspace of the account
  const [mode, setMode] = useState('pick'); // 'pick' a board | 'link' paste a board link
  const [adding, setAdding] = useState(false);
  const list = (accounts.data || []).filter((a) => a.active);
  const acct = picked && list.some((a) => a.id === picked) ? picked : list[0]?.id || '';
  const current = list.find((a) => a.id === acct);
  const status = useFetch(() => (acct ? api.get(`/trello/status${qs({ account: acct })}`) : Promise.resolve(null)), [acct]);
  const boards = useFetch(() => (acct && status.data?.configured && !status.data?.error ? api.get(`/trello/boards${qs({ account: acct })}`) : Promise.resolve(null)), [acct, status.data?.configured, status.data?.error]);
  const [link, setLink] = useState('');
  const [busy, setBusy] = useState('');

  const spaces = useMemo(() => [...new Set((boards.data || []).map((b) => b.workspace))].sort((a, b) => a.localeCompare(b)), [boards.data]);
  const shown = (boards.data || []).filter((b) => !space || b.workspace === space);
  const pickAccount = (id) => { setPicked(id); setSpace(''); setLink(''); };

  const run = async (board, key) => {
    setBusy(key);
    try {
      const r = await api.post('/trello/import', { board, account: acct });
      if (r.importing) toast.success(`Importing “${r.name}”`, 'This is a big board: its cards keep coming in on the server for a few minutes. You can keep working meanwhile.');
      else toast.success(`Imported “${r.name}”`, `${r.result.created} cards and ${r.result.subtasks} checklist items.`);
      onImported(r.id);
      onClose();
    } catch (e) { toast.error('Import failed', e.message); } finally { setBusy(''); }
  };

  const cfg = status.data;
  const noAccounts = accounts.data && list.length === 0;
  const label = { fontSize: 11, fontWeight: 700, letterSpacing: '0.08em', textTransform: 'uppercase', color: 'var(--text-3)', marginBottom: 8 };
  return (
    <Modal wide title={title} onClose={onClose}>
      {!accounts.data ? <Skeleton h={90} /> : noAccounts ? (
        <div className="stack" style={{ gap: 12 }}>
          <div className="callout warn"><AlertTriangle size={18} style={{ flex: 'none' }} /><span>No Trello account is connected yet.{user?.role === 'owner' ? ' Connect one with its API key and token.' : ' Ask the admin to connect a Trello account.'}</span></div>
          {user?.role === 'owner' && <div><button className="btn primary" onClick={() => setAdding(true)}><Plus size={15} /> Connect a Trello account</button></div>}
        </div>
      ) : (
        <div className="stack" style={{ gap: 22 }}>
          <section>
            <div style={label}>1 · Trello account</div>
            <div className="row" style={{ gap: 10, alignItems: 'center' }}>
              <Select style={{ flex: 1 }} value={acct} onChange={(e) => pickAccount(e.target.value)} aria-label="Trello account">
                {list.map((a) => <option key={a.id} value={a.id}>{a.name}{a.username ? `  ·  @${a.username}` : ''}</option>)}
              </Select>
              {user?.role === 'owner' && <button className="btn" onClick={() => setAdding(true)}><Plus size={15} /> Add account</button>}
            </div>
            {cfg?.error && <div className="callout danger" style={{ marginTop: 10 }}><AlertTriangle size={18} style={{ flex: 'none' }} /><span>{cfg.error}</span></div>}
          </section>

          {cfg && !cfg.error && (
            <section>
              <div style={label}>2 · Board</div>
              <div className="tabs line" style={{ marginBottom: 14, borderBottom: '1px solid var(--border)' }}>
                <button className={mode === 'pick' ? 'on' : ''} onClick={() => setMode('pick')}>Choose a board</button>
                <button className={mode === 'link' ? 'on' : ''} onClick={() => setMode('link')}>Paste a link</button>
              </div>

              {mode === 'pick' ? (
                !boards.data ? <Skeleton h={90} /> : boards.data.length === 0 ? <div className="faint small">This account has no open boards.</div> : (
                  <div className="stack" style={{ gap: 10 }}>
                    {spaces.length > 1 && (
                      <Select value={space} onChange={(e) => setSpace(e.target.value)} aria-label="Trello workspace">
                        <option value="">All Trello workspaces ({boards.data.length})</option>
                        {spaces.map((w) => <option key={w} value={w}>{w} ({boards.data.filter((b) => b.workspace === w).length})</option>)}
                      </Select>
                    )}
                    <div style={{ border: '1px solid var(--border)', borderRadius: 12, maxHeight: 280, overflowY: 'auto' }}>
                      {shown.map((b, i) => (
                        <div key={b.id} className="row" style={{ gap: 12, padding: '11px 14px', alignItems: 'center', borderTop: i ? '1px solid var(--border)' : 0 }}>
                          <div className="grow" style={{ minWidth: 0 }}>
                            <div className="ellipsis" style={{ fontWeight: 600 }}>{b.name}</div>
                            {spaces.length > 1 && !space && <div className="xs faint ellipsis">{b.workspace}</div>}
                          </div>
                          <a className="btn ghost icon sm" href={b.url} target="_blank" rel="noreferrer" aria-label="Open in Trello" title="Open in Trello"><ExternalLink size={15} /></a>
                          {b.imported
                            ? <span className="chip" style={{ color: 'var(--success)' }}><Check size={12} /> Imported</span>
                            : <button className="btn primary sm" disabled={!!busy} onClick={() => run(b.id, b.id)}>{busy === b.id ? 'Importing…' : <><Download size={14} /> Import</>}</button>}
                        </div>
                      ))}
                    </div>
                  </div>
                )
              ) : (
                <div className="stack" style={{ gap: 8 }}>
                  <div className="row" style={{ gap: 10 }}>
                    <input className="input" autoFocus placeholder="https://trello.com/b/AbCd1234/my-board" value={link} onChange={(e) => setLink(e.target.value)}
                      onKeyDown={(e) => { if (e.key === 'Enter' && link.trim() && !busy) run(link.trim(), 'link'); }} />
                    <button className="btn primary" disabled={!!busy || !link.trim()} onClick={() => run(link.trim(), 'link')}>{busy === 'link' ? 'Checking…' : 'Import'}</button>
                  </div>
                  <div className="xs faint">The link is checked with {current ? <b>{current.name}</b> : 'the selected account'}. If that account cannot see the board, nothing is imported.</div>
                </div>
              )}
            </section>
          )}
          {cfg && !cfg.error && <div className="xs faint">Lists become stages, cards become tasks and labels are kept. Changes sync both ways with Trello.</div>}
        </div>
      )}
      {adding && <TrelloAccountModal onClose={() => setAdding(false)} onSaved={(a) => { setAdding(false); pickAccount(a.id); accounts.reload(); }} />}
    </Modal>
  );
}

/** Add a Trello account (owner), or replace the key / token of an existing one. */
export function TrelloAccountModal({ account, onClose, onSaved }) {
  const toast = useToast();
  const editing = !!account;
  const [f, setF] = useState({ name: account?.name || '', key: '', token: '' });
  const [busy, setBusy] = useState(false);
  const ready = editing ? (f.key || f.token ? !!(f.key && f.token) : true) : !!(f.key && f.token);
  const save = async () => {
    setBusy(true);
    try {
      const body = editing ? { name: f.name, ...(f.key || f.token ? { key: f.key, token: f.token } : {}) } : { name: f.name, key: f.key, token: f.token };
      const a = editing ? await api.patch(`/trello/accounts/${account.id}`, body) : await api.post('/trello/accounts', body);
      toast.success(editing ? 'Trello account updated' : 'Trello account connected', a.username ? `@${a.username}` : '');
      onSaved(a);
    } catch (e) { toast.error(editing ? 'Could not update the account' : 'Could not connect the account', e.message); } finally { setBusy(false); }
  };
  return (
    <Modal title={editing ? 'Edit Trello account' : 'Connect a Trello account'} onClose={onClose}
      footer={<><button className="btn" onClick={onClose} disabled={busy}>Cancel</button><button className="btn primary" onClick={save} disabled={busy || !ready}>{busy ? 'Checking…' : editing ? 'Save' : 'Connect'}</button></>}>
      <div className="stack" style={{ gap: 14 }}>
        <Field label="Display name" hint="Shown when you pick the account. Optional: defaults to the Trello name."><input className="input" maxLength={60} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="e.g. Client A workspace" /></Field>
        <Field label={editing ? 'New API key' : 'API key'} hint={<>Get it at <a href="https://trello.com/power-ups/admin" target="_blank" rel="noreferrer">trello.com/power-ups/admin</a> (your Power-Up, then API key).</>}><input className="input" autoComplete="off" value={f.key} onChange={(e) => setF({ ...f, key: e.target.value })} placeholder={editing ? 'Leave empty to keep the current key' : ''} /></Field>
        <Field label={editing ? 'New token' : 'Token'} hint="Use the “Token” link next to the API key and allow read and write access."><input className="input" type="password" autoComplete="new-password" value={f.token} onChange={(e) => setF({ ...f, token: e.target.value })} placeholder={editing ? 'Leave empty to keep the current token' : ''} /></Field>
        <div className="xs faint">The key and token are checked with Trello, then stored encrypted on the server. They are never shown again.</div>
      </div>
    </Modal>
  );
}

/** Settings card (owner): the connected Trello accounts. */
export function TrelloAccountsCard({ bare, onChanged }) {
  // bare = no card frame / title of its own (it sits inside a popup that already has a title)
  const toast = useToast();
  const confirm = useConfirm();
  const { data, error, reload } = useFetch(() => api.get('/trello/accounts'), []);
  const [modal, setModal] = useState(null); // 'add' | an account
  const toggle = async (a) => {
    try { await api.patch(`/trello/accounts/${a.id}`, { active: !a.active }); reload(); onChanged?.(); } catch (e) { toast.error('Could not change the account', e.message); }
  };
  const remove = async (a) => {
    if (!(await confirm({ title: `Remove “${a.name}”?`, message: 'The account is disconnected from this app. Nothing is deleted in Trello.', danger: true, confirmLabel: 'Remove account' }))) return;
    try { await api.del(`/trello/accounts/${a.id}`); toast.success('Trello account removed'); reload(); onChanged?.(); } catch (e) { toast.error('Could not remove the account', e.message); }
  };
  return (
    <div className={bare ? '' : 'card'}>
      {bare
        ? <div className="row" style={{ justifyContent: 'flex-end', marginBottom: 10 }}><button className="btn sm" onClick={() => setModal('add')}><Plus size={14} /> Add account</button></div>
        : <div className="card-title"><h3><KeyRound size={16} style={{ verticalAlign: -3 }} /> Trello accounts</h3><button className="btn sm" onClick={() => setModal('add')}><Plus size={14} /> Add account</button></div>}
      <p className="small muted" style={{ marginBottom: 10 }}>Connect more than one Trello account. When you import a board you choose which account it comes from, and from then on that board syncs with its own account.</p>
      {error && !data ? <div className="small" style={{ color: 'var(--danger)' }}>{error.message || String(error)}</div> : !data ? <Skeleton h={60} /> : data.length === 0 ? (
        <div className="faint small">No Trello account connected yet.</div>
      ) : (
        <div className="table-wrap"><table className="table">
          <thead><tr><th>Account</th><th>Trello user</th><th>Projects</th><th>Status</th><th /></tr></thead>
          <tbody>{data.map((a) => (
            <tr key={a.id} style={{ opacity: a.active ? 1 : 0.6 }}>
              <td><b>{a.name}</b>{a.source === 'env' && <span className="chip" style={{ marginLeft: 8 }}>From .env</span>}</td>
              <td className="small muted">{a.username ? `@${a.username}` : '—'}</td>
              <td className="tnum">{a.projects}</td>
              <td><span className="chip" style={{ color: a.active ? 'var(--success)' : 'var(--text-3)' }}>{a.active ? 'Active' : 'Off'}</span></td>
              <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                {a.source === 'app' && <>
                  <button className="btn sm ghost" onClick={() => setModal(a)}>Edit</button>
                  <button className="btn sm ghost" onClick={() => toggle(a)}>{a.active ? 'Switch off' : 'Switch on'}</button>
                  <button className="btn ghost icon sm" onClick={() => remove(a)} aria-label="Remove account"><Trash2 size={15} /></button>
                </>}
              </td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
      {modal && <TrelloAccountModal account={modal === 'add' ? null : modal} onClose={() => setModal(null)} onSaved={() => { setModal(null); reload(); onChanged?.(); }} />}
    </div>
  );
}
