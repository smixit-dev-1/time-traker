import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, Check, ChevronDown, Download, ExternalLink, Info, KeyRound, Link2, Plus, Trash2 } from 'lucide-react';
import { api, qs } from './api';
import { useAuth, useConfirm, useTimer, useToast } from './context';
import { Empty, Field, Modal, Select, Skeleton, useFetch } from './ui';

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
 * A trigger button opens a floating, searchable list (so a workspace with many labels doesn't blow up the form) —
 * same pattern as PeoplePicker. Selections are applied locally while open and committed once, when it closes.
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
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(value);
  const [filter, setFilter] = useState('');
  const wrap = useRef(null);
  const listEl = useRef(null);
  const [pos, setPos] = useState(null);
  const all = [...labels, ...extra.filter((e) => !labels.some((l) => l.id === e.id))];
  const canCreate = !!projectId && user?.role === 'owner';

  useEffect(() => { if (!open) setDraft(value); }, [value, open]); // follow the saved value while the list is closed
  const close = () => {
    setOpen(false);
    setCreating(false);
    if (draft.join() !== value.join()) onChange(draft); // one save for the whole selection, not one per click
  };
  useEffect(() => {
    if (!open) return undefined;
    const away = (e) => { if (!wrap.current?.contains(e.target) && !listEl.current?.contains(e.target)) close(); };
    const esc = (e) => { if (e.key === 'Escape') { e.stopPropagation(); setDraft(value); setOpen(false); setCreating(false); } };
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', esc, true);
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('keydown', esc, true); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, draft]);
  useLayoutEffect(() => {
    if (!open) return undefined;
    const place = () => {
      const r = wrap.current?.getBoundingClientRect();
      if (!r) return;
      const w = r.width * 0.50;
      const left = Math.min(Math.max(8, r.left), Math.max(8, window.innerWidth - w - 8));
      const below = window.innerHeight - r.bottom - 14;
      const above = r.top - 14;
      const up = below < 220 && above > below; // little room underneath: open upward
      const max = Math.max(160, Math.min(360, up ? above : below));
      setPos({ left, width: w, max, ...(up ? { bottom: window.innerHeight - r.top + 6 } : { top: r.bottom + 6 }) });
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => { window.removeEventListener('resize', place); window.removeEventListener('scroll', place, true); setPos(null); };
  }, [open]);

  const toggleOpen = () => { if (open) return close(); setDraft(value); setFilter(''); setOpen(true); };
  const toggle = (id) => setDraft((d) => (d.includes(id) ? d.filter((x) => x !== id) : [...d, id]));
  const shown = draft.map((id) => all.find((l) => l.id === id)).filter(Boolean);
  const q = filter.trim().toLowerCase();
  const visible = q ? all.filter((l) => (l.name || l.color || '').toLowerCase().includes(q)) : all;

  const create = async () => {
    setBusy(true);
    try {
      const { label } = await api.post(`/projects/${projectId}/labels`, { name, color });
      setExtra((x) => [...x, label]);
      setDraft((d) => [...d, label.id]);
      setName(''); setCreating(false);
      toast.success('Label created', local ? 'It can now be used on every ticket of this workspace.' : 'It now exists in Chronos and on the Trello board.');
      bump();
    } catch (e) { toast.error('Could not create the label', e.message); } finally { setBusy(false); }
  };

  return (
    <div ref={wrap} style={{ position: 'relative' }}>
      <button type="button" className="input sm" onClick={toggleOpen} aria-haspopup="listbox" aria-expanded={open}
        style={{ width: '100%', minHeight: 36, display: 'flex', alignItems: 'center', gap: 8, textAlign: 'left', cursor: 'pointer' }}>
        {shown.length === 0
          ? <span className="faint">{local ? 'No labels yet.' : 'Add labels'}</span>
          : <span className="row wrap" style={{ gap: 4, flex: 1, minWidth: 0 }}>
              {shown.slice(0, 4).map((l) => <span key={l.id} className="lbl" style={{ '--c': labelColor(l.color) }}>{l.name || l.color}</span>)}
              {shown.length > 4 && <span className="xs faint">+{shown.length - 4}</span>}
            </span>}
        <ChevronDown size={14} style={{ marginLeft: 'auto', flex: 'none', opacity: 0.6 }} />
      </button>
      {open && pos && createPortal(
        <div ref={listEl} role="listbox" aria-multiselectable="true" className="ppick-list"
          style={{ position: 'fixed', left: pos.left, right: 'auto', top: pos.top ?? 'auto', bottom: pos.bottom ?? 'auto', width: pos.width, maxHeight: pos.max, zIndex: 1000, overflowY: 'auto', overflowX: 'hidden' }}>
          {(all.length > 8 || (canCreate && !creating)) && (
            <div className="row" style={{ padding: '2px 4px 6px', gap: 6, alignItems: 'center' }}>
              {all.length > 8 && <input className="input sm" autoFocus placeholder="Search labels…" value={filter} onChange={(e) => setFilter(e.target.value)} style={{ flex: '0 1 60%', minWidth: 0 }} />}
              {canCreate && !creating && <button type="button" className="btn sm" style={{ flex: '0 1 40%', minWidth: 0, justifyContent: 'center', gap: 5, padding: '6px 8px' }} onClick={() => setCreating(true)}><Plus size={14} style={{ flex: 'none' }} /> New label</button>}
            </div>
          )}
          {canCreate && creating && (
            <div style={{ margin: 8, padding: 10, border: '1px solid var(--border)', borderRadius: 10 }}>
              <input className="input sm" autoFocus maxLength={40} placeholder="Label name, e.g. Bug" value={name} onChange={(e) => setName(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter' && name.trim()) { e.preventDefault(); create(); } }} />
              <div className="row wrap" style={{ gap: 6, margin: '8px 0' }}>
                {Object.keys(COLORS).map((c) => (
                  <button key={c} type="button" title={c} aria-label={c} aria-pressed={color === c} onClick={() => setColor(c)}
                    style={{ width: 22, height: 22, borderRadius: 6, background: COLORS[c], border: 0, cursor: 'pointer', outline: color === c ? '2px solid var(--text)' : 'none', outlineOffset: 2 }} />
                ))}
              </div>
              <div className="row" style={{ gap: 8 }}>
                <button type="button" className="btn sm primary" onClick={create} disabled={busy || !name.trim()}>{busy ? 'Creating…' : 'Create label'}</button>
                <button type="button" className="btn sm" onClick={() => setCreating(false)} disabled={busy}>Cancel</button>
                {!local && <span className="xs faint">Also created on the Trello board.</span>}
              </div>
            </div>
          )}
          {!all.length && <div className="faint small" style={{ padding: 10 }}>{local ? 'No labels yet.' : 'This board has no labels.'}</div>}
          {all.length > 0 && !visible.length && <div className="faint small" style={{ padding: 10 }}>No labels match “{filter}”</div>}
          {visible.map((l) => {
            const on = draft.includes(l.id);
            return (
              <button key={l.id} type="button" role="option" aria-selected={on} className={on ? 'on' : ''} onClick={() => toggle(l.id)}>
                <span aria-hidden="true" style={{ width: 14, height: 14, flex: 'none', borderRadius: 4, background: labelColor(l.color) }} />
                <span className="ellipsis" style={{ flex: 1 }}>{l.name || l.color}</span>
                {on && <Check size={14} strokeWidth={3} />}
              </button>
            );
          })}
        </div>,
        document.body,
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
export const TRELLO_ACCOUNTS_INFO = 'Each board syncs with the Trello account you pick when adding it.';

/** A small (i) button: hover shows the text, click opens it in a little bubble (closes when you click elsewhere). */
export function InfoTip({ text }) {
  const [open, setOpen] = useState(false);
  return (
    <span style={{ position: 'relative', display: 'inline-flex', alignItems: 'center' }}>
      <button type="button" className="btn ghost icon sm" onClick={() => setOpen((v) => !v)} onBlur={() => setOpen(false)} title={text} aria-label="More info" aria-expanded={open}><Info size={16} /></button>
      {open && (
        <span role="tooltip" className="small" style={{ position: 'absolute', top: 'calc(100% + 6px)', left: 0, zIndex: 30, width: 240, padding: '8px 10px', borderRadius: 8, background: 'var(--surface)', border: '1px solid var(--border)', boxShadow: 'var(--shadow)', color: 'var(--text-2)', fontWeight: 400, whiteSpace: 'normal' }}>{text}</span>
      )}
    </span>
  );
}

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
        : <div className="card-title"><h3><KeyRound size={16} style={{ verticalAlign: -3 }} /> Trello accounts <InfoTip text={TRELLO_ACCOUNTS_INFO} /></h3><button className="btn sm" onClick={() => setModal('add')}><Plus size={14} /> Add account</button></div>}
      {error && !data ? <div className="small" style={{ color: 'var(--danger)' }}>{error.message || String(error)}</div> : !data ? <Skeleton h={60} /> : data.length === 0 ? (
        <Empty icon={KeyRound} title="No Trello account yet">Add one to import boards.</Empty>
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
