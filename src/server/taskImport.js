// Excel import / export of a workspace's tickets (admin only).
//  parseSheet()    : .xlsx buffer -> main ticket rows (each with its work scope rows) + problems with the file itself
//  resolveRows()   : checks every row against the workspace and works out what would change: a row with a Ticket no. updates that
//                    ticket, a row without one creates a new ticket. Nothing is written here.
//  buildTemplate() : the workspace's tickets as a workbook (the same layout the import reads back), with dropdowns and a guide sheet
// Rows are always checked again on the server when the changes are applied, so the client is never trusted.
import ExcelJS from 'exceljs';
import { Task, User, TimeEntry, TASK_STATUSES, PRIORITIES } from './models/index.js';
import { isLinked } from './trelloSync.js';
import { todayStr } from './util.js';

export const MAX_ROWS = 200;
export const MAX_SUBTASKS = 30;

// field -> accepted header spellings (headers are compared lowercase with everything but letters/digits removed)
const HEADERS = {
  ticket: ['ticketno', 'ticketnumber', 'ticket', 'ticketid', 'chno'],
  title: ['title', 'task', 'taskname', 'name', 'cardtitle', 'cardname'],
  requirement: ['description', 'requirement', 'requirements', 'desc', 'details'],
  list: ['list', 'stage', 'column', 'trellolist', 'sprint'],
  priority: ['priority'],
  assignee: ['assignedto', 'assignee', 'assignees', 'assignto', 'owner'],
  deadline: ['duedate', 'deadline', 'due'],
  estimate: ['estimatehours', 'estimateh', 'estimatehrs', 'estimate', 'hours'],
  labels: ['labels', 'label', 'tags'],
  trello: ['createintrello', 'intrello', 'sendtotrello', 'addtotrello'],
  subtasks: ['workscope', 'subtasks', 'subtask', 'checklist'],
  worked: ['workedhours', 'worked', 'trackedhours', 'tracked'], // read only: checked, never imported
  ref: ['ref'], // hidden: the real ticket behind each exported row, so a Ticket no. can't be changed
};
export const COLUMNS = [
  ['ticket', 'Ticket no.'], ['title', 'Title'], ['requirement', 'Description'], ['list', 'List'], ['priority', 'Priority'],
  ['assignee', 'Assigned to'], ['deadline', 'Due date'],
  ['labels', 'Labels'], ['subtasks', 'Work scope'], ['estimate', 'Estimate hours'], ['worked', 'Worked hours'], ['trello', 'Create in Trello'], ['ref', 'Ref'],
];
const LABEL = Object.fromEntries(COLUMNS);
const fieldOfHeader = (h) => {
  const k = String(h).toLowerCase().replace(/[^a-z0-9]/g, '');
  return Object.keys(HEADERS).find((f) => HEADERS[f].includes(k)) || null;
};

const pad = (n) => String(n).padStart(2, '0');
const fail = (msg) => { const e = new Error(msg); e.status = 400; return e; };

/** Any Excel cell value -> plain text (rich text, hyperlinks, formulas and dates are flattened). */
function cellText(v) {
  if (v == null) return '';
  if (v instanceof Date) return `${v.getUTCFullYear()}-${pad(v.getUTCMonth() + 1)}-${pad(v.getUTCDate())}`; // Excel dates carry no timezone
  if (typeof v === 'object') {
    if (Array.isArray(v.richText)) return v.richText.map((r) => r.text).join('');
    if ('result' in v) return cellText(v.result);
    if ('text' in v) return cellText(v.text);
    if ('error' in v) return '';
    return '';
  }
  return String(v).trim();
}

/** An hours cell: Excel turns a typed "01:30" into a time of day (a Date on 1899-12-30), so read that back as H:MM. */
function durationText(v) {
  if (v && typeof v === 'object' && !(v instanceof Date) && 'result' in v) v = v.result;
  if (v instanceof Date && v.getUTCFullYear() < 1901) {
    const mins = Math.round((v.getTime() - Date.UTC(1899, 11, 30)) / 60000);
    return `${Math.floor(mins / 60)}:${pad(mins % 60)}`;
  }
  return cellText(v);
}

/**
 * Reads the sheet. Returns { rows, fileErrors }: every main ticket row carries its work scope rows in `subs`.
 * A work scope row = no Title, but a Work scope value; it belongs to the main ticket row above it.
 */
export async function parseSheet(buffer) {
  const wb = new ExcelJS.Workbook();
  try { await wb.xlsx.load(buffer); } catch { throw fail('That file could not be read. Upload an Excel .xlsx file (use Export tickets to get one).'); }
  const ws = wb.getWorksheet('Tasks') || wb.worksheets[0];
  if (!ws) throw fail('The workbook has no sheets');
  const fileErrors = [];
  const fields = [];
  ws.getRow(1).eachCell({ includeEmpty: false }, (cell, col) => {
    const name = cellText(cell.value);
    if (!name) return;
    const f = fieldOfHeader(name);
    if (!f) fileErrors.push({ n: 1, field: name, msg: `Column "${name}" is not part of the import. Remove it. Allowed columns: ${COLUMNS.filter(([f]) => f !== 'ref').map(([, l]) => l).join(', ')}` });
    else if (fields.some((x) => x.f === f)) fileErrors.push({ n: 1, field: name, msg: `Column "${name}" appears twice. Keep only one "${LABEL[f]}" column` });
    else fields.push({ f, col });
  });
  if (!fields.some((x) => x.f === 'title')) throw fail('The first row must have a "Title" column. Use Export tickets to get a file in the right layout.');
  const rows = [];
  for (let r = 2; r <= ws.rowCount; r++) {
    const row = ws.getRow(r);
    const raw = { n: r };
    let any = false;
    for (const { f, col } of fields) {
      const v = row.getCell(col).value;
      raw[f] = f === 'estimate' || f === 'worked' ? durationText(v) : cellText(v);
      if (raw[f]) any = true;
    }
    if (!any) continue; // blank row
    // the Total row at the bottom of an exported file: only a "Total" title plus hours
    if (norm(raw.title) === 'total' && Object.keys(raw).every((k) => ['n', 'title', 'estimate', 'worked'].includes(k) || !raw[k])) continue;
    const main = rows[rows.length - 1];
    if (!raw.title && raw.subtasks) {
      if (main) { main.subs.push(raw); continue; }
      raw.orphan = true; // a work scope row with no ticket above it: reported as an error
    }
    raw.subs = [];
    rows.push(raw);
    if (rows.length > MAX_ROWS) throw fail(`Too many tickets. Import at most ${MAX_ROWS} tickets at a time.`);
  }
  if (!rows.length) throw fail('No tickets found in the sheet. Fill in at least one row below the header.');
  // the scope an exported file was made for (hidden Lookups sheet, column D): whole board, one list, or one status column
  let fileScope = null;
  const lk = wb.getWorksheet('Lookups');
  if (lk && cellText(lk.getCell(1, 4).value) === 'Scope') {
    const type = cellText(lk.getCell(2, 4).value);
    const id = cellText(lk.getCell(3, 4).value);
    fileScope = type === 'list' && id ? { list: id } : type === 'status' && id ? { status: id } : {};
  }
  return { rows, fileErrors, fileScope };
}

const norm = (s) => String(s || '').trim().toLowerCase();
const normText = (s) => String(s || '').replace(/\r\n?/g, '\n').trim();
const splitList = (s) => String(s || '').split(/[,;\n]/).map((x) => x.trim()).filter(Boolean);
const dayOf = (d) => (d ? new Date(d).toISOString().slice(0, 10) : '');
const sameSet = (a, b) => a.length === b.length && [...a].sort().join('|') === [...b].sort().join('|');
/** seconds -> "HH:MM" rounded to whole minutes, exactly as the portal shows time */
export const hm = (sec) => { if (sec == null) return ''; const m = Math.round(Math.max(0, sec) / 60); return `${pad(Math.floor(m / 60))}:${pad(m % 60)}`; };
const minutes = (sec) => (sec == null ? null : Math.round(sec / 60));

function parseDeadline(s) {
  if (!s) return { value: null, text: '' };
  let y, m, d, x;
  if ((x = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s))) [y, m, d] = [+x[1], +x[2], +x[3]];
  else if ((x = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(s))) [d, m, y] = [+x[1], +x[2], +x[3]]; // day first
  else return { error: `"${s}" is not a date. Use YYYY-MM-DD or DD/MM/YYYY` };
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return { error: `"${s}" is not a real date` };
  return { value: dt, text: `${y}-${pad(m)}-${pad(d)}` };
}

function parseEstimate(s) {
  if (s === '') return { value: null };
  let h;
  const hm2 = /^(\d+):([0-5]?\d)$/.exec(s);
  if (hm2) h = +hm2[1] + +hm2[2] / 60;
  else h = Number(String(s).replace(/\s*h(ours?)?$/i, '').replace(',', '.'));
  if (!Number.isFinite(h) || h < 0 || h > 10000) return { error: `"${s}" is not a time. Use HH:MM (e.g. 01:30) or hours (e.g. 1.5)` };
  return { value: Math.round(h * 3600) };
}

/** The people a project's work can be assigned to: its team plus its manager (same rule as assertAssignable). */
export async function projectPeople(project) {
  const ids = [...new Set([...(project.members || []), project.manager].filter(Boolean).map(String))];
  return User.find({ _id: { $in: ids }, active: true, pending: { $ne: true }, role: { $ne: 'viewer' } }).select('name email').lean();
}

function personResolver(people) {
  const byEmail = new Map(people.map((u) => [norm(u.email), u]));
  const byName = new Map();
  for (const u of people) byName.set(norm(u.name), [...(byName.get(norm(u.name)) || []), u]);
  return (text) => {
    const k = norm(text);
    if (byEmail.has(k)) return { user: byEmail.get(k) };
    const hits = byName.get(k) || [];
    if (hits.length === 1) return { user: hits[0] };
    if (hits.length > 1) return { error: `"${text}" matches more than one person. Use their email instead` };
    return { error: `"${text}" is not an active member of this workspace's team` };
  };
}

const slug = (s) => norm(s).replace(/[\s-]+/g, '_');
const TRELLO_NO = ['no', 'n', 'false', '0', 'chronos', 'chronos only', 'chronosonly'];
const TRELLO_YES = ['yes', 'y', 'true', '1'];
const listIdOf = (t) => t.localStage || t.trello?.idList || '';

/**
 * Checks raw rows against a workspace and works out the changes. Returns one entry per main ticket row:
 *   { n, kind: 'new' | 'update' | 'same', ticket, taskId, sig, errors: [{ n, field, msg }], changes: [{ field, from, to }],
 *     subs: [{ n, kind, ticket, title, changes }], keptSubs, view, data }
 * `data` (only when there are no errors) is what applying the row needs. `sig` fingerprints the ticket as it was read, so the
 * apply step can refuse a ticket that someone changed in the meantime (the client sends it back as raw.sig).
 */
/** A file's scope as words: "the whole board", the list "This Week", the "In progress" column. */
export function scopeName(project, scope) {
  if (scope?.list) { const l = [...(project.trello?.lists || []), ...(project.localLists || [])].find((x) => x.id === scope.list); return `the list "${l?.name || 'unknown'}"`; }
  if (scope?.status) return `the "${project.statusLabels?.[scope.status] || scope.status.replace(/_/g, ' ')}" column`;
  return 'the whole board';
}

export async function resolveRows(project, rawRows, { defaultListId, forceListId, defaultStatus, scope = null } = {}) {
  // A file exported from one list (or one status column) can only change that list's tickets, and its new tickets go into that list.
  if (!scope && forceListId) scope = { list: forceListId };
  if (scope?.status) defaultStatus = scope.status;
  const linked = isLinked(project);
  // Trello lists (when Trello is reachable) plus the project's Chronos-only lists
  const lists = [...(linked ? project.trello.lists || [] : []), ...(project.localLists || []).map((l) => ({ id: l.id, name: l.name, local: true }))];
  const canLabel = linked || !project.trello?.boardId; // a project without Trello has its own labels
  const boardLabels = linked ? project.trello.labels || [] : canLabel ? project.labels || [] : [];
  // a new row with no List goes to the chosen default list; on a project WITHOUT Trello that means the normal status columns unless one was chosen
  const defaultList = lists.find((l) => l.id === defaultListId) || (linked ? lists[0] : null) || null;
  const scopeList = scope?.list ? lists.find((l) => l.id === scope.list)
    || [...(project.trello?.lists || []).map((l) => ({ id: l.id, name: l.name })), ...(project.localLists || []).map((l) => ({ id: l.id, name: l.name, local: true }))].find((l) => l.id === scope.list)
    || { id: scope.list, name: 'unknown list' } : null;
  const inScope = (t) => (!scope ? true : scope.list ? listIdOf(t) === scope.list : !t.localStage && t.status === scope.status);
  const scopeText = scopeName(project, scope);
  const teamPeople = await projectPeople(project);
  const resolvePerson = personResolver(teamPeople);
  const today = todayStr();

  // everything in the workspace, so rows can be matched to real tickets and compared with them
  const all = await Task.find({ project: project._id }).select('parent title description stage localStage trello chronosOnly priority status assignee collaborators deadline labels estimateSeconds ticketNumber ticketCode updatedAt order').lean();
  const mains = all.filter((t) => !t.parent);
  const subsOf = new Map();
  for (const t of all) if (t.parent) subsOf.set(String(t.parent), [...(subsOf.get(String(t.parent)) || []), t]);
  const byId = new Map(all.map((t) => [String(t._id), t]));
  const mainByNo = new Map(mains.filter((t) => t.ticketNumber != null).map((t) => [t.ticketNumber, t]));
  const people = new Map((await User.find({ _id: { $in: [...new Set(all.flatMap((t) => [t.assignee, ...(t.collaborators || [])]).filter(Boolean).map(String))] } }).select('name email role active pending trelloMemberId').lean()).map((u) => [String(u._id), u]));
  // the same rule as assigning work in the portal (assertAssignable): on the team, and active (or a Trello person waiting for approval), not a viewer
  const teamIds = new Set([...(project.members || []), project.manager].filter(Boolean).map(String));
  const assignable = (id) => { const u = people.get(String(id)); return teamIds.has(String(id)) && (!u || ((u.active || (u.pending && u.trelloMemberId)) && u.role !== 'viewer')); };
  const cantAssign = (id) => `${nameOf(id)} can no longer be given work (not active on this workspace's team). Remove them from Assigned to`;
  const workedOf = new Map((await TimeEntry.aggregate([
    { $match: { task: { $in: all.map((t) => t._id) } } },
    { $group: { _id: '$task', s: { $sum: '$durationSeconds' } } },
  ])).map((x) => [String(x._id), x.s]));
  const worked = (t) => workedOf.get(String(t._id)) || 0;
  const nameOf = (id) => people.get(String(id))?.name || 'someone';
  const listName = (id) => lists.find((l) => l.id === id)?.name || '';
  // a person typed in the sheet: the ticket's own people first (they may have left the team since), then the active team
  const findPerson = (text, current) => {
    const k = norm(text);
    const own = current.find((id) => { const u = people.get(String(id)); return u && (norm(u.email) === k || norm(u.name) === k); });
    if (own) return { id: String(own) };
    const r = resolvePerson(text);
    if (r.error) return r;
    if (!people.has(String(r.user._id))) people.set(String(r.user._id), { ...r.user, active: true }); // so their name shows in the preview
    return { id: String(r.user._id) };
  };
  // Assigning an unassigned ticket from Excel: only by email, and each email must be an active member of this workspace's team
  const activeEmails = new Set(teamPeople.map((u) => norm(u.email)));
  const emailProblem = (tokens) => {
    const wrong = tokens.filter((t) => !activeEmails.has(norm(t)));
    if (!wrong.length) return null;
    return `To assign from Excel, use the person's email (an active member of this workspace's team) instead of: ${wrong.join(', ')}`;
  };
  // titles already on the board, per list, so a new row cannot quietly duplicate a ticket
  const titleKey = (listId, title) => `${listId}|${norm(title)}`;
  const takenTitles = new Map(mains.filter((t) => t.status !== 'cancelled').map((t) => [titleKey(listIdOf(t), t.title), t]));
  const seenTickets = new Set();
  // null when the row's Ticket no. is fine, else { msg, t }: the problem, and the real ticket behind the row (to keep checking the rest of it). `fits` = the Ref points at the right kind of ticket, `label` = its number.
  const lockProblem = (row, text, fits, label) => {
    if (!('ref' in row)) return null; // no Ref column: a hand-made file
    const ref = String(row.ref || '').trim();
    if (!ref) return text ? { msg: `Ticket no. can't be typed in. Leave it empty for a new ${row.title || !row.subtasks ? 'ticket' : 'work scope item'}` } : null;
    const t = byId.get(ref);
    if (!t || !fits(t)) return { msg: `This row's ticket${text ? ` (${text})` : ''} doesn't belong here any more. Export the tickets again` };
    if (norm(text) !== norm(label(t))) return { msg: `Ticket no. can't be changed. This row is ${label(t)}. Put ${label(t)} back`, t };
    return null;
  };

  return rawRows.map((raw) => {
    const errors = [];
    const err = (n, field, msg) => errors.push({ n, field: LABEL[field] || field, msg });
    const str = (k, r = raw) => String(r[k] ?? '').trim();
    const n = raw.n;
    if (raw.orphan) err(n, 'subtasks', 'This work scope row has no ticket above it. Put it right below its ticket, or give it a Title to make it a ticket');

    // which ticket this row is
    let cur = null;
    const ticketText = str('ticket');
    // An exported file carries a hidden Ref per row (the real ticket). The Ticket no. must still match it: numbers can't be changed,
    // cleared, typed into a new row or copied to another row. A hand-made file without the Ref column is matched by number only.
    const locked = lockProblem(raw, ticketText, (t) => !t.parent, (t) => `CH-${t.ticketNumber}`);
    if (locked) {
      err(n, 'ticket', locked.msg);
      if (locked.t) { cur = locked.t; if (seenTickets.has(String(cur._id))) err(n, 'ticket', `CH-${cur.ticketNumber} is in the file more than once`); seenTickets.add(String(cur._id)); }
    } else if (ticketText) {
      const m = /^ch[-\s]?(\d+)$/i.exec(ticketText);
      if (/^ch[-\s]?\d+\.\d+$/i.test(ticketText)) err(n, 'ticket', `${ticketText} is a work scope number. Put it on a work scope row (empty Title) below its ticket`);
      else if (!m) err(n, 'ticket', `"${ticketText}" is not a ticket number. Use the CH-number from the portal, or leave it empty for a new ticket`);
      else {
        cur = mainByNo.get(Number(m[1])) || null;
        if (!cur) err(n, 'ticket', `CH-${m[1]} is not a ticket of this workspace`);
        else if (seenTickets.has(String(cur._id))) err(n, 'ticket', `CH-${m[1]} is in the file more than once`); // still compared, so only the real problem is listed
        else seenTickets.add(String(cur._id));
      }
    }
    const curSubs = cur ? subsOf.get(String(cur._id)) || [] : [];
    const sig = cur ? [cur.updatedAt, ...curSubs.map((s) => s.updatedAt)].map((d) => new Date(d).getTime()).join('.') : null;
    if (cur && raw.sig !== undefined && raw.sig !== sig) err(n, 'ticket', `CH-${cur.ticketNumber} was changed in the portal after this file was checked. Upload the file again`);

    const title = str('title');
    if (!title && !raw.orphan) err(n, 'title', 'Title is required');
    else if (title.length > 300) err(n, 'title', 'Title is longer than 300 characters');
    if (str('subtasks') && !raw.orphan) err(n, 'subtasks', 'Put each work scope item in its own row below the ticket (Title empty), not on the ticket row');

    // list
    let list = null;
    let listKept = false; // the ticket stays where it is (also when its list has since been removed from the board)
    if (cur && !inScope(cur)) err(n, 'ticket', `CH-${cur.ticketNumber} is ${cur.localStage || cur.trello?.idList ? `in "${cur.stage || listName(listIdOf(cur)) || 'another list'}"` : `in the "${cur.status.replace(/_/g, ' ')}" column`}. This file can only change tickets of ${scopeText}. Remove this row`);
    if (scope && !cur) {
      // new ticket: always into the file's list / column
      const v = str('list');
      if (scopeList) { if (v && norm(v) !== norm(scopeList.name)) err(n, 'list', `New tickets go into "${scopeList.name}" (this file is for that list). Leave List empty or put "${scopeList.name}"`); list = scopeList; }
      else if (v) err(n, 'list', `New tickets go into ${scopeText}. Leave List empty`);
    } else if (lists.length) {
      const v = str('list');
      if (v) {
        list = lists.find((l) => norm(l.name) === norm(v)) || null;
        if (!list && cur && norm(v) === norm(cur.stage)) listKept = true;
        else if (!list) err(n, 'list', `List "${v}" does not exist on this board. Use one of: ${lists.map((l) => l.name).join(', ')}`);
      } else if (cur) err(n, 'list', `List is empty. ${cur.stage ? `CH-${cur.ticketNumber} is in "${cur.stage}"` : 'Choose a list'}`);
      else list = defaultList;
    } else if (str('list')) {
      if (cur && norm(str('list')) === norm(cur.stage)) listKept = true; // unchanged (e.g. Trello is not reachable right now)
      else err(n, 'list', cur?.stage ? `List can't be changed from Excel (CH-${cur.ticketNumber} is in "${cur.stage}"). Move it in the portal` : 'This workspace has no lists. Leave List empty');
    }

    // priority
    let priority = cur?.priority || 'medium';
    if (str('priority')) {
      priority = slug(str('priority'));
      if (!PRIORITIES.includes(priority)) err(n, 'priority', `Priority "${str('priority')}" must be one of: ${PRIORITIES.join(', ')}`);
    } else if (cur) err(n, 'priority', `Priority is empty. Use one of: ${PRIORITIES.join(', ')}`);

    // people: the first one is the main person, the others join the ticket
    const curTeam = cur ? [cur.assignee, ...(cur.collaborators || [])].filter(Boolean).map(String) : [];
    const team = [];
    for (const name of splitList(str('assignee'))) {
      const r = findPerson(name, curTeam);
      if (r.error) err(n, 'assignee', r.error);
      else if (!team.includes(r.id)) team.push(r.id);
    }

    // dates, hours
    const dl = parseDeadline(str('deadline'));
    if (dl.error) err(n, 'deadline', dl.error);
    const est = parseEstimate(str('estimate'));
    if (est.error) err(n, 'estimate', est.error);
    const wk = parseEstimate(str('worked'));
    if (wk.error) err(n, 'worked', wk.error);
    else if (str('worked') && !cur && wk.value) err(n, 'worked', 'Worked hours can be set once the ticket exists. Leave it empty for a new ticket');

    // labels (Trello colour tags)
    const curLabelNames = (cur?.labels || []).map((l) => l.name || l.color).filter(Boolean);
    let labelIds = null; // null = unchanged
    const labelNames = splitList(str('labels'));
    if (labelNames.length && !canLabel && !(cur && sameSet(labelNames.map(norm), curLabelNames.map(norm)))) err(n, 'labels', curLabelNames.length ? `Trello labels can't be read right now, so they can't be changed. Put back: ${curLabelNames.join(', ')}` : 'This workspace is not linked to Trello, so it has no labels. Leave Labels empty');
    else if (canLabel && !(cur && sameSet(labelNames.map(norm), curLabelNames.map(norm)))) {
      labelIds = [];
      for (const name of labelNames) {
        const l = boardLabels.find((x) => norm(x.name || x.color) === norm(name));
        if (!l) err(n, 'labels', `Label "${name}" does not exist on the board. Use: ${boardLabels.map((x) => x.name || x.color).filter(Boolean).join(', ') || 'none'}`);
        else if (!labelIds.includes(l.id)) labelIds.push(l.id);
      }
    }

    // Create in Trello
    const tv = norm(str('trello'));
    if (tv && !TRELLO_NO.includes(tv) && !TRELLO_YES.includes(tv)) err(n, 'trello', `Create in Trello must be yes or no, not "${str('trello')}"`);
    const inTrello = !TRELLO_NO.includes(tv) && !list?.local;
    if (cur && tv) {
      const now = cur.chronosOnly ? 'no' : cur.trello?.cardId ? 'yes' : '';
      const want = TRELLO_NO.includes(tv) ? 'no' : 'yes';
      if (now && want !== now) err(n, 'trello', `Create in Trello can't be changed for an existing ticket (CH-${cur.ticketNumber} is "${now}"). Use "Add to Trello" in the ticket instead`);
    }

    // new ticket: not a copy of one already on the board
    if (!cur && title && !raw.orphan) {
      const key = titleKey(list?.id || '', title);
      const twin = takenTitles.get(key);
      if (twin) err(n, 'title', twin.ticketNumber ? `"${title}" already exists${list ? ` in ${list.name}` : ''} as CH-${twin.ticketNumber}. Put CH-${twin.ticketNumber} in Ticket no. to update it, or change the title` : `"${title}" is in the file more than once${list ? ` for ${list.name}` : ''}`);
      else takenTitles.set(key, { ticketNumber: null });
    }

    // work scope rows
    const subs = [];
    const subPatches = [];
    let subWorked = 0; // tracked time of the work scope rows in the file, after this import
    const subWorkedSeen = new Set();
    const newSubs = [];
    const seenSubs = new Set();
    for (const s of raw.subs || []) {
      const sn = s.n;
      for (const f of ['requirement', 'list', 'priority', 'labels', 'trello']) if (str(f, s)) err(sn, f, `${LABEL[f]} is not used on a work scope row. Clear it`);
      const sTitle = str('subtasks', s);
      if (sTitle.length > 300) err(sn, 'subtasks', 'Work scope title is longer than 300 characters');
      let sCur = null;
      const sNo = str('ticket', s);
      const sLocked = lockProblem(s, sNo, (t) => !!t.parent && (!cur || String(t.parent) === String(cur._id)), (t) => t.ticketCode);
      if (sLocked) {
        err(sn, 'ticket', sLocked.msg);
        if (sLocked.t) { sCur = sLocked.t; if (seenSubs.has(String(sCur._id))) err(sn, 'ticket', `${sCur.ticketCode} is in the file more than once`); seenSubs.add(String(sCur._id)); }
      } else if (sNo) {
        if (!cur) err(sn, 'ticket', ticketText ? `${sNo} can't be checked because the ticket above has a problem` : `${sNo} belongs to an existing ticket, but the ticket above is new. Remove the number to add it as new work scope`);
        else {
          sCur = curSubs.find((x) => norm(x.ticketCode) === norm(sNo)) || null;
          if (!sCur) err(sn, 'ticket', `${sNo} is not a work scope item of CH-${cur.ticketNumber}`);
          else if (seenSubs.has(String(sCur._id))) err(sn, 'ticket', `${sNo} is in the file more than once`);
          else seenSubs.add(String(sCur._id));
        }
      }
      const sPeople = splitList(str('assignee', s));
      let sAssignee = null;
      if (sPeople.length > 1) err(sn, 'assignee', 'A work scope item has one person. Put only one name');
      else if (sPeople.length) { const r = findPerson(sPeople[0], [sCur?.assignee, ...curTeam].filter(Boolean)); if (r.error) err(sn, 'assignee', r.error); else sAssignee = r.id; }
      const sDl = parseDeadline(str('deadline', s));
      if (sDl.error) err(sn, 'deadline', sDl.error);
      const sEst = parseEstimate(str('estimate', s));
      if (sEst.error) err(sn, 'estimate', sEst.error);
      const sWk = parseEstimate(str('worked', s));
      if (sWk.error) err(sn, 'worked', sWk.error);
      else if (str('worked', s) && !sCur && sWk.value) err(sn, 'worked', 'Worked hours can be set once the work scope item exists. Leave it empty for a new one');
      if (sCur) {
        const changes = [];
        const patch = {};
        if (sTitle !== sCur.title) { changes.push({ field: 'Title', from: sCur.title, to: sTitle }); patch.title = sTitle; }
        if (!sCur.assignee && sAssignee) {
          // nobody on it yet: it may be assigned from Excel, by the email of an active team member
          const bad = emailProblem(sPeople);
          if (bad) err(sn, 'assignee', bad);
          else if (!assignable(sAssignee)) err(sn, 'assignee', cantAssign(sAssignee));
          changes.push({ field: 'Assigned to', from: '—', to: nameOf(sAssignee) }); patch.assignee = sAssignee;
        } else if (String(sAssignee || '') !== String(sCur.assignee || '')) err(sn, 'assignee', `Assigned to can't be changed from Excel (${sCur.ticketCode} is assigned to ${sCur.assignee ? nameOf(sCur.assignee) : 'nobody'}). Change it in the portal`);
        let sWorked = null; // new tracked time for this item, when its Worked hours were edited
        if (str('worked', s) && !sWk.error && minutes(sWk.value) !== minutes(worked(sCur))) {
          sWorked = sWk.value;
          changes.push({ field: 'Worked', from: hm(worked(sCur)), to: hm(sWorked) });
          if (sWorked > worked(sCur) && !sCur.assignee && !patch.assignee) err(sn, 'worked', `${sCur.ticketCode} has nobody assigned, so time can't be added to it. Put the person's email in Assigned to (or assign it in the portal) first`);
        }
        subWorked += sWorked ?? worked(sCur);
        subWorkedSeen.add(String(sCur._id));
        if ((sDl.text || '') !== dayOf(sCur.deadline)) {
          if (sDl.text && sDl.text < today) err(sn, 'deadline', `Due date ${sDl.text} is in the past`);
          changes.push({ field: 'Due date', from: dayOf(sCur.deadline) || '—', to: sDl.text || '—' }); patch.deadline = sDl.value;
        }
        if (minutes(sEst.value ?? null) !== minutes(sCur.estimateSeconds)) { changes.push({ field: 'Estimate', from: hm(sCur.estimateSeconds) || '—', to: hm(sEst.value) || '—' }); patch.estimateSeconds = sEst.value ?? null; }
        if (changes.length) subPatches.push({ taskId: String(sCur._id), patch, worked: sWorked });
        subs.push({ n: sn, kind: changes.length ? 'update' : 'same', ticket: sCur.ticketCode, title: sTitle, changes, estimate: hm(sEst.value), assignee: sAssignee ? nameOf(sAssignee) : '', deadline: sDl.text || '', worked: hm(sWorked ?? worked(sCur)) });
      } else {
        if (sDl.text && sDl.text < today) err(sn, 'deadline', `Due date ${sDl.text} is in the past`);
        const who = sAssignee || team[0] || null;
        if (who && !assignable(who)) err(sn, 'assignee', cantAssign(who));
        newSubs.push({ title: sTitle, estimateSeconds: sEst.value ?? null, assignee: sAssignee, deadline: sDl.value || null });
        subs.push({ n: sn, kind: 'new', ticket: '', title: sTitle, changes: [], estimate: hm(sEst.value), assignee: nameOf(sAssignee || team[0]) === 'someone' ? '' : nameOf(sAssignee || team[0]), deadline: sDl.text || '', worked: '' });
      }
    }
    if (newSubs.length > MAX_SUBTASKS) err(n, 'subtasks', `At most ${MAX_SUBTASKS} new work scope items per ticket`);
    const keptSubs = cur ? curSubs.filter((x) => !seenSubs.has(String(x._id))).length : 0; // not in the file: left exactly as they are

    // what changes on an existing ticket
    const changes = [];
    const patch = {};
    let entryKind = 'new';
    let fromList = '';
    let mainWorked = null; // new tracked time of a ticket without work scope, when its Worked hours were edited
    if (cur) {
      if (title && title !== cur.title) { changes.push({ field: 'Title', from: cur.title, to: title }); patch.title = title; }
      if (normText(str('requirement')) !== normText(cur.description)) { changes.push({ field: 'Description', from: normText(cur.description), to: normText(str('requirement')), long: true }); patch.description = normText(str('requirement')); }
      if (list && !listKept && list.id !== listIdOf(cur)) err(n, 'list', `List can't be changed from Excel (CH-${cur.ticketNumber} is in "${cur.stage || listName(listIdOf(cur)) || '—'}"). Move it in the portal`);
      if (priority !== cur.priority && PRIORITIES.includes(priority)) { changes.push({ field: 'Priority', from: cur.priority, to: priority }); patch.priority = priority; }
      const mainChanged = String(team[0] || '') !== String(cur.assignee || '');
      const othersChanged = !sameSet(team.slice(1), (cur.collaborators || []).map(String));
      if (!curTeam.length && team.length) {
        // nobody on it yet: it may be assigned from Excel, by the emails of active team members (the first one is the main person)
        const bad = emailProblem(splitList(str('assignee')));
        if (bad) err(n, 'assignee', bad);
        for (const id of team) if (!assignable(id)) err(n, 'assignee', cantAssign(id));
        changes.push({ field: 'Assigned to', from: '—', to: team.map(nameOf).join(', ') });
        patch.assignee = team[0];
        if (team.length > 1) patch.collaborators = team.slice(1);
      } else if (mainChanged || othersChanged) err(n, 'assignee', `Assigned to can't be changed from Excel (CH-${cur.ticketNumber}: ${curTeam.map(nameOf).join(', ') || 'nobody'}). Change people in the portal`);
      // Worked hours: a ticket with work scope shows their total (accepted as the old total or the new one after the edited rows);
      // a ticket without work scope has its own time, which can be set here
      if (curSubs.length) {
        // shown on the card: the ticket's total moves when its work scope time is edited (nothing is saved on the ticket itself)
        const own = worked(cur);
        const before = own + curSubs.reduce((t, x) => t + worked(x), 0);
        const after = own + subWorked + curSubs.filter((x) => !subWorkedSeen.has(String(x._id))).reduce((t, x) => t + worked(x), 0);
        if (minutes(before) !== minutes(after)) changes.push({ field: 'Worked total', from: hm(before), to: hm(after) });
      }
      if (str('worked') && !wk.error) {
        const own = worked(cur);
        if (curSubs.length) {
          const before = own + curSubs.reduce((t, x) => t + worked(x), 0);
          const after = own + subWorked + curSubs.filter((x) => !subWorkedSeen.has(String(x._id))).reduce((t, x) => t + worked(x), 0);
          if (![minutes(before), minutes(after)].includes(minutes(wk.value))) err(n, 'worked', `CH-${cur.ticketNumber}'s Worked hours are the total of its work scope (${hm(after)}). Change the work scope rows instead`);
        } else if (minutes(wk.value) !== minutes(own)) {
          mainWorked = wk.value;
          changes.push({ field: 'Worked', from: hm(own), to: hm(mainWorked) });
          if (mainWorked > own && !cur.assignee && !patch.assignee) err(n, 'worked', `CH-${cur.ticketNumber} has nobody assigned, so time can't be added to it. Put the person's email in Assigned to (or assign it in the portal) first`);
        }
      }
      if ((dl.text || '') !== dayOf(cur.deadline)) {
        if (dl.text && dl.text < today) err(n, 'deadline', `Due date ${dl.text} is in the past`);
        changes.push({ field: 'Due date', from: dayOf(cur.deadline) || '—', to: dl.text || '—' }); patch.deadline = dl.value;
      }
      if (labelIds) { changes.push({ field: 'Labels', from: curLabelNames.join(', ') || '—', to: labelNames.join(', ') || '—' }); patch.labelIds = labelIds; }
      if (!est.error && minutes(est.value ?? null) !== minutes(cur.estimateSeconds)) { changes.push({ field: 'Estimate', from: hm(cur.estimateSeconds) || '—', to: hm(est.value) || '—' }); patch.estimateSeconds = est.value ?? null; }
      entryKind = changes.length || subPatches.length || newSubs.length ? 'update' : 'same';
    } else {
      if (dl.text && dl.text < today) err(n, 'deadline', `Due date ${dl.text} is in the past`);
      for (const id of team) if (!assignable(id)) err(n, 'assignee', cantAssign(id));
    }

    const view = {
      ticket: cur ? `CH-${cur.ticketNumber}` : '', title: title || '(no title)',
      listId: listKept || !list ? (cur ? listIdOf(cur) : '') : list.id,
      list: listKept || !list ? (cur?.stage || '') : list.name, fromList,
      priority, assignees: team.map(nameOf), deadline: dl.text || '', labels: labelNames,
      estimate: hm(est.value), description: normText(str('requirement')), worked: cur ? (str('worked') && !wk.error ? hm(wk.value) : '') : '', status: cur?.status || (TASK_STATUSES.includes(defaultStatus) ? defaultStatus : 'todo'),
      order: cur?.order ?? Number.MAX_SAFE_INTEGER,
    };
    let data = null;
    if (!errors.length) {
      data = cur
        ? { taskId: String(cur._id), patch, worked: mainWorked, subPatches, newSubs }
        : {
            title, description: normText(str('requirement')), status: view.status, priority,
            assignee: team[0] || null, collaborators: team.slice(1),
            deadline: dl.value || null, estimateSeconds: est.value ?? null, manualEstimate: est.value != null,
            stageId: list?.id, labelIds: labelIds || [], inTrello, subtasks: newSubs,
          };
    }
    return { n, kind: entryKind, ticket: view.ticket, taskId: cur ? String(cur._id) : null, sig, errors, changes, subs, keptSubs, view, data };
  });
}

/** The workspace's tickets as a workbook in the layout the import reads back: header row + dropdowns, plus a guide sheet. */
export async function buildTemplate(project, only = {}) {
  const linked = isLinked(project);
  const people = await projectPeople(project);
  const lists = [...(linked ? (project.trello.lists || []).map((l) => l.name) : []), ...(project.localLists || []).map((l) => l.name)];
  const canLabel = linked || !project.trello?.boardId;
  const labels = (linked ? project.trello.labels || [] : canLabel ? project.labels || [] : []).map((l) => l.name || l.color).filter(Boolean);

  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Tasks', { views: [{ state: 'frozen', ySplit: 1 }] });
  ws.columns = COLUMNS.map(([, label], i) => ({ header: label, key: label, width: [12, 34, 44, 20, 12, 40, 14, 22, 44, 14, 14, 16, 28][i] }));
  const head = ws.getRow(1);
  head.font = { bold: true, color: { argb: 'FF1F2937' } };
  head.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE5E7EB' } };
  const col = (field) => COLUMNS.findIndex(([f]) => f === field) + 1;
  ws.getColumn(col('ref')).hidden = true;
  ws.getColumn(col('requirement')).alignment = { wrapText: true, vertical: 'top' };
  ws.getColumn(col('subtasks')).alignment = { wrapText: true, vertical: 'top' };

  // The tickets in this workspace, each followed by its work scope rows.
  // Opened from one list's import button: only that list's tickets go in the file (no list = the whole board).
  const scope = { project: project._id, parent: null };
  if (only.listId) scope.$or = [{ localStage: String(only.listId) }, { localStage: { $in: [null, ''] }, 'trello.idList': String(only.listId) }];
  else if (only.status) { scope.status = String(only.status); scope.localStage = { $in: [null, ''] }; }
  const existing = await Task.find(scope).sort({ order: 1, createdAt: 1 }).limit(MAX_ROWS);
  if (existing.length) {
    const subs = await Task.find({ parent: { $in: existing.map((t) => t._id) } }).sort({ order: 1, createdAt: 1 });
    const users = new Map((await User.find({ _id: { $in: [...new Set([...existing, ...subs].flatMap((t) => [t.assignee, ...(t.collaborators || [])]).filter(Boolean).map(String))] } }).select('name email')).map((u) => [String(u._id), u]));
    const who = (id) => { const u = users.get(String(id)); return !u ? '' : /@trello\.invalid$/i.test(u.email) ? u.name : u.email; }; // people who have not signed up yet have no real email
    const byParent = new Map();
    for (const sb of subs) byParent.set(String(sb.parent), [...(byParent.get(String(sb.parent)) || []), sb]);
    // worked time per ticket / work scope item, from the time entries
    const workedOf = new Map((await TimeEntry.aggregate([
      { $match: { task: { $in: [...existing, ...subs].map((t) => t._id) } } },
      { $group: { _id: '$task', s: { $sum: '$durationSeconds' } } },
    ])).map((x) => [String(x._id), x.s]));
    const worked = (t) => workedOf.get(String(t._id)) || 0;
    let r = 2;
    let totalEstimate = 0;
    let totalWorked = 0;
    const cell = (row, field) => row.getCell(col(field));
    existing.forEach((t) => {
      const row = ws.getRow(r++);
      const set = (field, v) => { cell(row, field).value = v; };
      set('ticket', t.ticketNumber != null ? `CH-${t.ticketNumber}` : '');
      set('ref', String(t._id));
      set('title', t.title);
      cell(row, 'title').font = { bold: true };
      set('requirement', t.description || '');
      set('list', t.stage || '');
      set('priority', t.priority);
      set('assignee', [t.assignee, ...(t.collaborators || [])].filter(Boolean).map(who).filter(Boolean).join(', ')); // everyone on the ticket; the first one is the main person
      set('deadline', dayOf(t.deadline));
      set('labels', (t.labels || []).map((l) => l.name || l.color).filter(Boolean).join(', '));
      set('trello', t.chronosOnly ? 'no' : t.trello?.cardId ? 'yes' : '');
      // the same numbers as the ticket popup: the main ticket's own estimate (never the sum of its work scope), and worked time =
      // its own time plus all its work scope time
      const kids = byParent.get(String(t._id)) || [];
      const done = worked(t) + kids.reduce((n, sb) => n + worked(sb), 0);
      set('estimate', hm(t.estimateSeconds));
      set('worked', hm(done));
      cell(row, 'estimate').font = { bold: true };
      cell(row, 'worked').font = { bold: true };
      totalEstimate += t.estimateSeconds || 0;
      totalWorked += done;
      // its work scope, one row each right below it (Title left empty = "belongs to the ticket above")
      for (const sb of kids) {
        const sr = ws.getRow(r++);
        cell(sr, 'ticket').value = sb.ticketCode || '';
        cell(sr, 'ref').value = String(sb._id);
        cell(sr, 'subtasks').value = sb.title;
        cell(sr, 'estimate').value = hm(sb.estimateSeconds);
        cell(sr, 'worked').value = hm(worked(sb));
        cell(sr, 'assignee').value = sb.assignee ? who(sb.assignee) : '';
        cell(sr, 'deadline').value = dayOf(sb.deadline);
        for (let c = 1; c <= COLUMNS.length; c++) {
          sr.getCell(c).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF3F4F6' } };
          sr.getCell(c).font = { color: { argb: 'FF4B5563' } };
        }
      }
    });
    // grand total of all the tickets in the file (skipped on import)
    const tr = ws.getRow(r + 1);
    cell(tr, 'title').value = 'Total';
    cell(tr, 'estimate').value = hm(totalEstimate);
    cell(tr, 'worked').value = hm(totalWorked);
    for (const f of ['title', 'estimate', 'worked']) cell(tr, f).font = { bold: true };
    for (let c = 1; c <= COLUMNS.length; c++) tr.getCell(c).border = { top: { style: 'medium', color: { argb: 'FF6B7280' } } };
  }
  // What can't be changed from Excel is locked: the sheet is protected with every cell unlocked except, on the exported rows, Ticket no.,
  // List, Assigned to, Create in Trello and the hidden Ref (change those in the portal). New rows stay fully editable.
  // Typing, dropdowns, inserting rows and formatting all still work. (On upload the hidden Ref is checked too, in case protection is removed.)
  const lastRow = Math.max(MAX_ROWS + 1, ws.rowCount);
  const LOCKED = ['ticket', 'list', 'assignee', 'trello', 'ref'];
  for (let r = 1; r <= lastRow; r++) {
    const exported = r > 1 && !!ws.getCell(r, col('ref')).value;
    // Assigned to stays open where nobody is assigned yet, so an unassigned ticket / work scope can be given to someone from Excel
    const unassigned = exported && !cellText(ws.getCell(r, col('assignee')).value);
    for (let c = 1; c <= COLUMNS.length; c++) { const fld = COLUMNS[c - 1][0]; ws.getCell(r, c).protection = { locked: r === 1 || (exported && LOCKED.includes(fld) && !(fld === 'assignee' && unassigned)) }; }
  }
  await ws.protect('', { selectLockedCells: true, selectUnlockedCells: true, formatCells: true, formatColumns: true, formatRows: true, insertRows: true, insertHyperlinks: true, autoFilter: true });
  // hours stay text, so Excel never turns 01:30 into a time of day
  for (const f of ['ticket', 'estimate', 'worked']) ws.getColumn(col(f)).numFmt = '@';

  const lookups = wb.addWorksheet('Lookups', { state: 'hidden' });
  lookups.getColumn(1).values = ['Lists', ...lists];
  lookups.getColumn(2).values = ['People', ...people.map((p) => p.email)];
  lookups.getColumn(4).values = ['Scope', only.listId ? 'list' : only.status ? 'status' : 'board', only.listId || only.status || ''];
  const dropdown = (field, formula) => {
    for (let r = 2; r <= Math.max(MAX_ROWS + 1, ws.rowCount); r++) ws.getCell(r, col(field)).dataValidation = { type: 'list', allowBlank: true, formulae: [formula], showErrorMessage: false };
  };
  dropdown('priority', `"${PRIORITIES.join(',')}"`);
  dropdown('trello', '"yes,no"');
  if (lists.length) dropdown('list', `Lookups!$A$2:$A$${lists.length + 1}`);
  if (people.length) dropdown('assignee', `Lookups!$B$2:$B$${people.length + 1}`);

  const guide = wb.addWorksheet('Guide');
  guide.getColumn(1).width = 22;
  guide.getColumn(2).width = 100;
  guide.addRows([
    [`Tickets of "${project.name}"`],
    ['Edit the tickets here, add new ones, then upload the file. You see every change before anything is saved, and nothing is saved if the file has a problem. Tickets that are not in the file are left as they are (nothing is deleted).'],
    ['Column', 'What to enter'],
    ['Ticket no.', 'The ticket\'s number (CH-76), or its work scope number (CH-76.1) on a work scope row. It is locked and can\'t be changed: that row updates that ticket. Leave it empty on new rows for a new ticket or new work scope.'],
    ['Title *', 'Required on a ticket row. A row with an empty Title and a Work scope value is a work scope item of the ticket above it.'],
    ['Description', 'The ticket description. Ticket rows only.'],
    ['List', lists.length ? `The board list. One of: ${lists.join(', ')}. Set for new tickets only (empty = the list chosen in the import window). Locked on existing tickets: move them in the portal.` : 'Leave empty: this workspace has no lists.'],
    ['Priority', `One of: ${PRIORITIES.join(', ')}. Required for an existing ticket; empty on a new one = medium.`],
    ['Assigned to', 'Email (best) or full name of workspace team members, separated by commas. The first one is the main person. A new work scope row takes one person (empty = the ticket\'s main person). Locked on existing tickets and work scope (change people in the portal), except where nobody is assigned yet: there you can assign by email (an active team member).'],
    ['Due date', 'YYYY-MM-DD or DD/MM/YYYY (or a real Excel date). Not in the past.'],
    ['Labels', canLabel ? `Comma-separated ${linked ? 'Trello ' : ''}labels. Available: ${labels.join(', ') || 'none'}` : 'Leave empty: this workspace is not linked to Trello.'],
    ['Work scope', 'On a work scope row: the item\'s title.'],
    ['Estimate hours', 'HH:MM (e.g. 01:30) or hours (e.g. 1.5). On a ticket row: the ticket\'s own estimate. On a work scope row: that item\'s estimate.'],
    ['Worked hours', 'Time already tracked (ticket row = its own time plus all its work scope). Change it on a work scope row (or on a ticket without work scope) to set the tracked time; on a ticket with work scope it is their total. Recorded as a correction, like "Also set tracked time" in the portal.'],
    ['Create in Trello', 'yes (default) or no, for new tickets. "no" = the ticket stays in Chronos only. It can\'t be changed for an existing ticket.'],
    ['Total row', 'The last row adds up all tickets. It is skipped on upload.'],
  ]);
  guide.getRow(1).font = { bold: true, size: 14 };
  guide.getRow(3).font = { bold: true };
  return Buffer.from(await wb.xlsx.writeBuffer());
}
