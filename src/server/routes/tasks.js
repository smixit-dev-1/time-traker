import { Router } from '../router.js';
import { Task, Project, User, TimeEntry, TimerSession, Comment, AuditEvent, TrelloActivity, TASK_STATUSES, PRIORITIES, nextTicketNumber } from '../models/index.js';
import {
  authenticate, bad, notFound, forbidden, audit, notify, HttpError,
  isMember, isOwner, canViewProject, canCoordinate, workDateOf, todayStr, isProjectManager, visibleProjectFilter, computeTotals, secondsByTask,
  mineTask, seesAllTasks, seesAllProjectTasks, taskVisible, taskBudget,
} from '../util.js';
import { parseSheet, resolveRows, buildTemplate, scopeName, MAX_ROWS as MAX_IMPORT_ROWS } from '../taskImport.js';
import { requireRole } from '../util.js';
import { pushTask, createCardFor, isLinked, buildCardDescription } from '../trelloSync.js';
import { tUploadAttachment, tAddComment, tPut, tDel, withProjectTrello } from '../trello.js';

export const tasks = Router();
tasks.use(authenticate);

const USER_FIELDS = 'name color title';
const POP = [
  { path: 'assignee', select: USER_FIELDS },
  { path: 'collaborators', select: USER_FIELDS },
  { path: 'project', select: 'name color status' },
];

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const sameId = (a, b) => a && b && String(a._id || a) === String(b._id || b);
/** A task a team member added for themselves: they may edit and delete it. */
/** The owner of a parent task (the person assigned to it, or any other person assigned to it) may manage the subtasks under it. */
async function ownsParentOf(user, task) {
  if (!task.parent || user.role === 'viewer') return false;
  const par = await Task.findById(task.parent._id || task.parent).select('assignee collaborators').lean();
  return !!par && (sameId(par.assignee, user) || (par.collaborators || []).some((c) => sameId(c, user)));
}
const ownTask = (user, task) => sameId(task.createdBy, user) && sameId(task.assignee, user);

/** Labels of a Trello-linked project, picked by their Trello ids. */
const pickLabels = (project, ids) => ((project.trello?.boardId ? project.trello.labels : project.labels) || []).filter((l) => (ids || []).includes(l.id)).map((l) => ({ trelloId: l.id, name: l.name, color: l.color }));

const hrs = (s) => `${Math.round((s / 3600) * 100) / 100} h`;

const countedSubtasks = (parentId) => ({ parent: parentId, status: { $ne: 'cancelled' }, estimateSeconds: { $ne: null } });
const hasEstimatedSubtasks = (parentId) => Task.exists(countedSubtasks(parentId));

// A main ticket's estimate is ONLY what someone types in. It is never filled in or changed from its subtasks' estimates.
// (Set to true to bring back the old behaviour: main ticket = total of its subtasks unless typed by hand.)
const AUTO_ESTIMATE_FROM_SUBTASKS = false;

/**
 * A task that has subtasks with estimates gets its estimate from them: parent = sum of its (non-cancelled) subtasks.
 * Called whenever a subtask is created, re-estimated, cancelled/reopened or deleted. Switched off by AUTO_ESTIMATE_FROM_SUBTASKS.
 */
async function syncParentEstimate(parentId, actor, projectId) {
  if (!AUTO_ESTIMATE_FROM_SUBTASKS) return;
  if (!parentId) return;
  const parent = await Task.findById(parentId).select('title estimateSeconds estimateManual').lean();
  if (!parent || parent.estimateManual) return; // an estimate typed in by hand is kept until it is reset to the subtasks' total
  const rows = await Task.find(countedSubtasks(parentId)).select('estimateSeconds').lean();
  if (!rows.length) return; // no estimated subtasks left: keep whatever the task had
  const sum = rows.reduce((s, r) => s + r.estimateSeconds, 0);
  if (parent.estimateSeconds === sum) return;
  await Task.updateOne({ _id: parentId }, { estimateSeconds: sum });
  await audit(actor, 'task.update', 'Task', parentId, `${parent.title}: estimate ${parent.estimateSeconds == null ? 'none' : hrs(parent.estimateSeconds)} → ${hrs(sum)} (total of subtasks)`, { project: projectId });
}

/**
 * "Also update tracked time": make a subtask's tracked time equal `target` seconds, through real time entries.
 *  - more time wanted  -> one (or several, max 24 h each) approved correction entries for the assignee
 *  - less time wanted  -> time is taken off the most recent entries first (an entry that is used up completely is deleted)
 * Everything is validated up front and nothing is changed here: the returned function applies the plan and returns a log line.
 * Submitted / approved entries can only be lowered by the owner.
 */
async function planTrackedSync(task, target, actor, why = 'to match the new estimate') {
  const entries = await TimeEntry.find({ task: task._id }).sort({ workDate: -1, createdAt: -1 });
  const total = entries.reduce((s, e) => s + e.durationSeconds, 0);
  const delta = target - total;
  if (delta === 0) return null;
  const owner = isOwner(actor);
  const note = `CORRECTION by ${actor.name}: tracked time set ${why}`;
  if (delta > 0) {
    const assignee = task.assignee?._id || task.assignee;
    if (!assignee) throw bad('This subtask has no assignee, so tracked time cannot be added. Assign it first, or untick "Also set tracked time".');
    return async () => {
      const now = new Date();
      for (let left = delta; left > 0; left -= 86400) {
        await TimeEntry.create({
          user: assignee, project: task.project?._id || task.project, task: task._id, workDate: todayStr(), durationSeconds: Math.min(left, 86400),
          description: `Set ${why}`, source: 'manual', approvalStatus: 'approved', reviewedBy: actor._id, reviewedAt: now,
          history: [{ at: now, by: actor._id, change: note }],
        });
      }
      return `tracked ${hrs(total)} → ${hrs(target)}`;
    };
  }
  let need = -delta;
  const steps = [];
  for (const e of entries) {
    if (need <= 0) break;
    if (!['draft', 'rejected'].includes(e.approvalStatus) && !owner) throw forbidden('Some of this time is already submitted or approved. Only the owner can lower it.');
    if (need >= e.durationSeconds) { steps.push({ e, remove: true }); need -= e.durationSeconds; } else { steps.push({ e, to: e.durationSeconds - need }); need = 0; }
  }
  return async () => {
    const now = new Date();
    for (const s of steps) {
      if (s.remove) await s.e.deleteOne();
      else { s.e.history.push({ at: now, by: actor._id, change: `${note} (${hrs(s.e.durationSeconds)} → ${hrs(s.to)})` }); s.e.durationSeconds = s.to; await s.e.save(); }
    }
    return `tracked ${hrs(total)} → ${hrs(target)}`;
  };
}

/**
 * Auto-completes a parent task once every required subtask is done, and reopens it if one becomes un-done again —
 * mirrors Trello boards, where finishing every checklist item marks the card complete. Cancelled parents are left alone.
 */
export async function syncParentCompletion(parentId, actor, project) {
  if (!parentId) return;
  // Every subtask counts here (not just "required" ones) — Trello-synced checklist items are never marked required,
  // but every checklist item still has to be checked off before the card itself should read as done. (Independent reads: together.)
  const [parent, hasKids, open] = await Promise.all([
    Task.findById(parentId),
    Task.exists({ parent: parentId }),
    Task.countDocuments({ parent: parentId, status: { $nin: ['completed', 'cancelled'] } }),
  ]);
  if (!parent || parent.status === 'cancelled') return;
  if (!hasKids) return; // no subtasks left to judge completion by
  if (open === 0 && parent.status !== 'completed') {
    parent.status = 'completed';
    parent.completedAt = new Date();
    await parent.save();
    await Promise.all([
      audit(actor, 'task.update', 'Task', parent, `${parent.title}: auto-completed — all subtasks are done`, { project: project._id }),
      pushTask(parent, project, { status: true }),
    ]);
  } else if (open > 0 && parent.status === 'completed') {
    parent.status = 'in_progress';
    parent.completedAt = null;
    await parent.save();
    await Promise.all([
      audit(actor, 'task.update', 'Task', parent, `${parent.title}: auto-reopened — a subtask is no longer done`, { project: project._id }),
      pushTask(parent, project, { status: true }),
    ]);
  }
}

async function attachTotals(docs) {
  if (!docs.length) return [];
  // A board / long list needs the whole project; one task (or a task with its subtasks) only needs its own family. This is what makes
  // opening a task fast: it no longer reads every task and every time entry of the project.
  const whole = docs.length > 25;
  // Read-only "who has a timer on this right now (running or paused-but-unsaved)" info, visible to anyone who can see the task.
  const liveQ = TimerSession.find({ task: { $in: docs.map((d) => d._id) } })
    .populate('user', USER_FIELDS).select('task user state segmentStart accumulatedSeconds');
  let all;
  let secs;
  let live;
  if (whole) {
    const projectIds = [...new Set(docs.map((d) => String(d.project._id || d.project)))];
    [all, secs, live] = await Promise.all([
      Task.find({ project: { $in: projectIds } }).select('parent estimateSeconds status project').lean(),
      secondsByTask({ project: { $in: projectIds } }),
      liveQ,
    ]);
  } else {
    const ids = docs.map((d) => d._id);
    let given;
    [all, live, given] = await Promise.all([
      Task.find({ $or: [{ _id: { $in: ids } }, { parent: { $in: ids } }] }).select('parent estimateSeconds status project').lean(),
      liveQ,
      secondsByTask({ task: { $in: ids } }), // time on the given tasks, read at the same time as their family
    ]);
    const givenIds = new Set(ids.map(String));
    const rest = all.filter((x) => !givenIds.has(String(x._id))).map((x) => x._id); // their subtasks that were not given
    secs = rest.length ? new Map([...given, ...(await secondsByTask({ task: { $in: rest } }))]) : given;
  }
  const totals = computeTotals(all, secs, { subtaskEstimateFallback: AUTO_ESTIMATE_FROM_SUBTASKS }); // a main ticket shows only its own estimate
  const liveByTask = new Map(live.map((r) => [String(r.task), r]));
  return docs.map((d) => {
    const r = liveByTask.get(String(d._id));
    return {
      ...d.toJSON(),
      totals: totals.get(String(d._id)),
      runningTimer: r ? { userId: String(r.user._id), userName: r.user.name, state: r.state, segmentStart: r.segmentStart, accumulatedSeconds: r.accumulatedSeconds } : null,
    };
  });
}

/** Starts the "waiting Trello members" read right away (exec), so it can run alongside other reads. A failure still surfaces where it is awaited. */
const waitingQuery = (user) => {
  if (user.role !== 'owner') return null;
  const p = User.find({ pending: true, trelloMemberId: { $ne: null } }).select('name trelloMemberId').lean().exec();
  p.catch(() => {}); // not an unhandled rejection if the request fails before awaiting it
  return p;
};
/** Admin only: names of Trello card members who have an access request that is still waiting for approval. */
async function addWaiting(user, rows, prefetched) {
  if (user.role !== 'owner') return rows;
  const pending = await (prefetched || waitingQuery(user)); // prefetched: the same query, started earlier so it runs in parallel
  if (!pending.length) return rows;
  const byTrello = new Map(pending.map((u) => [u.trelloMemberId, u.name]));
  return rows.map((r) => {
    const waiting = (r.trello?.snapshot?.idMembers || []).map((id) => byTrello.get(id)).filter(Boolean);
    return waiting.length ? { ...r, waiting } : r;
  });
}

async function loadTask(req, populate = true) {
  const task = await Task.findById(req.params.id);
  if (!task) throw notFound('Task not found');
  const projectId = task.project._id || task.project; // read before populate replaces it with the populated project
  const [project] = await Promise.all([Project.findById(projectId), populate ? task.populate(POP) : null]);
  if (!project || !canViewProject(req.user, project)) throw notFound('Task not found');
  if (!(await taskVisible(req.user, project, task))) throw notFound('Task not found'); // employees only see their own work
  return { task, project };
}

async function assertAssignable(project, userId) {
  if (!userId) return;
  if (!isMember(userId, project) && !sameId(project.manager, userId))
    throw bad('Work can only be assigned to members of the project team');
  const u = await User.findById(userId).select('role active pending trelloMemberId');
  const waitingTrello = !!u && u.pending && !!u.trelloMemberId; // a Trello person waiting for approval can already hold work
  if (!(u?.active || waitingTrello) || u.role === 'viewer') throw bad('That user cannot be assigned work (inactive or read-only)');
}

tasks.get('/', async (req, res) => {
  const { project, assignee, status, priority, q, parent, overdue, mine } = req.query;
  // A big board (thousands of cards) is read in pages, so no reply is too large and no card is silently left out. Without "limit" the old cap of 1000 applies.
  const pageSize = Math.min(Math.max(parseInt(req.query.limit, 10) || 1000, 1), 1000);
  const pageSkip = Math.max(parseInt(req.query.skip, 10) || 0, 0);
  const visible = await Project.find(visibleProjectFilter(req.user)).select('_id manager lead members');
  const filter = { project: { $in: visible.map((p) => p._id) } };
  if (req.user.role !== 'owner') filter.restricted = { $ne: true }; // cards held for unapproved Trello members: admin only
  if (project) filter.project = visible.some((p) => String(p._id) === project) ? project : null;
  if (assignee) filter.assignee = assignee;
  if (mine === '1') filter.$or = [{ assignee: req.user._id }, { collaborators: req.user._id }];
  if (status) filter.status = { $in: String(status).split(',') };
  if (priority) filter.priority = priority;
  if (q) {
    const num = /^(?:chr-|#)?(\d{1,9})$/i.exec(String(q).trim()); // "CHR-12", "#12" or "12" also finds ticket 12
    filter.$and = [...(filter.$and || []), { $or: [{ title: new RegExp(escapeRe(q), 'i') }, { ticketCode: new RegExp(`^${escapeRe(String(q).trim())}`, 'i') }, ...(num ? [{ ticketNumber: Number(num[1]) }] : [])] }];
  }
  if (parent === 'none') filter.parent = null;
  else if (parent) filter.parent = parent;
  if (overdue === '1') {
    filter.deadline = { $lt: new Date() };
    filter.status = { $nin: ['completed', 'cancelled'] };
  }
  // Visibility: every member sees all the work in their workspaces (the board's Person filter narrows it down).
  const fullIds = visible.filter((p) => seesAllProjectTasks(req.user, p)).map((p) => p._id);
  const limitedIds = visible.filter((p) => !seesAllProjectTasks(req.user, p)).map((p) => p._id);
  const scopes = [{ project: { $in: fullIds } }];
  if (limitedIds.length) {
    const pool = await Task.find({ project: { $in: limitedIds } }).select('parent assignee collaborators createdBy').lean();
    const mineIds = new Set(pool.filter((x) => mineTask(req.user, x)).map((x) => String(x._id)));
    const seen = new Set();
    for (const x of pool) {
      if (mineIds.has(String(x._id))) { seen.add(String(x._id)); if (x.parent) seen.add(String(x.parent)); } // my subtask => show its parent for context
      if (x.parent && mineIds.has(String(x.parent))) seen.add(String(x._id)); // my task => show all of its subtasks
    }
    scopes.push({ _id: { $in: [...seen] } });
  }
  const waitingQ = waitingQuery(req.user); // independent read: runs while the tasks and their totals load
  const docs = await Task.find({ $and: [filter, { $or: scopes }] }).populate(POP).sort({ order: 1, createdAt: 1, _id: 1 }).skip(pageSkip).limit(pageSize);
  res.json(await addWaiting(req.user, await attachTotals(docs), waitingQ));
});

tasks.post('/', async (req, res) => {
  const b = req.body || {};
  if (!b.title?.trim()) throw bad('Title is required');
  let parent = null;
  let projectId = b.project;
  if (b.parent) {
    parent = await Task.findById(b.parent);
    if (!parent) throw notFound('Parent task not found');
    if (parent.parent) throw bad('Subtasks cannot be nested further in this version');
    projectId = parent.project; // a subtask always lives in its parent's project
  }
  const project = await Project.findById(projectId);
  if (!project || !canViewProject(req.user, project)) throw notFound('Project not found');
  const coordinator = canCoordinate(req.user, project);
  if (parent && !coordinator && !(await taskVisible(req.user, project, parent))) throw notFound('Parent task not found'); // you cannot add to a task you cannot see
  const subtaskOfMine = !!parent && req.user.role !== 'viewer' && (sameId(parent.assignee, req.user) || (parent.collaborators || []).some((c) => sameId(c, req.user)));
  // Any team member (not viewers) may add work and assign it to anyone on the project team (assertAssignable below checks that).
  // Someone who assigns a ticket to a colleague keeps sight of it (creators can see what they created).
  const selfOnly = !coordinator && !subtaskOfMine;
  if (selfOnly) {
    if (req.user.role === 'viewer' || !isMember(req.user, project)) throw forbidden('You can only add tasks to projects you are a team member of');
    if (parent) { b.assignee = req.user._id; b.collaborators = []; } // a subtask of someone else's task is still only for yourself
    else if (!b.assignee) b.assignee = req.user._id;
  }
  if (['completed', 'archived'].includes(project.status)) throw bad(`Project is ${project.status}`);
  const checks = await Promise.allSettled([b.assignee, ...(!parent ? b.collaborators || [] : [])].map((uid) => assertAssignable(project, uid)));
  const failed = checks.find((c) => c.status === 'rejected');
  if (failed) throw failed.reason;
  if (b.status && !TASK_STATUSES.includes(b.status)) throw bad('Invalid status');
  if (b.priority && !PRIORITIES.includes(b.priority)) throw bad('Invalid priority');
  if (b.deadline && String(b.deadline).slice(0, 10) < todayStr()) throw bad('Deadline cannot be in the past');
  // hours on a subtask: owner, project manager, whoever owns the parent task, or the person the subtask is for (they own it)
  if (!coordinator && !subtaskOfMine && !(parent && sameId(b.assignee, req.user))) b.estimateSeconds = null;
  // A main ticket can start with a typed-in estimate (owner / project manager / lead only). It is kept as a hand-set estimate, exactly like one edited later.
  b.manualEstimate = false;
  if (!parent && coordinator && b.estimateSeconds !== '' && b.estimateSeconds != null) {
    const sec = Number(b.estimateSeconds);
    if (!Number.isFinite(sec) || sec < 0) throw bad('Estimate must be zero or more');
    b.estimateSeconds = Math.round(sec);
    b.manualEstimate = true;
  }
  const task = await createTask({ actor: req.user, project, parent, data: b });
  const fresh = await Task.findById(task._id).populate(POP);
  res.status(201).json((await attachTotals([fresh]))[0]);
});

/**
 * Creates a task or subtask (the caller has already checked permissions and validated the data).
 * Shared by POST /tasks and the Excel import so both follow exactly the same rules: order, Trello card / checklist item,
 * audit trail and assignee notification.
 * `notifyAssignee: false` lets bulk callers send one summary notification instead of one per task.
 */
/** A Trello ticket's card shows its subtasks and their points under "Work Scope": rewrite it when any of them change. */
async function syncWorkScope(parentId, project) {
  const par = await Task.findById(parentId);
  if (par && par.trello?.kind === 'card' && !par.chronosOnly) await pushTask(par, project, { description: true });
}

async function createTask({ actor, project, parent, data: b, notifyAssignee = true }) {
  const [last, ticketNumber] = await Promise.all([
    Task.findOne({ project: project._id, parent: parent?._id || null }).sort({ order: -1 }).select('order'),
    nextTicketNumber(),
  ]);
  // Chronos-only: a task made in a Chronos-only list, or created with "Also create in Trello" switched off. It has no Trello card.
  const hasBoard = !parent && !!project.trello?.boardId;
  const localList = !parent && b.stageId ? (project.localLists || []).find((l) => l.id === b.stageId) : null; // custom list (any project)
  const trelloList = hasBoard && b.stageId ? (project.trello.lists || []).find((l) => l.id === b.stageId) : null;
  const chronosOnly = hasBoard && (!!localList || b.inTrello === false);
  const target = localList || trelloList || (chronosOnly ? (project.trello.lists || [])[0] : null); // the list a Chronos-only task shows in
  const stageName = chronosOnly ? target?.name : !parent && isLinked(project) ? trelloList?.name : undefined;
  const task = await Task.create({
    project: project._id, parent: parent?._id || null, title: b.title.trim(), ticketNumber,
    description: b.description || '', criteria: b.criteria || '',
    assignee: b.assignee || null, collaborators: parent ? [] : b.collaborators || [], // a subtask has exactly one person
    status: b.status || 'todo', priority: b.priority || 'medium',
    ...(b.status === 'completed' ? { completedAt: new Date() } : {}),
    deadline: b.deadline || null,
    estimateSeconds: parent ? (b.estimateSeconds !== '' && b.estimateSeconds != null ? Number(b.estimateSeconds) : null) : b.manualEstimate === true ? b.estimateSeconds : null, // hours live on subtasks; a task's hours are the total of its subtasks, unless one was typed in when it was created
    ...(!parent && b.manualEstimate === true ? { estimateManual: true } : {}),
    required: b.required !== false, createdBy: actor._id, order: (last?.order ?? -1) + 1,
    labels: parent ? [] : pickLabels(project, b.labelIds),
    ...(stageName ? { stage: stageName } : {}),
    ...(chronosOnly ? { chronosOnly: true, localStage: target?.id || null } : {}),
    ...(!chronosOnly && localList ? { localStage: localList.id, stage: localList.name } : {}), // no Trello: it just shows in that column
  });
  if (!parent && isLinked(project) && !chronosOnly) await createCardFor(task, project, b.stageId); // new task => new Trello card
  // Subtasks (hours, points, time tracking) are internal: they are never sent to Trello as checklist items.
  // The steps below are independent of each other (audit / notify never throw), so they run together: one round trip instead of several.
  const after = [];
  // the Work Scope on the parent's Trello card only exists for a card-backed parent: skip re-reading the parent otherwise
  if (parent) after.push(syncParentEstimate(parent._id, actor, project._id).then(() => (parent.trello?.kind === 'card' && !parent.chronosOnly ? syncWorkScope(parent._id, project) : null)));
  after.push(audit(actor, parent ? 'subtask.create' : 'task.create', 'Task', task, `Created ${parent ? 'subtask' : 'task'} "${task.title}"`, { project: project._id }));
  if (notifyAssignee && task.assignee && !sameId(task.assignee, actor))
    after.push(notify(task.assignee, `${actor.name} assigned you "${task.title}"`, `/projects/${project._id}?task=${task._id}`));
  if (notifyAssignee) for (const c of task.collaborators || []) if (!sameId(c, actor)) after.push(notify(c, `${actor.name} added you to "${task.title}"`, `/projects/${project._id}?task=${task._id}`));
  await Promise.all(after);
  return task;
}

// ----------------------------------------------------------------- Excel import (admin only)
const IMPORT_CHUNK_MAX = 25; // rows per commit request (the client sends smaller chunks for Trello-linked boards)
const XLSX_MAX_BYTES = 5 * 1024 * 1024;

async function importProject(id) {
  const project = await Project.findById(id);
  if (!project) throw notFound('Project not found');
  if (['completed', 'archived'].includes(project.status)) throw bad(`Project is ${project.status}`);
  return project;
}

tasks.get('/import/template', requireRole('owner'), async (req, res) => {
  const project = await importProject(req.query.project);
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.send(await buildTemplate(project, { listId: req.query.list || undefined, status: req.query.status || undefined }));
});

// Step 1: read the uploaded sheet, check every row and work out what would change. Nothing is written.
tasks.post('/import/preview', requireRole('owner'), async (req, res) => {
  const project = await importProject(req.formData?.get('project'));
  const file = req.formData?.get('file');
  if (!file || typeof file === 'string') throw bad('No file provided');
  if (file.size > XLSX_MAX_BYTES) throw bad('File is too large (5 MB limit)');
  const { rows, fileErrors, fileScope } = await parseSheet(Buffer.from(await file.arrayBuffer()));
  // Scope: an exported file can only change what it was exported with (one list, one status column, or the whole board).
  // Opened from a list / column, the file must have been exported from that same list / column.
  const opened = req.formData.get('scopeList') ? { list: String(req.formData.get('scopeList')) } : req.formData.get('scopeStatus') ? { status: String(req.formData.get('scopeStatus')) } : null;
  const fileScopeKey = fileScope ? JSON.stringify(fileScope) : null;
  if (opened && fileScope && fileScopeKey !== JSON.stringify(opened))
    fileErrors.push({ n: 1, field: 'File', msg: `This file was exported from ${scopeName(project, fileScope)}, but this import is for ${scopeName(project, opened)}. Export the tickets here and use that file, or import it from ${scopeName(project, fileScope)}` });
  const scope = fileScope ? (fileScope.list || fileScope.status ? fileScope : null) : opened; // a stamped file keeps its own scope; a hand-made one takes the one it was opened with
  const resolved = await resolveRows(project, rows, { defaultListId: req.formData.get('defaultList') || undefined, defaultStatus: req.formData.get('defaultStatus') || undefined, scope });
  // each row goes back to the client with the fingerprint of its ticket as it is now; applying refuses tickets changed since
  for (const r of resolved) rows.find((x) => x.n === r.n).sig = r.sig;
  res.json({
    fileErrors,
    scope: scope ? { ...scope, name: scopeName(project, scope) } : null,
    rows: resolved.map(({ n, kind, ticket, errors, changes, subs, keptSubs, view }) => ({ n, kind, ticket, errors, changes, subs, keptSubs, view, raw: rows.find((x) => x.n === n) })),
  });
});

// Step 2: apply. `check: true` re-checks the whole file first (all rows at once) and writes nothing; then the client sends the rows in
// small chunks. Every chunk is checked again; if anything is wrong nothing in that chunk is written.
tasks.post('/import/commit', requireRole('owner'), async (req, res) => {
  const { project: projectId, rows, defaultList, forceList, defaultStatus, scope: sc = null, check = false } = req.body || {};
  const scope = sc?.list ? { list: String(sc.list) } : sc?.status ? { status: String(sc.status) } : null; // the scope the preview worked out
  if (!Array.isArray(rows) || !rows.length) throw bad('No rows to import');
  if (rows.length > (check ? MAX_IMPORT_ROWS : IMPORT_CHUNK_MAX)) throw bad(`Send at most ${check ? MAX_IMPORT_ROWS : IMPORT_CHUNK_MAX} rows at a time`);
  if (rows.some((r) => r.sig === undefined)) throw bad('Upload the file again'); // rows must come from a preview
  const project = await importProject(projectId);
  const resolved = await resolveRows(project, rows, { defaultListId: defaultList, forceListId: forceList, defaultStatus, scope });
  const errors = resolved.flatMap((r) => r.errors.map((e) => ({ ...e, ticket: r.ticket })));
  if (errors.length) return res.status(422).json({ error: 'The file has problems. Nothing was changed.', errors });
  if (check) return res.json({ ok: true });
  const results = [];
  const assigned = {};
  for (const r of resolved) { // one at a time on purpose: keeps card order and stays inside Trello's rate limit
    try {
      if (r.kind === 'same') { results.push({ n: r.n, status: 'unchanged' }); continue; }
      if (r.kind === 'new') {
        const task = await createTask({ actor: req.user, project, parent: null, data: r.data, notifyAssignee: false });
        for (const sub of r.data.subtasks)
          await createTask({ actor: req.user, project, parent: task, data: { title: sub.title, estimateSeconds: sub.estimateSeconds, assignee: sub.assignee || task.assignee, priority: task.priority, deadline: sub.deadline }, notifyAssignee: false });
        if (task.assignee) assigned[String(task.assignee)] = (assigned[String(task.assignee)] || 0) + 1;
        results.push({ n: r.n, status: 'created', ticket: task.ticketNumber != null ? `CH-${task.ticketNumber}` : '' });
        continue;
      }
      // update: exactly the same code path as editing in the ticket popup
      const { taskId, patch, worked, subPatches, newSubs } = r.data;
      const task = await Task.findById(taskId);
      if (Object.keys(patch).length) await applyTaskPatch(req.user, task, project, patch);
      // Worked hours: the same correction as "Also set tracked time" in the ticket (adds a correction entry, or trims the latest entries)
      const setWorked = async (t, target) => {
        const run = await planTrackedSync(t, target, req.user, 'from the Excel import');
        if (!run) return;
        const line = await run();
        await audit(req.user, 'time.correct', 'Task', t, `${t.title}: ${line} (Excel import)`, { project: project._id });
      };
      if (worked != null) await setWorked(task, worked);
      for (const sp of subPatches) {
        const sub = await Task.findById(sp.taskId);
        if (!sub) continue;
        if (Object.keys(sp.patch).length) await applyTaskPatch(req.user, sub, project, sp.patch);
        if (sp.worked != null) await setWorked(sub, sp.worked);
      }
      if (newSubs.length) {
        const parent = await Task.findById(taskId);
        for (const sub of newSubs)
          await createTask({ actor: req.user, project, parent, data: { title: sub.title, estimateSeconds: sub.estimateSeconds, assignee: sub.assignee || parent.assignee, priority: parent.priority, deadline: sub.deadline }, notifyAssignee: false });
      }
      results.push({ n: r.n, status: 'updated', ticket: r.ticket });
    } catch (e) {
      console.error('import row failed', e);
      results.push({ n: r.n, status: 'error', ticket: r.ticket, error: e.status && e.status < 500 ? e.message : e.name === 'ValidationError' ? Object.values(e.errors)[0].message : 'Could not save this ticket' });
    }
  }
  res.json({ results, assigned });
});

// Step 3: one audit entry and one notification per person for the whole import.
tasks.post('/import/finish', requireRole('owner'), async (req, res) => {
  const { project: projectId, created = 0, updated = 0, failed = 0, assigned = {} } = req.body || {};
  const project = await Project.findById(projectId);
  if (!project) throw notFound('Project not found');
  const num = (v) => Math.max(0, Math.min(Number(v) || 0, 100000));
  await audit(req.user, 'task.import', 'Project', project, `Excel import into "${project.name}": ${num(created)} created, ${num(updated)} updated${num(failed) ? `, ${num(failed)} failed` : ''}`, { project: project._id, created: num(created), updated: num(updated), failed: num(failed) });
  for (const [uid, n] of Object.entries(assigned)) {
    if (uid === String(req.user._id) || !/^[a-f0-9]{24}$/.test(uid)) continue;
    const count = Math.max(0, Math.min(Number(n) || 0, 1000));
    if (count) await notify(uid, `${req.user.name} assigned you ${count} new task${count === 1 ? '' : 's'} in "${project.name}"`, `/projects/${project._id}`);
  }
  res.json({ ok: true });
});

tasks.get('/:id', async (req, res) => {
  const { task, project } = await loadTask(req);
  // Reaching this point already means taskVisible() granted access — as a manager/owner, the task's own assignee/collaborator,
  // or a sibling subtask's assignee/collaborator. Anyone in that set is part of this ticket's team, so they see every
  // subtask here (teammates' progress), not just their own.
  const subFilter = { parent: task._id };
  // Same reasoning as the subtasks list above: anyone who can view this ticket sees everyone's tracked time on it
  // and its subtasks too, not just their own — so teammates can see each other's logged time, not just the running badge.
  const waitingQ = waitingQuery(req.user); // independent read: runs alongside the rest
  const [subs, entries, comments, activity, projectDoc, hasEstimatedKids, estimateHistoryDocs, parentOwner, trelloEvents, cardDescription] = await Promise.all([
    Task.find(subFilter).populate(POP).sort({ order: 1, createdAt: 1 }),
    Task.find({ parent: task._id }).distinct('_id').then((subIds) => TimeEntry.find({ $or: [{ task: task._id }, { task: { $in: subIds } }] })
      .populate('user', USER_FIELDS).populate('task', 'title parent').sort({ createdAt: -1 }).limit(100)),
    Comment.find({ task: task._id }).populate('user', USER_FIELDS).sort({ createdAt: 1 }),
    AuditEvent.find({ entityType: 'Task', entityId: String(task._id) }).populate('actor', USER_FIELDS).sort({ createdAt: -1 }).limit(30),
    Project.findById(project._id).populate('members', 'name color title role'), // what the task panel needs: team, Trello lists/labels, Chronos-only lists
    task.parent ? null : hasEstimatedSubtasks(task._id),
    // Who changed this ticket's estimate, and when (main tickets: by hand or because the subtasks changed)
    task.parent ? null : AuditEvent.find({ entityType: 'Task', entityId: String(task._id), summary: /estimate .*→/ }).populate('actor', USER_FIELDS).sort({ createdAt: -1 }).limit(50),
    ownsParentOf(req.user, task),
    // The card's own Trello history (joined / left, moves, due date, files, labels) sits in the same Activity list, newest first.
    task.parent ? [] : TrelloActivity.find({ task: task._id }).sort({ at: -1 }).limit(60).lean(),
    // What the Trello card shows (description + Work Scope), so the ticket here reads exactly the same.
    // An internal ticket (no Trello card) gets the same Work Scope view, for display only: nothing is written or sent to Trello.
    task.parent ? null : task.trello?.kind === 'card' && !task.chronosOnly ? buildCardDescription(task) : buildCardDescription(task, { internal: true }),
  ]);
  const estimateDerived = AUTO_ESTIMATE_FROM_SUBTASKS && !task.parent && !!hasEstimatedKids && !task.estimateManual;
  const estimateHistory = task.parent ? [] : estimateHistoryDocs.map((a) => a.toJSON());
  const creatorOfTask = !task.parent && sameId(task.createdBy, req.user); // whoever created a task keeps full say over it, even after giving it to someone else
  const isAssignedToMe = req.user.role !== 'viewer' && (sameId(task.assignee, req.user) || task.collaborators.some((c) => sameId(c, req.user)) || parentOwner || creatorOfTask);
  const activityAll = [
    ...activity.map((a) => a.toJSON()),
    ...trelloEvents.map((e) => ({ id: `tr-${e._id}`, summary: e.summary, actor: { name: e.actorName }, createdAt: e.at, source: 'trello' })),
  ].sort((x, y) => new Date(y.createdAt) - new Date(x.createdAt)).slice(0, 80);
  const [self, ...rest] = await addWaiting(req.user, await attachTotals([task, ...subs]), waitingQ);
  res.json({ task: self, project: projectDoc, subtasks: rest, cardDescription, estimateHistory, canEditMainEstimate: !task.parent && canCoordinate(req.user, project), entries, comments, activity: activityAll, canManage: canCoordinate(req.user, project) || isAssignedToMe, canAssign: canCoordinate(req.user, project), canReassign: canCoordinate(req.user, project) || isAssignedToMe, estimateDerived, canEstimate: !!(task.parent && (canCoordinate(req.user, project) || ((sameId(task.assignee, req.user) || parentOwner) && req.user.role !== 'viewer')) && (task.status !== 'completed' || isOwner(req.user))), canEditRequirements: !!(canCoordinate(req.user, project) || ownTask(req.user, task) || ((sameId(task.assignee, req.user) || task.collaborators.some((c) => sameId(c, req.user)) || parentOwner || creatorOfTask) && req.user.role !== 'viewer')), canSyncTracked: !!canCoordinate(req.user, project) });
});

tasks.patch('/:id', async (req, res) => {
  const { task, project } = await loadTask(req);
  await applyTaskPatch(req.user, task, project, req.body || {});
  const fresh = await Task.findById(task._id).populate(POP);
  res.json((await attachTotals([fresh]))[0]);
});

/**
 * Edits one task or subtask as `user`, with every rule of the ticket popup: permissions, Trello sync, timers closed on reassign,
 * notifications and the history log. Used by PATCH /tasks/:id and by the Excel import, so both behave exactly the same.
 */
async function applyTaskPatch(user, task, project, b) {
  const coordinator = canCoordinate(user, project);
  const parentOwner = await ownsParentOf(user, task); // owner of the parent task: manages its subtasks too
  const creatorOfTask = !task.parent && sameId(task.createdBy, user);
  const participant = sameId(task.assignee, user) || task.collaborators.some((c) => sameId(c, user)) || parentOwner || creatorOfTask;
  // The task owner (the person assigned; for a parent task every assigned person) can edit everything on their task. Tracked time stays
  // with the owner / project manager.
  const fullEdit = coordinator || participant;
  if (!coordinator && !participant) throw forbidden();
  if (user.role === 'viewer') throw forbidden('Viewers have read-only access');

  // The person a task is assigned to may also change its ESTIMATE (e.g. when more time is needed for new subtasks).
  const isAssignee = sameId(task.assignee, user);
  const taskOwnerKeys = ['status', 'overrideReason', 'stageId', 'description', 'criteria', 'points', ...(task.parent && (isAssignee || parentOwner) ? ['estimateSeconds', 'syncTracked'] : [])];
  const touching = Object.keys(b).filter((k) => !taskOwnerKeys.includes(k));
  if (!fullEdit && touching.length) throw forbidden('Only the person assigned, the owner or the project manager can edit this.');

  const log = [];
  const teamBefore = [task.assignee, ...(task.collaborators || [])].filter(Boolean).map((u) => String(u._id || u)); // who was on the ticket before this edit
  const push = {}; // which fields must also be sent to Trello
  let autoCompleted = false;
  // On a Trello board the columns are Trello lists: dropping a card into the list that is the finished one ("Done", "Completed"…)
  // also marks it complete, so the card's check mark agrees with where it is.
  if (b.stageId && b.status === undefined && !task.parent && project.trello?.boardId && task.status !== 'completed' && task.status !== 'cancelled') {
    const target = (project.trello.lists || []).find((l) => l.id === b.stageId);
    if (target && /^\s*(done|completed?|finished|complete\s*&\s*closed)\s*$/i.test(target.name || '') && task.trello?.idList !== target.id) b.status = 'completed';
  }
  if (b.status !== undefined && b.status !== task.status) {
    if (!TASK_STATUSES.includes(b.status)) throw bad('Invalid status');
    if (b.status === 'completed' && !task.parent) {
      // Completing a ticket completes its open subtasks too (instead of refusing), so "mark as complete" always works.
      const openSubs = await Task.find({ parent: task._id, status: { $nin: ['completed', 'cancelled'] } });
      if (openSubs.length) {
        const now = new Date();
        await Promise.all(openSubs.map((s) => { s.status = 'completed'; s.completedAt = now; return s.save(); })); // independent saves: together
        log.push(`${openSubs.length} open subtask${openSubs.length > 1 ? 's' : ''} marked complete`);
        autoCompleted = true;
      }
    }
    log.push(`status ${task.status} → ${b.status}`);
    task.completedAt = b.status === 'completed' ? new Date() : null; // reopening keeps all history
    task.status = b.status;
    push.status = true;
  }
  if (fullEdit || participant) {
    for (const k of ['description', 'criteria']) if (b[k] !== undefined) { if (k === 'description' && b[k] !== task.description) push.description = true; task[k] = b[k]; }
    if (b.points !== undefined && task.parent) {
      // A point may have sub-points: those keep two leading spaces (and never come first, a sub-point needs a point above it)
      let seenPoint = false;
      const next = (Array.isArray(b.points) ? b.points : []).map((x) => { const s = String(x); const t = s.trim().slice(0, 300); return t && /^\s/.test(s) && seenPoint ? `  ${t}` : (t && (seenPoint = true), t); }).filter(Boolean).slice(0, 60);
      if (next.join('\n') !== (task.points || []).join('\n')) { task.points = next; log.push('points updated'); }
    } // a Trello ticket's description goes to its card
  }
  if (fullEdit) {
    if (b.title !== undefined) { if (!b.title.trim()) throw bad('Title is required'); if (b.title.trim() !== task.title) push.title = true; task.title = b.title.trim(); }
    if (b.priority !== undefined) {
      if (!PRIORITIES.includes(b.priority)) throw bad('Invalid priority');
      if (b.priority !== task.priority) log.push(`priority → ${b.priority}`);
      task.priority = b.priority;
    }
    if (b.deadline !== undefined) {
      if (b.deadline && String(b.deadline).slice(0, 10) < todayStr()) throw bad('Deadline cannot be in the past');
      task.deadline = b.deadline || null; push.deadline = true; log.push('deadline changed');
    }
    if (b.required !== undefined) task.required = !!b.required;
    if (b.collaborators !== undefined) {
      if (task.parent) {
        if (b.collaborators.length) throw bad('A subtask has exactly one assignee. Assign several people on the parent task instead.');
        task.collaborators = [];
      } else {
        for (const c of b.collaborators) await assertAssignable(project, c);
        const before = (task.collaborators || []).map((c) => String(c._id || c));
        for (const c of b.collaborators) if (!before.includes(String(c)) && !sameId(c, user)) await notify(c, `${user.name} added you to "${task.title}"`, `/projects/${project._id}?task=${task._id}`);
        task.collaborators = b.collaborators;
      }
      push.assignee = true;
    }
    if (b.assignee !== undefined && String(b.assignee || '') !== String(task.assignee?._id || '')) {
      await assertAssignable(project, b.assignee);
      log.push('reassigned');
      // Anyone else's open timer on this task is saved as a time entry (nothing is lost) and closed.
      const open = await TimerSession.find({ task: task._id, ...(b.assignee ? { user: { $ne: b.assignee } } : {}) });
      const now = new Date();
      for (const s of open) {
        const secs = Math.round(s.accumulatedSeconds + (s.state === 'running' ? Math.max(0, (now - s.segmentStart) / 1000) : 0));
        if (secs >= 1)
          await TimeEntry.create({
            user: s.user, project: s.project, task: s.task, workDate: workDateOf(s.firstStartedAt), startedAt: s.firstStartedAt, endedAt: now,
            durationSeconds: secs, description: s.description || '', source: 'timer', clientId: `timer-${s._id}`,
            history: [{ at: now, by: user._id, change: 'Timer closed because the task was reassigned' }],
          });
        await s.deleteOne();
      }
      task.assignee = b.assignee || null;
      if (b.assignee && task.restricted) { task.restricted = false; await Task.updateMany({ parent: task._id }, { $set: { restricted: false } }); } // the admin gave it to an approved person
      push.assignee = true;
      if (b.assignee && !sameId(b.assignee, user))
        await notify(b.assignee, `${user.name} assigned you "${task.title}"`, `/projects/${project._id}?task=${task._id}`);
    }
  }
  if (!task.parent && (b.assignee !== undefined || b.collaborators !== undefined)) {
    // Say exactly who joined and who left. Nothing else changes: tracked time, comments and subtasks stay as they are.
    const teamAfter = [task.assignee, ...(task.collaborators || [])].filter(Boolean).map((u) => String(u._id || u));
    const left = teamBefore.filter((id) => !teamAfter.includes(id));
    const joined = teamAfter.filter((id) => !teamBefore.includes(id));
    if (left.length || joined.length) {
      const names = new Map((await User.find({ _id: { $in: [...left, ...joined] } }).select('name').lean()).map((u) => [String(u._id), u.name]));
      if (joined.length) log.push(`added ${joined.map((id) => names.get(id) || 'someone').join(', ')}`);
      if (left.length) log.push(`removed ${left.map((id) => names.get(id) || 'someone').join(', ')} (their time and comments stay)`);
    }
  }
  if (fullEdit && b.labelIds !== undefined && (isLinked(project) || !project.trello?.boardId) && !task.parent) {
    task.labels = pickLabels(project, b.labelIds);
    push.labels = true;
    log.push('labels changed');
  }
  if (b.stageId !== undefined && !task.parent && !project.trello?.boardId) {
    if (!b.stageId) {
      // back to the normal status columns
      if (task.localStage) { log.push(`list ${task.stage || '-'} → status columns`); task.localStage = null; task.stage = ''; }
    } else {
      const custom = (project.localLists || []).find((l) => l.id === b.stageId);
      if (!custom) throw bad('That list does not exist on this board');
      if (task.localStage !== custom.id) { log.push(`list ${task.stage || '-'} → ${custom.name}`); task.localStage = custom.id; task.stage = custom.name; }
    }
  }
  if (b.stageId !== undefined && !task.parent && project.trello?.boardId) {
    const local = (project.localLists || []).find((l) => l.id === b.stageId);
    const tl = (project.trello.lists || []).find((l) => l.id === b.stageId);
    const target = local || tl;
    if (!target) throw bad('That list does not exist on this board');
    const hasCard = task.trello?.kind === 'card';
    if (task.chronosOnly || !hasCard) {
      // A Chronos-only task just changes column here. Nothing is ever sent to Trello (use "Add to Trello" for that).
      if (task.localStage !== target.id) {
        log.push(`stage ${task.stage || '-'} → ${target.name} (Chronos only)`);
        task.localStage = target.id;
        task.stage = target.name;
      }
      task.chronosOnly = true;
    } else if (local) {
      // Card-backed task parked in a Chronos-only list: the Trello card stays exactly where it is
      if (task.localStage !== local.id) {
        log.push(`stage ${task.stage || '-'} → ${local.name} (Chronos only)`);
        task.localStage = local.id;
        task.stage = local.name;
      }
    } else if (isLinked(project)) {
      if (task.localStage || tl.id !== task.trello.idList) {
        log.push(`stage ${task.stage || '-'} → ${tl.name}`);
        task.stage = tl.name;
        task.localStage = null;
        if (tl.id !== task.trello.idList) { task.trello.idList = tl.id; task.markModified('trello'); push.stage = true; }
      }
    }
  }
  let syncTracked = null;
  let resetEstimate = false;
  if (b.estimateSeconds !== undefined) {
    const n = b.estimateSeconds === '' || b.estimateSeconds === null ? null : Number(b.estimateSeconds);
    if (n !== null && !(n >= 0)) throw bad('Estimate must be 0 or more');
    if (n !== task.estimateSeconds) {
      // Hours are set on SUBTASKS, by the owner / project manager. A task's hours are always the total of its subtasks.
      if (!coordinator && !(task.parent && (isAssignee || parentOwner))) throw forbidden('Only the owner of this subtask or of its parent task, the owner or the project manager can change hours.');
      if (!task.parent) {
        // Main ticket: the owner / project manager can type its estimate by hand (kept, and recorded in the history), or send it back to the subtasks' total (empty).
        if (n == null && !AUTO_ESTIMATE_FROM_SUBTASKS) {
          // cleared: the main ticket simply has no estimate now (it is not refilled from its subtasks)
          const before = task.estimateSeconds;
          task.estimateManual = false;
          task.estimateSeconds = null;
          await audit(user, 'task.update', 'Task', task, `${task.title}: estimate ${before == null ? 'none' : hrs(before)} → none (cleared)`, { project: project._id });
        } else if (n == null) { task.estimateManual = false; resetEstimate = true; }
        else {
          const before = task.estimateSeconds;
          task.estimateManual = true;
          task.estimateSeconds = n;
          await audit(user, 'task.update', 'Task', task, `${task.title}: estimate ${before == null ? 'none' : hrs(before)} → ${hrs(n)} (set by hand)`, { project: project._id });
        }
      } else {
        if (task.status === 'completed' && !isOwner(user)) throw forbidden('Only the owner can change the hours of completed work.');
        log.push(`estimate ${task.estimateSeconds == null ? 'none' : hrs(task.estimateSeconds)} → ${n == null ? 'none' : hrs(n)}`);
        task.estimateSeconds = n;
        if (b.syncTracked && n != null && coordinator) syncTracked = await planTrackedSync(task, n, user); // validated now, applied after the save
      }
    }
  }
  await task.save();
  if (resetEstimate) await syncParentEstimate(task._id, user, project._id); // back to the total of the subtasks
  if (syncTracked) {
    const line = await syncTracked();
    log.push(line);
    await audit(user, 'time.correct', 'Task', task, `${task.title}: ${line} (set to match the new estimate)`, { project: project._id });
  }
  await Promise.all([ // independent: together
    Object.keys(push).length ? pushTask(task, project, push) : null, // keep Trello in step (failures are recorded, never block the edit)
    autoCompleted && task.trello?.kind === 'card' && !task.chronosOnly ? syncWorkScope(task._id, project) : null, // the subtasks it just finished (only a card shows them)
  ]);
  if (task.parent) {
    await syncParentEstimate(task.parent, user, project._id); // subtask re-estimated / cancelled / reopened
    await Promise.all([
      syncParentCompletion(task.parent, user, project), // auto-complete/reopen the parent based on its subtasks
      b.title !== undefined || b.points !== undefined || b.status !== undefined ? syncWorkScope(task.parent, project) : null,
    ]);
  }
  if (log.length) await audit(user, 'task.update', 'Task', task, `${task.title}: ${log.join('; ')}`, { project: project._id });
}

// Send a Chronos-only task to Trello on purpose: creates the card only (its subtasks stay internal). Never happens by moving it around.
tasks.post('/:id/add-to-trello', async (req, res) => {
  const { task, project } = await loadTask(req, false);
  if (!canCoordinate(req.user, project)) throw forbidden('Only a manager or the owner can add a task to Trello');
  if (task.parent) throw bad('Subtasks go to Trello as checklist items of their task. Add the task itself.');
  if (!isLinked(project)) throw bad('This project is not linked to Trello, or Trello is not configured on the server');
  if (task.trello?.kind === 'card') throw bad('This task is already in Trello');
  const list = (project.trello.lists || []).find((l) => l.id === (req.body?.stageId || task.localStage));
  if (!list) throw bad('Move the task into one of the Trello lists first, then add it to Trello');
  await createCardFor(task, project, list.id);
  const card = await Task.findById(task._id).select('trello');
  if (card?.trello?.kind !== 'card') throw new HttpError(502, 'Trello did not accept the card. Check the Trello connection and try again.');
  await Task.updateOne({ _id: task._id }, { $set: { chronosOnly: false, localStage: null } });
  await audit(req.user, 'task.update', 'Task', task, `${task.title}: added to Trello (list "${list.name}")`, { project: project._id });
  const fresh = await Task.findById(task._id).populate(POP);
  res.json((await attachTotals([fresh]))[0]);
});

// Only a work scope item (subtask) can be deleted. Tickets are never deleted, internal or Trello-linked: mark one Cancelled instead.
// Deleting a work scope item never deletes or archives anything in Trello: it only rewrites the Work Scope in the parent card's description.
tasks.delete('/:id', async (req, res) => {
  const { task, project } = await loadTask(req, false);
  if (!task.parent) throw forbidden('Tickets cannot be deleted. Mark it Cancelled instead.');
  const assignedToMe = req.user.role !== 'viewer' && (sameId(task.assignee, req.user) || (task.collaborators || []).some((c) => sameId(c, req.user)) || (await ownsParentOf(req.user, task)));
  if (!canCoordinate(req.user, project) && !assignedToMe) throw forbidden();
  const ids = [task._id, ...(await Task.find({ parent: task._id }).distinct('_id'))];
  if (await TimeEntry.exists({ task: { $in: ids } }))
    throw new HttpError(409, 'This work has tracked time. Mark it Cancelled instead of deleting, so history is preserved.', 'HAS_TIME');
  await TimerSession.deleteMany({ task: { $in: ids } });
  await Comment.deleteMany({ task: { $in: ids } });
  await Task.deleteMany({ _id: { $in: ids } });
  await syncParentEstimate(task.parent, req.user, project._id);
  await syncParentCompletion(task.parent, req.user, project);
  await syncWorkScope(task.parent, project); // Trello: the parent card's description is updated, nothing else
  await audit(req.user, 'task.delete', 'Task', task, `Deleted "${task.title}"`, { project: project._id });
  res.json({ ok: true });
});

// A comment on a MAIN task that has a Trello card is also posted on that card (prefixed with the author's name, since the Trello
// account is shared). Comments on subtasks and on Chronos-only tasks stay internal. Comments written in Trello are pulled in by sync.
tasks.post('/:id/comments', async (req, res) => {
  const { task, project } = await loadTask(req, false);
  if (req.user.role === 'viewer') throw forbidden('Viewers have read-only access');
  if (task.parent) throw bad('Subtasks do not have comments. Comment on the main ticket.');
  const body = String(req.body?.body || '').trim();
  if (!body) throw bad('Comment cannot be empty');
  const c = await Comment.create({ task: task._id, user: req.user._id, body });
  let trelloSyncFailed = false;
  if (!task.parent && !task.chronosOnly && task.trello?.kind === 'card' && task.trello.cardId && isLinked(project)) {
    try {
      const posted = await withProjectTrello(project, () => tAddComment(task.trello.cardId, `${req.user.name}: ${body}`));
      if (posted?.id) { c.trelloCommentId = posted.id; await c.save(); } // remembered, so the next sync does not pull our own comment back in as a duplicate
    } catch { trelloSyncFailed = true; }
  }
  await Promise.all([ // the notification and the reply are independent: together
    task.assignee && !sameId(task.assignee, req.user) ? notify(task.assignee, `${req.user.name} commented on "${task.title}"`, `/projects/${task.project}?task=${task._id}`) : null,
    c.populate('user', USER_FIELDS),
  ]);
  res.status(201).json({ ...c.toJSON(), trelloSyncFailed });
});

// Edit or delete your own comment. If it was also posted on the Trello card, the card's comment follows (same as editing it in Trello).
async function ownComment(req) {
  const { task, project } = await loadTask(req, false);
  const c = await Comment.findOne({ _id: req.params.cid, task: task._id });
  if (!c) throw notFound('Comment not found');
  if (c.source === 'trello') throw forbidden('This comment was written in Trello. Edit it there.');
  if (!sameId(c.user, req.user) && !isOwner(req.user)) throw forbidden('You can only change your own comments');
  return { task, project, c };
}
const onCard = (task, project, c) => !task.parent && !task.chronosOnly && task.trello?.cardId && c.trelloCommentId && isLinked(project);

tasks.patch('/:id/comments/:cid', async (req, res) => {
  const { task, project, c } = await ownComment(req);
  const body = String(req.body?.body || '').trim();
  if (!body) throw bad('Comment cannot be empty');
  let trelloSyncFailed = false;
  if (onCard(task, project, c)) {
    try { await withProjectTrello(project, () => tPut(`/cards/${task.trello.cardId}/actions/${c.trelloCommentId}/comments`, { text: `${req.user.name}: ${body}` })); } catch { trelloSyncFailed = true; }
  }
  c.body = body;
  c.editedAt = new Date();
  await c.save();
  res.json({ ...(await c.populate('user', USER_FIELDS)).toJSON(), trelloSyncFailed });
});

tasks.delete('/:id/comments/:cid', async (req, res) => {
  const { task, project, c } = await ownComment(req);
  let trelloSyncFailed = false;
  if (onCard(task, project, c)) {
    try { await withProjectTrello(project, () => tDel(`/cards/${task.trello.cardId}/actions/${c.trelloCommentId}/comments`)); } catch { trelloSyncFailed = true; }
  }
  await c.deleteOne();
  res.json({ ok: true, trelloSyncFailed });
});

// Uploads a file straight to the task's Trello card as an attachment (multipart/form-data, field "file").
// Returns the attachment info only — the caller composes it into a comment (so an image + caption become one comment).
tasks.post('/:id/attachment', async (req, res) => {
  const { task, project } = await loadTask(req, false);
  if (req.user.role === 'viewer') throw forbidden('Viewers have read-only access');
  if (!isLinked(project) || !task.trello?.cardId) throw bad('This task is not linked to a Trello card, so files cannot be attached.');
  const file = req.formData?.get('file');
  if (!file || typeof file === 'string') throw bad('No file provided');
  if (file.size > 10 * 1024 * 1024) throw bad('File is too large (10 MB limit)');
  const attachment = await withProjectTrello(project, () => tUploadAttachment(task.trello.cardId, file));
  await audit(req.user, 'task.attachment', 'Task', task, `${req.user.name} attached "${file.name}" (synced to Trello)`, { project: project._id });
  res.status(201).json({ attachment });
});
