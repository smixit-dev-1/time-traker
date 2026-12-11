import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Download, FolderKanban, KeyRound, Pencil, Plus, Search, Unlink, Users } from 'lucide-react';
import { api } from '../api';
import { useAuth, useConfirm, useTimer, useToast } from '../context';
import { Empty, ErrorState, Modal, Select, Skeleton, useFetch } from '../ui';
import { PROJECT_STATUS, ago } from '../format';
import { ProjectFormModal, rememberProject } from './Projects';
import { InfoTip, TRELLO_ACCOUNTS_INFO, TrelloAccountsCard, TrelloImportModal } from '../trello';

const FILTERS = { all: 'All', trello: 'Trello', internal: 'Internal only' };

function WorkspaceRow({ p, accountName, onOpen, onEdit, onDisconnect }) {
  const st = PROJECT_STATUS[p.status] || PROJECT_STATUS.active;
  return (
    <tr className="click" onClick={onOpen}>
      <td>
        <div className="row" style={{ gap: 10 }}><span className="dot-c" style={{ background: p.color, flex: 'none' }} /><b>{p.name}</b></div>
        {p.trello && <div className="xs faint" style={{ marginLeft: 20 }}>{p.trello.name || 'Trello board'}</div>}
      </td>
      <td>
        {p.trello ? <span className="chip" style={{ color: '#4c9aff' }}>Trello</span> : <span className="chip">Internal</span>}
        {p.trello?.syncError && <span className="chip" style={{ color: 'var(--danger)', marginLeft: 6 }} title={p.trello.syncError}>Sync problem</span>}
      </td>
      <td>{p.trello ? (accountName || '—') : <span className="faint">—</span>}</td>
      <td><span className="chip" style={{ color: st.color }}>{st.label}</span></td>
      <td>{p.manager?.name || '—'}</td>
      <td className="tnum">{p.members?.length || 0}</td>
      <td className="small muted">{p.trello ? (p.trello.lastSyncAt ? ago(p.trello.lastSyncAt) : (p.trello.syncing || p.trello.syncJob) ? 'Importing…' : 'Never') : '—'}</td>
      <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
        {onDisconnect && p.trello && <button className="btn ghost icon sm" title="Disconnect from Trello" aria-label="Disconnect from Trello" onClick={(e) => { e.stopPropagation(); onDisconnect(); }}><Unlink size={15} /></button>}
        {onEdit && <button className="btn ghost icon sm" title="Edit workspace" aria-label="Edit workspace" onClick={(e) => { e.stopPropagation(); onEdit(); }}><Pencil size={15} /></button>}
      </td>
    </tr>
  );
}

/** One place for every workspace (project): Trello boards and internal ones, with the Trello accounts behind them. */
export default function Workspaces() {
  const { can, user } = useAuth();
  const [editing, setEditing] = useState(null); // the workspace being edited
  const nav = useNavigate();
  const { version } = useTimer();
  const openWorkspace = (id) => { rememberProject(id); nav('/projects'); }; // a workspace opens in the Projects tab, like everything else
  const { data, error, reload } = useFetch(() => api.get('/projects'), [version]);
  const accounts = useFetch(() => api.get('/trello/accounts'), []);
  const [q, setQ] = useState('');
  const [filter, setFilter] = useState('all');
  const [acct, setAcct] = useState(''); // '' = every Trello account
  const [modal, setModal] = useState(null); // 'new' | 'import' | 'accounts'
  const toast = useToast();
  const confirm = useConfirm();
  const disconnect = async (p) => {
    if (!(await confirm({
      title: `Disconnect “${p.name}” from Trello?`,
      message: 'It stays here with all its tasks, comments and history, but stops syncing. Nothing is changed or deleted in Trello. The board then shows the normal status columns.',
      confirmLabel: 'Disconnect',
    }))) return;
    try {
      const r = await api.post(`/trello/projects/${p.id}/disconnect`, {});
      toast.success('Disconnected from Trello', r.webhookRemoved === false ? 'Live updates could not be removed in Trello; they stay inactive here.' : undefined);
      reload(); accounts.reload();
    } catch (e) { toast.error('Could not disconnect', e.message); }
  };

  const names = useMemo(() => new Map((accounts.data || []).map((a) => [a.id, a.name])), [accounts.data]);
  const list = useMemo(() => (data || [])
    .filter((p) => (filter === 'all' || (filter === 'trello' ? !!p.trello : !p.trello)) && (!acct || (p.trello && (p.trello.accountId || 'env') === acct)) && p.name.toLowerCase().includes(q.trim().toLowerCase()))
    .sort((a, b) => (a.status === 'archived') - (b.status === 'archived') || a.name.localeCompare(b.name)), [data, q, filter, acct]);
  const counts = useMemo(() => ({ all: (data || []).length, trello: (data || []).filter((p) => p.trello).length, internal: (data || []).filter((p) => !p.trello).length }), [data]);

  if (error && !data) return <div className="page"><ErrorState error={error} retry={reload} /></div>;
  return (
    <div className="page">
      <div className="page-head">
        <div><h1>Workspaces</h1><p>Every workspace in one place: boards synced from Trello and internal ones that only live here.</p></div>
        <div className="row wrap" style={{ gap: 8 }}>
          {can.owner && <button className="btn" onClick={() => setModal('accounts')}><KeyRound size={16} /> Trello accounts</button>}
          <button className="btn" onClick={() => setModal('import')}><Download size={16} /> Add Trello workspace</button>
          <button className="btn primary" onClick={() => setModal('new')}><Plus size={17} /> Add internal workspace</button>
        </div>
      </div>

      <div className="row wrap" style={{ gap: 12, marginBottom: 16, alignItems: 'center' }}>
        <div className="pills">{Object.entries(FILTERS).map(([k, v]) => <button key={k} className={filter === k ? 'on' : ''} onClick={() => { setFilter(k); if (k === 'internal') setAcct(''); }}>{v} <span className="xs faint">{counts[k]}</span></button>)}</div>
        {filter !== 'internal' && (accounts.data || []).length > 0 && (
          <Select className="sm" style={{ width: 200 }} value={acct} onChange={(e) => setAcct(e.target.value)} aria-label="Trello account">
            <option value="">All Trello accounts</option>
            {accounts.data.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </Select>
        )}
        <div className="search" style={{ marginLeft: 'auto', minWidth: 220 }}><Search size={16} /><input className="input" aria-label="Search workspaces" placeholder="Search workspaces…" value={q} onChange={(e) => setQ(e.target.value)} /></div>
      </div>

      {!data ? <Skeleton h={160} /> : list.length === 0 ? (
        <div className="card"><Empty icon={FolderKanban} title={data.length ? 'No workspace matches' : 'No workspaces yet'}>{data.length ? 'Try another filter or search.' : 'Add an internal workspace, or import a board from Trello.'}</Empty></div>
      ) : (
        <div className="card" style={{ padding: 8 }}><div className="table-wrap"><table className="table">
          <thead><tr><th>Workspace</th><th>Type</th><th>Trello account</th><th>Status</th><th>Manager</th><th>People</th><th>Last sync</th><th /></tr></thead>
          <tbody>{list.map((p) => <WorkspaceRow key={p.id} p={p} accountName={p.trello ? names.get(p.trello.accountId || 'env') : ''} onOpen={() => openWorkspace(p.id)} onEdit={(can.owner || p.manager?.id === user?.id) ? () => setEditing(p) : null} onDisconnect={p.trello && (can.owner || p.manager?.id === user?.id) ? () => disconnect(p) : null} />)}</tbody>
        </table></div></div>
      )}

      {editing && <ProjectFormModal project={editing} title="Edit workspace" hideDates onClose={() => setEditing(null)} onSaved={() => reload()} />}
      {modal === 'new' && <ProjectFormModal simple title="New internal workspace" submitLabel="Create workspace" onClose={() => setModal(null)} onSaved={(r) => { reload(); if (r?.id) openWorkspace(r.id); }} />}
      {modal === 'import' && <TrelloImportModal title="Add Trello workspace" onClose={() => setModal(null)} onImported={(id) => { reload(); accounts.reload(); openWorkspace(id); }} />}
      {modal === 'accounts' && (
        <Modal wide title="Trello accounts" titleExtra={<InfoTip text={TRELLO_ACCOUNTS_INFO} />} onClose={() => setModal(null)}>
          <TrelloAccountsCard bare onChanged={() => { accounts.reload(); reload(); }} />
        </Modal>
      )}
    </div>
  );
}
