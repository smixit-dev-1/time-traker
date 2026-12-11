// Two-way sync between a Trello board and a Chronos project.
//  Trello -> Chronos : pullBoard()      (import, "Sync now", periodic refresh)
//  Chronos -> Trello : pushTask(), createCardFor()   (never deletes or archives a card or list in Trello)
// Mapping: board = project, list = stage, card = task, label = label (subtasks are Chronos-only and never synced),
//          due date = deadline, "due complete" = completed, card member = assignee. A card archived IN TRELLO shows as cancelled here;
//          cancelling here does not archive the card.
// Loop protection: after every push we store the card's new dateLastActivity, so the next pull does not treat our own change as a Trello edit.
import { Project, Task, User, Comment, TrelloActivity } from './models/index.js';
import { tGet, tPut, tPost, parseBoardRef, fetchAllCards, fetchChangedCards, fetchOpenCardIds, trelloConfigured, BOARD_PARAMS, withProjectTrello, withTrelloAccount } from './trello.js';
import { audit, bad, notify, HttpError } from './util.js';
import { webhookToken } from './trelloLive.js';
import { after } from 'next/server.js'; // with .js: also loads outside the Next.js bundler (plain Node scripts / tests)
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';

export const PLACEHOLDER_DOMAIN = '@trello.invalid';
const PALETTE = ['#6366f1', '#ec4899', '#14b8a6', '#f59e0b', '#8b5cf6', '#0ea5e9', '#ef4444', '#22c55e'];

const norm = (s) => String(s || '').trim().toLowerCase();
export const isLinked = (project) => !!project?.trello?.boardId && (!!project.trello.accountId || trelloConfigured());

/** Trello board members -> Chronos users, matched by full name or username (Trello hides email addresses). */
async function matchMembers(members) {
  const users = await User.find({ active: true, pending: { $ne: true } }).select('name email trelloMemberId');
  const byKey = new Map();
  for (const u of users) {
    byKey.set(norm(u.name), u._id); byKey.set(norm(u.email.split('@')[0]), u._id);
    if (u.trelloMemberId) byKey.set(`id:${u.trelloMemberId}`, u._id);
  }
  // People found on Trello who have no login yet: they are real (not yet approved) people, so they can sit on cards and be picked
  // as assignees. A real account always wins over one of these.
  const waiting = new Map((await User.find({ pending: true, trelloMemberId: { $ne: null }, trelloIgnored: { $ne: true } }).select('trelloMemberId')).map((u) => [u.trelloMemberId, u._id]));
  const map = [];
  for (const m of members) {
    const userId = byKey.get(`id:${m.id}`) || byKey.get(norm(m.fullName)) || byKey.get(norm(m.username)) || waiting.get(m.id);
    if (userId) map.push({ trelloId: m.id, userId });
  }
  return map;
}

/** Board members with no Chronos account (matched or already waiting) get a PENDING account for the admin to approve. */
async function createPendingUsers(members, memberMap) {
  const matched = new Set(memberMap.map((m) => m.trelloId));
  const created = [];
  for (const m of members) {
    if (matched.has(m.id) || !m.username) continue;
    const name = (m.fullName || m.username).trim().slice(0, 80);
    const waiting = await User.exists({ pending: true, $or: [{ trelloMemberId: m.id }, { name: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }] });
    if (waiting) continue;
    if ((await User.countDocuments({ pending: true })) >= 50) break; // same cap as self sign-up
    try {
      const count = await User.countDocuments();
      const u = await User.create({
        name, email: `${m.username.toLowerCase()}${PLACEHOLDER_DOMAIN}`, role: 'employee', active: false, pending: true,
        trelloMemberId: m.id, color: PALETTE[count % PALETTE.length],
        passwordHash: await bcrypt.hash(crypto.randomBytes(24).toString('hex'), 10), // unusable until the admin sets a real one on approval
      });
      created.push(u);
      await audit(null, 'user.trello', 'User', u, `${u.name} was added to a Trello board; access request created`);
    } catch (e) { if (e.code !== 11000) throw e; } // duplicate email: another sync created it first
  }
  if (created.length) {
    const owners = await User.find({ role: 'owner', active: true });
    for (const o of owners) await notify(o._id, `${created.map((u) => u.name).join(', ')} joined Trello. Add their email and password in People so they can sign in`, '/people');
  }
  return created;
}

/**
 * The ticket's real description lives in Chronos. The card in Trello shows that description PLUS a generated "Work Scope" list:
 *
 *   <description>
 *
 *   Work Scope:
 *   1. subtask title
 *      - point
 *
 * The Work Scope is always the last part, so it can be cut off again when the description is read back from Trello.
 */
export function stripWorkScope(desc = '') {
  // tolerant: "Work Scope:", "**Work Scope:**", "## Work Scope", "Work Scop" ... on a line of its own
  const i = String(desc).search(/(^|\n)[ \t]*[#>*_ \t]*work[ \t]*scop(?:e)?[ \t]*:?[*_ \t]*(\n|$)/i);
  return (i < 0 ? String(desc) : String(desc).slice(0, i)).replace(/\s+$/, '');
}

/**
 * Reads the "Work Scope" list of a card description back into items: a numbered (or bulleted) line at the left edge is a subtask,
 * a bullet indented under it is a point, a bullet indented further is a sub-point (stored with two leading spaces, as in the app).
 * Indentation is compared per subtask, so both our own format (3 / 6 spaces) and Trello's editor format (2 / 4, 3 / 5 ...) work.
 */
export function parseWorkScope(desc = '') {
  const s = String(desc).replace(/\r\n/g, '\n');
  const head = /(^|\n)[ \t]*[#>*_ \t]*work[ \t]*scop(?:e)?[ \t]*:?[*_ \t]*(\n|$)/i.exec(s);
  if (!head) return [];
  const clean = (t) => t.replace(/\*\*|__|`/g, '').replace(/^\[[ xX]\]\s*/, '').replace(/\s+/g, ' ').trim();
  const line = /^(\s*)(?:\d+[.)]|[-*•+])\s+(.*)$/;
  const items = [];
  let cur = null;
  for (const raw of s.slice(head.index + head[0].length).split(/\r?\n/)) {
    const m = line.exec(raw.replace(/\t/g, '    '));
    if (!m) continue; // blank or plain text lines are ignored
    const text = clean(m[2]);
    if (!text) continue;
    if (m[1].length <= 1) { cur = { title: text.slice(0, 200), kids: [] }; items.push(cur); } else if (cur) cur.kids.push({ indent: m[1].length, text });
  }
  return items.map((it) => {
    const base = it.kids.length ? Math.min(...it.kids.map((k) => k.indent)) : 0;
    const points = it.kids.map((k, i) => (i > 0 && k.indent - base >= 2 ? '  ' : '') + k.text.slice(0, 300)).slice(0, 60);
    return { title: it.title, points };
  });
}

const sameTitle = (a, b) => String(a).toLowerCase().replace(/\s+/g, ' ').trim() === String(b).toLowerCase().replace(/\s+/g, ' ').trim();

/**
 * Brings the subtasks of a ticket in line with the Work Scope written on its Trello card. It only adds subtasks that are missing and
 * updates the points of ones that match by title: it never deletes a subtask (tracked time must not be lost). Safe to run again.
 * Returns how many subtasks it created or changed.
 */
export async function importWorkScope(task, card, project) {
  const items = parseWorkScope(card.desc);
  if (!items.length) return 0;
  const existing = await Task.find({ parent: task._id, status: { $ne: 'cancelled' } }).sort({ order: 1, createdAt: 1 });
  const claimed = new Set();
  let changed = 0;
  let order = existing.reduce((m, x) => Math.max(m, x.order ?? 0), -1) + 1;
  const status = task.status === 'completed' ? 'completed' : task.status === 'cancelled' ? 'cancelled' : 'todo'; // a finished card does not get reopened by its new subtasks
  for (const it of items) {
    const match = existing.find((x) => !claimed.has(String(x._id)) && sameTitle(x.title, it.title));
    if (match) {
      claimed.add(String(match._id));
      if (JSON.stringify(match.points || []) !== JSON.stringify(it.points)) { await Task.updateOne({ _id: match._id }, { $set: { points: it.points } }); changed += 1; }
      continue;
    }
    await Task.create({
      project: project._id, parent: task._id, title: it.title, points: it.points, status, priority: 'medium',
      assignee: task.assignee || null, required: true, createdBy: project.manager, order: order++, restricted: !!task.restricted,
      ...(status === 'completed' ? { completedAt: new Date() } : {}),
    });
    changed += 1;
  }
  return changed;
}

/**
 * `internal: true` is for a ticket that is not on a Trello card: the result is only shown in the app (never sent anywhere).
 * Its description is kept exactly as typed (nothing is cut at a "Work Scope" line, since no generated list was ever appended),
 * and with no subtasks it returns null, so the plain description is shown as before.
 */
export async function buildCardDescription(task, { internal = false } = {}) {
  const subs = await Task.find({ parent: task._id, status: { $ne: 'cancelled' } }).sort({ order: 1, createdAt: 1 }).select('title points');
  const base = internal ? String(task.description || '').replace(/\s+$/, '') : stripWorkScope(task.description || '');
  if (!subs.length) return internal ? null : base;
  const lines = subs.map((st, i) => [`${i + 1}. ${st.title}`, ...(st.points || []).map((pt) => (/^\s/.test(pt) ? `      - ${pt.trim()}` : `   - ${pt}`))].join('\n'));
  return `${base ? `${base}\n\n` : ''}Work Scope:\n${lines.join('\n')}`;
}

const statusFromCard = (card) => (card.closed ? 'cancelled' : card.dueComplete ? 'completed' : null);

function applyCard(task, card, ctx, isNew) {
  const prev = task.trello?.snapshot || {};
  const members = [...(card.idMembers || [])].sort();
  task.title = (card.name || '').trim() || '(untitled card)';
  task.description = stripWorkScope(card.desc || ''); // the generated Work Scope is ours: it is not part of the description kept here
  task.deadline = card.due ? new Date(card.due) : null;
  task.labels = (card.labels || []).map((l) => ({ trelloId: l.id, name: l.name || '', color: l.color || '' }));
  task.attachments = (card.attachments || []).map((a) => ({
    trelloId: a.id, name: a.name || 'attachment', url: a.url, bytes: a.bytes, mimeType: a.mimeType, date: a.date ? new Date(a.date) : null,
    previewUrl: a.previews?.length ? a.previews[a.previews.length - 1].url : null, // largest preview, else none (non-image files)
  }));
  if (!task.localStage) task.stage = ctx.lists.get(card.idList) || task.stage || ''; // parked in a Chronos-only list: keep it there
  task.order = card.pos ? Math.round(card.pos / 1000) : task.order;
  if (isNew || JSON.stringify(prev.idMembers || []) !== JSON.stringify(members)) {
    // members changed in Trello (or first import): first matched person becomes the assignee
    const matched = members.map((id) => ctx.memberToUser.get(id)).filter(Boolean);
    if (matched.length) { task.assignee = matched[0]; task.collaborators = matched.slice(1); ctx.assignees.add(String(matched[0])); matched.slice(1).forEach((u) => ctx.assignees.add(String(u))); }
    else if (isNew) task.assignee = null;
  }
  // on Trello members, but none of them has an approved Chronos account yet: only the admin may see the card
  task.restricted = members.length > 0 && !members.some((id) => ctx.memberToUser.has(id)) && !task.assignee;
  if (isNew || prev.closed !== !!card.closed || prev.dueComplete !== !!card.dueComplete) {
    const s = statusFromCard(card);
    if (s) task.status = s;
    else if (!isNew && ['cancelled', 'completed'].includes(task.status)) task.status = 'todo'; // un-archived / un-completed in Trello
    task.completedAt = task.status === 'completed' ? task.completedAt || new Date() : null;
  }
  task.trello = {
    kind: 'card', cardId: card.id, shortUrl: card.shortUrl, idShort: card.idShort, idList: card.idList,
    lastActivity: new Date(card.dateLastActivity),
    snapshot: { closed: !!card.closed, dueComplete: !!card.dueComplete, idMembers: members },
  };
}

const ACTIVITY_TYPES = 'commentCard,createCard,addMemberToCard,removeMemberFromCard,updateCard,addAttachmentToCard,deleteAttachmentFromCard,addLabelToCard,removeLabelFromCard';

/** One Trello action as a short sentence ("joined this card", "moved this card from A to B"), or null for noise we do not show. */
function describeAction(act) {
  const d = act.data || {};
  const who = act.memberCreator?.id;
  switch (act.type) {
    case 'createCard': return `created this card${d.list?.name ? ` in ${d.list.name}` : ''}`;
    case 'addMemberToCard': return !act.member || act.member.id === who ? 'joined this card' : `added ${act.member.fullName || act.member.username} to this card`;
    case 'removeMemberFromCard': return !act.member || act.member.id === who ? 'left this card' : `removed ${act.member.fullName || act.member.username} from this card`;
    case 'addAttachmentToCard': return `attached ${d.attachment?.name || 'a file'} to this card`;
    case 'deleteAttachmentFromCard': return `deleted the ${d.attachment?.name || 'a'} attachment`;
    case 'addLabelToCard': return `added the ${d.label?.name || d.label?.color || ''} label`.replace('  ', ' ');
    case 'removeLabelFromCard': return `removed the ${d.label?.name || d.label?.color || ''} label`.replace('  ', ' ');
    case 'updateCard': {
      if (d.listBefore && d.listAfter) return `moved this card from ${d.listBefore.name} to ${d.listAfter.name}`;
      const old = d.old || {};
      if ('due' in old) return d.card?.due ? `set the due date to ${String(d.card.due).slice(0, 10)}` : 'removed the due date';
      if ('closed' in old) return d.card?.closed ? 'archived this card' : 'sent this card back to the board';
      if ('dueComplete' in old) return d.card?.dueComplete ? 'marked the due date complete' : 'marked the due date incomplete';
      if ('name' in old) return `renamed this card (was "${old.name}")`;
      if ('desc' in old) return 'changed the description';
      return null; // position, cover and similar changes are not worth listing
    }
    default: return null;
  }
}

/** Pull a card's Trello history: comments go to the Comments tab, everything else (joined/left, moves, due date, files, labels) to Activity. */
async function pullComments(task, card, ctx) {
  let actions;
  try {
    actions = await tGet(`/cards/${card.id}/actions`, { filter: ACTIVITY_TYPES, fields: 'date,data,type', member_fields: 'fullName,username', memberCreator_fields: 'fullName,username', limit: 1000 });
  } catch { return 0; } // never block the rest of the sync over one card's history
  let added = 0;
  const events = [];
  for (const act of actions) {
    if (act.type === 'commentCard') {
      if (!act?.data?.text) continue;
      if (await Comment.exists({ trelloCommentId: act.id })) continue; // already pulled by an earlier sync
      const userId = ctx.memberToUser.get(act.memberCreator?.id) || null;
      const c = new Comment({
        task: task._id, user: userId, body: act.data.text, source: 'trello', trelloCommentId: act.id,
        trelloAuthorName: userId ? undefined : (act.memberCreator?.fullName || act.memberCreator?.username || 'Trello'),
      });
      c.createdAt = new Date(act.date);
      c.updatedAt = new Date(act.date);
      try { await c.save({ timestamps: false }); added += 1; } catch (e) { if (e.code !== 11000) throw e; } // lost a race with another sync
      continue;
    }
    const summary = describeAction(act);
    if (!summary) continue;
    events.push({
      updateOne: {
        filter: { task: task._id, trelloActionId: act.id },
        update: { $setOnInsert: { task: task._id, trelloActionId: act.id, summary, actorName: act.memberCreator?.fullName || act.memberCreator?.username || 'Trello', at: new Date(act.date) } },
        upsert: true,
      },
    });
  }
  try { if (events.length) await TrelloActivity.bulkWrite(events, { ordered: false }); } catch (e) { if (e.code !== 11000) throw e; }
  await Task.updateOne({ _id: task._id }, { $set: { 'trello.activitySynced': true } }, { timestamps: false });
  return added;
}

/**
 * Pull the board: create / update tasks for cards (checklist items are not imported).
 * `auto` calls (background refresh) are skipped when a sync ran in the last 30 s.
 */
export async function pullBoard(project, opts = {}) {
  opts = { ...opts, startedAt: new Date() }; // kept in every Sync history record (with the end time) so a run's length is visible
  try {
    const out = await withProjectTrello(project, () => pullBoardAs(project, opts)); // as the board's own Trello account
    if (out?.partial) continueInBackground(project._id, opts.base); // a big board: the rest is read by another request, so the sync finishes even if this tab is closed
    return out;
  } catch (e) {
    // Failures that happen before the pull starts (e.g. the project's Trello account cannot be used) were never recorded,
    // so Sync history stayed empty. Record them here. A failure already recorded inside the pull is marked and skipped.
    // A background (auto) refresh that fails with the same message as last time is not recorded again: it would add one row a minute.
    const msg = String(e.message).slice(0, 200);
    const repeat = opts.auto && project.trello?.syncError === msg;
    if (!e.syncLogged && !repeat) {
      await Project.updateOne({ _id: project._id }, { $set: { 'trello.syncError': msg } }).catch(() => {});
      await audit(opts.userId ? { _id: opts.userId } : null, 'project.trello_sync', 'Project', project, `Trello sync failed: ${e.message}`,
        { project: project._id, status: 'error', auto: !!opts.auto, startedAt: opts.startedAt, endedAt: new Date() }).catch(() => {});
    }
    throw e;
  }
}

// A pull that is stuck (a stalled database or network call) used to keep its lock fresh forever, so the button said
// "Syncing…" for hours and every automatic refresh was skipped as "busy". After this long the run is given up on:
// the lock is released, the error is recorded, and the request ends. It only touches the lock/error fields of the project.
// One request may only run ~60 s on Vercel, so a pull works in PASSES: each runs for about PASS_MS, saves its progress and stops cleanly; the next one
// continues where it stopped (see pullBoardCore). MAX_SYNC_MS is the hard stop if something hangs, still inside the host's limit.
const PASS_MS = Number(process.env.SYNC_PASS_MS) || 30 * 1000;
const MAX_SYNC_MS = Number(process.env.SYNC_HARD_MS) || PASS_MS + 20 * 1000; // 50 s: still inside Vercel's 60 s
const MAX_STALLS = 6; // this many rounds in a row without getting any further = stuck: fail clearly instead of looping forever
const MAX_PASSES = 300; // absolute safety net
const BATCH = 12; // cards saved, then their comments read, before the clock is checked again
const CARD_CONCURRENCY = 6;
const JOB_FRESH_MS = 15 * 60 * 1000; // a half-done sync older than this is forgotten and starts over
/** A lock older than this is treated as a crashed run (a healthy one refreshes it every 30 s; the host kills a request after ~60 s). */
export const LOCK_STALE_MS = 75 * 1000;
/** Is a half-done sync actually being worked on right now (its last pass ended moments ago)? What the screens call "running". */
export const jobRunning = (job) => !!job?.at && Date.now() - new Date(job.at).getTime() < 90 * 1000;
/** Is this `trello.syncJob` a sync that can still be continued (between passes)? */
export const jobIsLive = (job) => !!job?.at && Date.now() - new Date(job.at).getTime() < JOB_FRESH_MS;

/** Starts the next pass in a NEW request, so it gets its own time limit. Needs this app's public address (PUBLIC_URL, or the one of the request). */
function continueInBackground(projectId, base) {
  let origin;
  try { origin = new URL(process.env.PUBLIC_URL || base || '').origin; } catch { return; }
  const go = () => fetch(`${origin}/api/trello-webhook/${projectId}/${webhookToken(String(projectId))}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(15000),
  }).catch(() => {});
  try { after(go); } catch { go(); }
}
// A normal pull only looks at the cards Trello says changed since the last pull started ("changes only": seconds, not minutes, on a big board).
// Every FULL_EVERY_MS (or when asked with { full: true }, or when there is no earlier pull to continue from) every card is compared, as before.
const FULL_EVERY_MS = 12 * 60 * 60 * 1000;
const OVERLAP_MS = 2 * 60 * 1000; // ask a little further back than the last pull, so a clock difference can never hide a change
async function pullBoardAs(project, opts = {}) {
  const run = { stopped: false, locked: false };
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => { run.stopped = true; reject(new HttpError(504, 'The Trello sync took too long and was stopped. Press Sync now: it continues where it stopped.', 'TRELLO_SYNC_TIMEOUT')); }, MAX_SYNC_MS);
  });
  try {
    return await Promise.race([pullBoardCore(project, opts, run), deadline]);
  } catch (e) {
    if (run.stopped && run.locked) {
      // This pass ran out of time (a slow Trello or database). Not a failure: everything it saved is kept, so give the lock back and let the
      // next pass carry on. Only after MAX_PASSES such passes is it reported as stuck (see pullBoardCore).
      const old = (await Project.findById(project._id).select('trello.syncJob').catch(() => null))?.trello?.syncJob;
      const next = { created: 0, updated: 0, subtasks: 0, removed: 0, comments: 0, pendingUsers: 0, mode: 'full', done: 0, total: 0, ...(old || {}), startedAt: old?.startedAt || opts.startedAt, passes: (old?.passes || 0) + 1, stalls: (old?.stalls || 0) + 1, at: new Date() }; // a round that ran out of time before saving anything is a stall
      await Project.updateOne({ _id: project._id }, { $set: { 'trello.syncing': null, 'trello.syncJob': next } }).catch(() => {});
      return { partial: true, timedOut: true, progress: { done: next.done, total: next.total }, created: next.created, updated: next.updated, subtasks: next.subtasks };
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}
/** Runs `fn` over `items`, `size` at a time. */
async function pool(items, size, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (i < items.length) { const item = items[i++]; await fn(item); }
  }));
}

/**
 * One RESUMABLE pass of the pull. Hosts like Vercel kill a request after ~60 s, and a big board (hundreds of cards, one Trello request per
 * card for its comments) cannot be read in that time. So a pass works for about PASS_MS, saves what it did, and stops cleanly with
 * `partial: true`; the next pass continues from there (cards already up to date are skipped, so it is quick to get back to where the last one
 * ended). The totals so far live in `trello.syncJob` until the last pass writes the real result into Sync history.
 */
async function pullBoardCore(project, { userId, auto = false, startedAt, force = false, full = false } = {}, run) {
  const t = project.trello;
  if (!t?.boardId) throw bad('This project is not linked to a Trello board');
  if (auto && !force && !jobIsLive(t.syncJob) && t.lastSyncAt && Date.now() - new Date(t.lastSyncAt).getTime() < 30000) return { skipped: 'recent' };
  const passEnds = Date.now() + PASS_MS;

  // atomic lock: never run two syncs of the same project at once (a crashed run expires after LOCK_STALE_MS)
  const locked = await Project.findOneAndUpdate(
    { _id: project._id, 'trello.boardId': { $ne: null }, $or: [{ 'trello.syncing': null }, { 'trello.syncing': { $lt: new Date(Date.now() - LOCK_STALE_MS) } }] },
    { $set: { 'trello.syncing': new Date() } },
    { returnDocument: 'after' },
  );
  if (!locked) return { skipped: 'busy' };
  run.locked = true;
  // Keep the lock fresh while this pass runs, so a second sync never starts alongside it and creates duplicate tickets.
  const heartbeat = setInterval(() => {
    if (run.stopped) { clearInterval(heartbeat); return; } // gave up on this run: stop keeping its lock alive
    Project.updateOne({ _id: project._id, 'trello.syncing': { $ne: null } }, { $set: { 'trello.syncing': new Date() } }).catch(() => {});
  }, 30000);

  const job = jobIsLive(locked.trello?.syncJob) ? locked.trello.syncJob : null; // an earlier pass of this same sync
  const jobStart = job ? new Date(job.startedAt) : (startedAt || new Date());
  const result = { created: 0, updated: 0, unchanged: 0, subtasks: 0, removed: 0, comments: 0 };
  try {
    if (job && ((job.passes || 0) >= MAX_PASSES || (job.stalls || 0) >= MAX_STALLS)) throw new HttpError(500, 'The sync is not getting any further (Trello or the database is too slow right now). Press Sync now to start it again.', 'TRELLO_SYNC_STUCK');
    const pullStartedAt = new Date(); // taken BEFORE reading Trello: a change made while this pull runs is then picked up by the next one
    const board = await tGet(`/boards/${t.boardId}`, BOARD_PARAMS);
    let mode = 'full';
    let cards;
    const wantFull = job ? job.mode === 'full' : (full || !t.syncedUntil || !t.lastFullSyncAt || Date.now() - new Date(t.lastFullSyncAt).getTime() > FULL_EVERY_MS);
    if (!wantFull) {
      const changed = await fetchChangedCards(t.boardId, new Date(new Date(t.syncedUntil).getTime() - OVERLAP_MS));
      if (changed.complete) {
        // Safety check: every open card on Trello must already be here. If one is not (an earlier sync missed it), read the whole board.
        const ids = await fetchOpenCardIds(t.boardId);
        const have = new Set((await Task.find({ project: project._id, 'trello.kind': 'card', 'trello.cardId': { $in: ids } }).select('trello.cardId').lean()).map((x) => x.trello.cardId));
        if (ids.every((id) => have.has(id))) { cards = changed.cards; mode = 'changes'; }
      } // otherwise too many changes to be sure: fall through to a full pull
    }
    if (!cards) cards = await fetchAllCards(t.boardId, { includeClosed: true });
    result.mode = mode;
    let memberMap = await matchMembers(board.members);
    // Remember which Trello member each matched person is, and drop any old "needs a login" placeholder made for the same Trello member.
    for (const m of memberMap) {
      await User.updateOne({ _id: m.userId, trelloMemberId: null }, { $set: { trelloMemberId: m.trelloId } });
      await User.deleteMany({ pending: true, trelloMemberId: m.trelloId, _id: { $ne: m.userId } });
    }
    result.pendingUsers = (await createPendingUsers(board.members, memberMap)).length;
    if (result.pendingUsers) memberMap = await matchMembers(board.members); // the people just found are on this board's cards from this very sync
    const ctx = {
      lists: new Map(board.lists.map((l) => [l.id, l.name])),
      memberToUser: new Map(memberMap.map((m) => [m.trelloId, m.userId])),
      assignees: new Set(),
    };

    const existing = await Task.find({ project: project._id, 'trello.kind': 'card', ...(mode === 'changes' ? { 'trello.cardId': { $in: cards.map((c) => c.id) } } : {}) });
    const byCard = new Map(existing.filter((x) => x.trello.kind === 'card').map((x) => [x.trello.cardId, x]));

    // One card: create / update its task, and note whether its comments must be read.
    const processCard = async (card, needComments) => {
      if (run.stopped) throw new Error('Sync stopped');
      let task = byCard.get(card.id);
      let cardChanged = false; // new, or edited in Trello since the last sync
      const wasRestricted = !!task?.restricted;
      const activity = new Date(card.dateLastActivity).getTime();
      if (!task) {
        if (card.closed) return; // do not resurrect archived cards (e.g. ones deleted in Chronos)
        task = new Task({ project: project._id, createdBy: project.manager, priority: 'medium', status: 'todo' }); // a card pulled in from Trello belongs to the project manager, not to whoever happened to trigger the sync
        applyCard(task, card, ctx, true);
        task.estimateSeconds = null;
        await task.save();
        byCard.set(card.id, task);
        result.created += 1;
        cardChanged = true;
      } else if (task.trello.lastActivity?.getTime() !== activity) {
        applyCard(task, card, ctx, false);
        await task.save();
        result.updated += 1;
        cardChanged = true;
      } else {
        // a card member who has been approved since the last sync becomes the assignee of cards that still have none
        const mapped = (card.idMembers || []).map((id) => ctx.memberToUser.get(id)).filter(Boolean);
        // members who were not matched at import (not signed up / not approved yet) join the card once they are; additive, nothing is removed
        const have = new Set([task.assignee, ...(task.collaborators || [])].filter(Boolean).map(String));
        const missing = [...new Set(mapped.map(String))].filter((u) => !have.has(u));
        if (missing.length) {
          if (!task.assignee) task.assignee = missing.shift();
          task.collaborators = [...(task.collaborators || []), ...missing];
          task.markModified('assignee');
        }
        mapped.forEach((u) => ctx.assignees.add(String(u)));
        const restricted = (card.idMembers || []).length > 0 && !mapped.length && !task.assignee;
        if (card.idShort != null && task.trello.idShort !== card.idShort) { task.trello.idShort = card.idShort; task.markModified('trello'); } // fills in the Trello number for tickets synced before it was stored
        if (task.isModified() || restricted !== !!task.restricted) {
          task.restricted = restricted;
          await task.save();
          result.updated += 1;
        } else result.unchanged += 1;
      }
      if (!!task.restricted !== wasRestricted) {
        await Task.updateMany({ parent: task._id }, { $set: { restricted: !!task.restricted } }); // checklist subtasks follow their card
      }
      // comments -> Comments tab. Adding a comment in Trello bumps the card's dateLastActivity, so only cards that changed need
      // their comments re-read (also once for cards whose history was never read, e.g. a pass that stopped before reaching them).
      if (cardChanged || !task.trello?.activitySynced) needComments.push([task, card]);

      // Work Scope list in the description -> subtasks and their points (cards that changed, and once for cards synced before this existed)
      if (cardChanged || !task.trello?.workScopeSynced) {
        result.subtasks += await importWorkScope(task, card, project);
        if (!task.trello?.workScopeSynced) await Task.updateOne({ _id: task._id }, { $set: { 'trello.workScopeSynced': true } }, { timestamps: false });
      }

      // attachments -> Attachments section (always checked: already in memory from fetchAllCards, no extra API call)
      const nextAttachments = (card.attachments || []).map((a) => ({
        trelloId: a.id, name: a.name || 'attachment', url: a.url, bytes: a.bytes, mimeType: a.mimeType, date: a.date ? new Date(a.date) : null,
        previewUrl: a.previews?.length ? a.previews[a.previews.length - 1].url : null,
      }));
      if (JSON.stringify((task.attachments || []).map((a) => a.trelloId)) !== JSON.stringify(nextAttachments.map((a) => a.trelloId))) {
        task.attachments = nextAttachments;
        await task.save();
      }
      // Subtasks are internal to Chronos: Trello checklists are not imported, and Chronos subtasks are never sent to Trello.
    };

    // Cards in small batches: the cards of a batch are saved a few at a time, then their comments / history are read (one Trello request
    // per card, a few at once to stay under Trello's ~100 requests / 10 s limit). The clock is checked between batches.
    let done = 0;
    let partial = false;
    const failed = []; // cards that could not be saved this round: they never stop the others (reported at the end)
    while (done < cards.length) {
      if (run.stopped) throw new Error('Sync stopped');
      if (Date.now() > passEnds) { partial = true; break; }
      const batch = cards.slice(done, done + BATCH);
      done += batch.length;
      const needComments = [];
      await pool(batch, CARD_CONCURRENCY, async (card) => {
        try { await processCard(card, needComments); } catch (e) {
          if (run.stopped) throw e;
          failed.push({ id: card.id, name: String(card.name || '').slice(0, 60), error: String(e.message).slice(0, 120) }); // one bad card must not block the whole board
        }
      });
      await pool(needComments, COMMENT_CONCURRENCY, async ([task, card]) => { if (!run.stopped) result.comments += await pullComments(task, card, ctx); });
    }

    const sum = (k) => (job?.[k] || 0) + (result[k] || 0);
    const totals = { created: sum('created'), updated: sum('updated'), unchanged: result.unchanged, subtasks: sum('subtasks'), removed: sum('removed'), comments: sum('comments'), mode, pendingUsers: sum('pendingUsers') };

    // project metadata: lists, labels, member mapping; people on cards join the project team
    const joined = new Set((project.members || []).map(String));
    const extra = [...ctx.assignees].filter((id) => !joined.has(id));
    const set = {
      'trello.name': board.name, 'trello.url': board.url, 'trello.shortLink': board.shortLink,
      'trello.lists': board.lists.map((l) => ({ id: l.id, name: l.name })),
      'trello.labels': board.labels.map((l) => ({ id: l.id, name: l.name || '', color: l.color || '' })),
      'trello.memberMap': memberMap, 'trello.syncError': null,
    };
    let update;
    if (partial) {
      // Not finished: keep the totals so far. The "last synced" marks stay as they were, so the next pass looks at the same cards again.
      const gotFurther = done > (job?.done || 0) || result.created + result.updated + result.comments > 0;
      set['trello.syncJob'] = { startedAt: jobStart, mode, passes: (job?.passes || 0) + 1, stalls: gotFurther ? 0 : (job?.stalls || 0) + 1, at: new Date(), done, total: cards.length, ...totals };
      console.info(`[trello-sync] ${project._id} pass ${(job?.passes || 0) + 1}: ${done}/${cards.length} cards, +${result.created} new, ${result.comments} comments, ${Date.now() - (passEnds - PASS_MS)} ms`); // for the host's logs
      update = { $set: set };
    } else {
      // Proof that nothing is missing: after a full read, every open card on Trello must exist here. If some do not (a save failed), the sync
      // says so, and the full read is NOT marked as done, so the next sync tries again instead of trusting an incomplete copy.
      if (mode === 'full') {
        const open = cards.filter((c) => !c.closed);
        const here = await Task.countDocuments({ project: project._id, 'trello.kind': 'card', 'trello.cardId': { $in: open.map((c) => c.id) } });
        totals.trelloCards = open.length;
        totals.missing = Math.max(0, open.length - here);
        if (failed.length) totals.failed = failed.slice(0, 10);
      }
      Object.assign(set, { 'trello.lastSyncAt': new Date(), 'trello.syncedUntil': pullStartedAt, ...(mode === 'full' && !totals.missing ? { 'trello.lastFullSyncAt': pullStartedAt } : {}) });
      update = { $set: set, $unset: { 'trello.syncJob': '' } };
    }
    if (extra.length) update.$addToSet = { members: { $each: extra } };
    await Project.updateOne({ _id: project._id }, update);
    if (partial) return { partial: true, progress: { done, total: cards.length }, ...totals };

    await audit(userId ? { _id: userId } : null, 'project.trello_sync', 'Project', project,
      `Synced with Trello: ${totals.created} new, ${totals.updated} updated, ${totals.subtasks} checklist change${totals.subtasks === 1 ? '' : 's'}${totals.trelloCards ? ` · ${totals.trelloCards - totals.missing} of ${totals.trelloCards} cards on Trello are here${totals.missing ? ` (${totals.missing} could not be saved${totals.failed?.[0] ? `, e.g. "${totals.failed[0].name}": ${totals.failed[0].error}` : ''})` : ''}` : ''}`,
      { project: project._id, status: 'success', auto, result: totals, startedAt: jobStart, endedAt: new Date() });
    return totals;
  } catch (e) {
    if (run.stopped) throw e; // timed out: pullBoardAs already recorded the error and released the lock (the job is kept, so the next pass continues)
    await Project.updateOne({ _id: project._id }, { $set: { 'trello.syncError': String(e.message).slice(0, 200) }, $unset: { 'trello.syncJob': '' } });
    await audit(userId ? { _id: userId } : null, 'project.trello_sync', 'Project', project,
      `Trello sync failed: ${e.message}`, { project: project._id, status: 'error', auto, startedAt: jobStart, endedAt: new Date() });
    e.syncLogged = true; // already in Sync history: pullBoard must not add it again
    throw e;
  } finally {
    clearInterval(heartbeat);
    // a run that was given up on must not clear the lock of a newer sync that may have started since
    if (!run.stopped) await Project.updateOne({ _id: project._id }, { $set: { 'trello.syncing': null } });
  }
}

const COMMENT_CONCURRENCY = 6; // still well under Trello's ~100 requests/10s limit; higher = less wall-clock time on a big first sync, which matters now that it has to fit in Vercel's 60s cap

/**
 * Create a Chronos project from a Trello board and pull everything into it.
 * With `waitMs`, waits at most that long for the first pull: if it is not done by then, it returns `{ project, result: null, pending }`
 * and the pull keeps running (`pending` settles when it ends; a failure is also kept in trello.syncError). A board too big
 * to import within the proxy's time limit then no longer fails with a 504. Without `waitMs` it waits for the whole pull, as before.
 */
export const importBoard = (user, input, accountId, { waitMs, base } = {}) => withTrelloAccount(accountId, () => importBoardAs(user, input, accountId, waitMs, base));
async function importBoardAs(user, input, accountId, waitMs, base) {
  const ref = parseBoardRef(input);
  const board = await tGet(`/boards/${ref}`, BOARD_PARAMS);
  if (board.closed) throw bad('That Trello board is archived');
  if (await Project.exists({ 'trello.boardId': board.id })) throw bad('This Trello board is already imported. Open it from the Projects page and use Sync now.');
  const project = await Project.create({
    name: board.name, description: `Imported from Trello: ${board.url}`, manager: user._id, members: [user._id], status: 'active', color: '#0079bf',
    trello: {
      ...(accountId ? { accountId } : {}),
      boardId: board.id, shortLink: board.shortLink, url: board.url, name: board.name,
      lists: board.lists.map((l) => ({ id: l.id, name: l.name })),
      labels: board.labels.map((l) => ({ id: l.id, name: l.name || '', color: l.color || '' })),
    },
  });
  await audit(user, 'project.create', 'Project', project, `Imported project "${project.name}" from Trello`, { project: project._id });
  const pull = pullBoard(project, { userId: user._id, base });
  if (waitMs == null) return { project: await Project.findById(project._id), result: await pull };
  let timer;
  const finished = await Promise.race([ // a failure within waitMs is thrown here, exactly as before
    pull.then((result) => ({ result })),
    new Promise((resolve) => { timer = setTimeout(() => resolve(null), waitMs); }),
  ]);
  clearTimeout(timer);
  if (finished) return { project: await Project.findById(project._id), result: finished.result };
  const pending = pull.catch((e) => { console.error(`Trello import of "${board.name}" failed:`, e.message); }); // already saved in trello.syncError
  return { project, result: null, pending };
}

// ------------------------------------------------------------------ Chronos -> Trello

async function markError(project, e) {
  console.error('Trello push failed:', e.message);
  await Project.updateOne({ _id: project._id }, { $set: { 'trello.syncError': `Could not update Trello: ${String(e.message).slice(0, 160)}` } }).catch(() => {});
}

async function rememberCard(task, card, extra = {}) {
  await Task.updateOne({ _id: task._id }, {
    $set: {
      'trello.lastActivity': new Date(card.dateLastActivity),
      'trello.snapshot.closed': !!card.closed, 'trello.snapshot.dueComplete': !!card.dueComplete,
      'trello.snapshot.idMembers': [...(card.idMembers || [])].sort(), ...extra,
    },
  });
}

/** Trello member ids for a task's assignee + collaborators (only people we can map), keeping unmapped Trello members as they are. */
function memberIdsFor(task, project) {
  const toTrello = new Map((project.trello.memberMap || []).map((m) => [String(m.userId), m.trelloId]));
  const mappedUsers = new Set(toTrello.values());
  const wanted = [task.assignee, ...(task.collaborators || [])].map((u) => toTrello.get(String(u?._id || u))).filter(Boolean);
  const current = task.trello?.snapshot?.idMembers || [];
  const keep = current.filter((id) => !mappedUsers.has(id));
  // nobody mappable and nobody of ours on the card: leave Trello's members alone. If we removed everyone we had put there, clear them.
  if (!wanted.length && keep.length === current.length) return null;
  return [...new Set([...wanted, ...keep])];
}

/** Push the changed fields of an existing task to its card / checklist item. `what` = { title, description, deadline, stage, labels, status, assignee }. */
export const pushTask = (task, project, what) => withProjectTrello(project, () => pushTaskAs(task, project, what)).catch((e) => markError(project, e));
async function pushTaskAs(task, project, what) {
  if (!isLinked(project) || !task.trello?.cardId) return;
  try {
    if (task.trello.kind === 'item') return; // subtasks are internal: edits never go back to the Trello checklist
    const upd = {};
    if (what.title) upd.name = task.title;
    if (what.description) upd.desc = await buildCardDescription(task);
    if (what.deadline) upd.due = task.deadline ? new Date(task.deadline).toISOString() : null;
    if (what.stage) upd.idList = task.trello.idList;
    if (what.labels) upd.idLabels = (task.labels || []).map((l) => l.trelloId).filter(Boolean).join(',');
    // Cancelled never archives the card: the card stays on the board as it is in Trello. Any other status un-archives
    // a card that was archived in Trello itself (restoring, never removing).
    if (what.status) { if (task.status !== 'cancelled') upd.closed = false; upd.dueComplete = task.status === 'completed' && !!task.deadline; }
    if (what.assignee) { const ids = memberIdsFor(task, project); if (ids) upd.idMembers = ids.join(','); }
    if (!Object.keys(upd).length) return;
    // Trello ignores `due: null` in a JSON body; an empty `due` query value is what clears the date
    const params = {};
    if (upd.due === null) { delete upd.due; params.due = ''; }
    const card = await tPut(`/cards/${task.trello.cardId}`, upd, params);
    await rememberCard(task, card);
  } catch (e) { await markError(project, e); }
}

/** A task created in Chronos becomes a card (in the chosen list, or the first list). */
export const createCardFor = (task, project, stageId) => withProjectTrello(project, () => createCardAs(task, project, stageId)).catch((e) => markError(project, e));
async function createCardAs(task, project, stageId) {
  if (!isLinked(project) || task.parent) return;
  try {
    const lists = project.trello.lists || [];
    const list = lists.find((l) => l.id === stageId) || lists[0];
    if (!list) return;
    const memberIds = memberIdsFor(task, project);
    const card = await tPost('/cards', {
      idList: list.id, name: task.title, desc: await buildCardDescription(task), pos: 'bottom',
      due: task.deadline ? new Date(task.deadline).toISOString() : null,
      idLabels: (task.labels || []).map((l) => l.trelloId).filter(Boolean).join(','),
      ...(memberIds ? { idMembers: memberIds.join(',') } : {}),
    });
    await Task.updateOne({ _id: task._id }, {
      $set: {
        stage: list.name,
        trello: { kind: 'card', cardId: card.id, shortUrl: card.shortUrl, idShort: card.idShort, idList: list.id, lastActivity: new Date(card.dateLastActivity), snapshot: { closed: false, dueComplete: false, idMembers: [...(card.idMembers || [])].sort() } },
      },
    });
  } catch (e) { await markError(project, e); }
}
