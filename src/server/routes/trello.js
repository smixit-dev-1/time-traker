import { after } from 'next/server.js'; // with .js: also loads outside the Next.js bundler (plain Node scripts / tests)
import { Router } from '../router.js';
import { Project, TrelloAccount, AuditEvent } from '../models/index.js';
import { authenticate, requireRole, notFound, forbidden, bad, audit, canViewProject, isProjectManager } from '../util.js';
import { tGet, trelloConfigured, tFetchFile, tCreateList, withProjectTrello, withTrelloAccount, withCreds } from '../trello.js';
import { importBoard, pullBoard, LOCK_STALE_MS, jobRunning } from '../trelloSync.js';
import { enableLive, disableLive, removeWebhookQuietly } from '../trelloLive.js';
import { ENV_ACCOUNT, allCreds, envConfigured, forgetCreds, seal } from '../trelloAccounts.js';

export const trello = Router();
trello.use(authenticate);

/** Which connected account a request is about: none / "env" = the default account from .env, otherwise a stored, active account. */
async function accountOf(raw) {
  const id = String(raw || '');
  if (!id || id === ENV_ACCOUNT) return null;
  if (!/^[a-f0-9]{24}$/i.test(id)) throw bad('Unknown Trello account');
  const a = await TrelloAccount.findById(id);
  if (!a) throw bad('That Trello account no longer exists');
  if (!a.active) throw bad('That Trello account is switched off');
  return a._id;
}

// Is Trello set up on the server, and which Trello account does the token belong to? (`?account=` picks a connected account; default = .env)
trello.get('/status', async (req, res) => {
  const accountId = await accountOf(req.query?.account);
  const configured = accountId ? true : trelloConfigured();
  let account = null;
  let error = null;
  if (configured && ['owner', 'manager'].includes(req.user.role)) {
    try {
      const me = await withTrelloAccount(accountId, () => tGet('/members/me', { fields: 'username,fullName' }));
      account = { username: me.username, fullName: me.fullName };
    } catch (e) { error = e.message; }
  }
  res.json({ configured, account, error });
});

// ---- Connected Trello accounts. The owner adds / edits / removes them; owner and managers can list them (never the key or token).
const ENV_ME = { at: 0, me: null };
async function envIdentity() {
  if (!envConfigured()) return null;
  if (ENV_ME.me && Date.now() - ENV_ME.at < 10 * 60 * 1000) return ENV_ME.me;
  try {
    const me = await withTrelloAccount(null, () => tGet('/members/me', { fields: 'username,fullName' }));
    ENV_ME.me = { username: me.username, fullName: me.fullName };
    ENV_ME.at = Date.now();
    return ENV_ME.me;
  } catch { return { username: null, fullName: null }; }
}
const presentAccount = (a, count) => ({ id: String(a._id), name: a.name, username: a.username || null, fullName: a.fullName || null, active: a.active !== false, projects: count || 0, source: 'app' });

trello.get('/accounts', requireRole('owner', 'manager'), async (_req, res) => {
  const counts = new Map((await Project.aggregate([{ $match: { 'trello.boardId': { $ne: null } } }, { $group: { _id: '$trello.accountId', n: { $sum: 1 } } }])).map((g) => [String(g._id || ENV_ACCOUNT), g.n]));
  const out = [];
  if (envConfigured()) {
    const me = await envIdentity();
    out.push({ id: ENV_ACCOUNT, name: me?.fullName ? `${me.fullName} (default)` : 'Default account', username: me?.username || null, fullName: me?.fullName || null, active: true, projects: counts.get(ENV_ACCOUNT) || 0, source: 'env' });
  }
  for (const a of await TrelloAccount.find().sort({ createdAt: 1 })) out.push(presentAccount(a, counts.get(String(a._id))));
  res.json(out);
});

/** Checks a key + token against Trello and returns who they belong to. */
async function verifyCreds(key, token) {
  if (!/^[A-Za-z0-9_-]{16,}$/.test(key)) throw bad('That does not look like a Trello API key. Copy it from trello.com/power-ups/admin.');
  if (!/^[A-Za-z0-9_-]{16,}$/.test(token)) throw bad('That does not look like a Trello token. Generate one with the Token link next to your API key.');
  try {
    return await withCreds({ key, token }, () => tGet('/members/me', { fields: 'id,username,fullName' }));
  } catch (e) {
    if (e.code === 'TRELLO_FORBIDDEN' || e.code === 'TRELLO_ERROR') throw bad('Trello did not accept this API key and token. Check both and try again.');
    throw e;
  }
}

trello.post('/accounts', requireRole('owner'), async (req, res) => {
  const key = String(req.body?.key || '').trim();
  const token = String(req.body?.token || '').trim();
  const me = await verifyCreds(key, token);
  if (await TrelloAccount.exists({ trelloMemberId: me.id })) throw bad('This Trello account is already connected.');
  const name = String(req.body?.name || '').trim().slice(0, 60) || me.fullName || me.username;
  const a = await TrelloAccount.create({ name, key: seal(key), token: seal(token), trelloMemberId: me.id, username: me.username, fullName: me.fullName, createdBy: req.user._id });
  forgetCreds();
  await audit(req.user, 'project.trello_account', 'TrelloAccount', a, `Connected Trello account "${name}" (@${me.username})`);
  res.status(201).json(presentAccount(a, 0));
});

trello.patch('/accounts/:id', requireRole('owner'), async (req, res) => {
  const a = await TrelloAccount.findById(req.params.id).select('+key +token');
  if (!a) throw notFound('Trello account not found');
  const changes = [];
  if (req.body?.name !== undefined) {
    const name = String(req.body.name || '').trim().slice(0, 60);
    if (!name) throw bad('Give the account a name');
    if (name !== a.name) { a.name = name; changes.push('renamed'); }
  }
  if (req.body?.active !== undefined && !!req.body.active !== a.active) {
    a.active = !!req.body.active;
    changes.push(a.active ? 'switched on' : 'switched off');
  }
  if (req.body?.key || req.body?.token) {
    const key = String(req.body.key || '').trim();
    const token = String(req.body.token || '').trim();
    if (!key || !token) throw bad('To replace the credentials, enter both the API key and the token');
    const me = await verifyCreds(key, token);
    if (a.trelloMemberId && me.id !== a.trelloMemberId) throw bad('These credentials belong to a different Trello account. Add it as a new account instead.');
    a.key = seal(key); a.token = seal(token); a.username = me.username; a.fullName = me.fullName; a.trelloMemberId = me.id;
    changes.push('credentials replaced');
  }
  await a.save();
  forgetCreds(a._id);
  if (changes.length) await audit(req.user, 'project.trello_account', 'TrelloAccount', a, `Trello account "${a.name}": ${changes.join(', ')}`);
  const count = await Project.countDocuments({ 'trello.accountId': a._id });
  res.json(presentAccount(a, count));
});

trello.delete('/accounts/:id', requireRole('owner'), async (req, res) => {
  const a = await TrelloAccount.findById(req.params.id);
  if (!a) throw notFound('Trello account not found');
  const used = await Project.countDocuments({ 'trello.accountId': a._id });
  if (used) throw bad(`${used} project${used === 1 ? ' is' : 's are'} still linked to this account. Switch it off instead, or remove those projects first.`);
  await a.deleteOne();
  forgetCreds(a._id);
  await audit(req.user, 'project.trello_account', 'TrelloAccount', a, `Removed Trello account "${a.name}"`);
  res.json({ ok: true });
});

// Boards the connected Trello account can see (for the import picker)
trello.get('/boards', requireRole('owner', 'manager'), async (req, res) => {
  const accountId = await accountOf(req.query?.account);
  const boards = await withTrelloAccount(accountId, () => tGet('/members/me/boards', { fields: 'name,shortLink,url', filter: 'open', organization: 'true', organization_fields: 'displayName' }));
  const linked = new Set((await Project.find({ 'trello.boardId': { $ne: null } }).select('trello.boardId')).map((p) => p.trello.boardId));
  res.json(boards.map((b) => ({ id: b.id, name: b.name, shortLink: b.shortLink, url: b.url, workspace: b.organization?.displayName || 'Personal boards', imported: linked.has(b.id) })));
});

// Server-side cache for proxied Trello files, keyed by url. Trello attachment bytes never change once uploaded,
// so this turns every open after the first (by anyone) into an instant hit instead of a fresh round trip to Trello —
// that round trip, repeated for every image on a task, is what makes a card with many attachments feel stuck for a
// couple of seconds on each open. Capped so it can't grow unbounded; oldest entries are evicted first.
const IMAGE_CACHE = new Map();
const IMAGE_CACHE_MAX = 300;
const IMAGE_CACHE_TTL = 24 * 60 * 60 * 1000;

// A file URL does not say which account can read it, so try the default account and then each connected one until one works.
async function fetchWithAnyAccount(url) {
  const sets = await allCreds();
  if (!sets.length) return tFetchFile(url); // nothing configured: the same "not configured" error as before
  let last;
  for (const c of sets) {
    try { return await withCreds({ key: c.key, token: c.token }, () => tFetchFile(url)); } catch (e) { last = e; }
  }
  throw last;
}

// Proxies a Trello-hosted file (e.g. an attachment image linked from a synced comment) through our own OAuth
// credentials, since the browser has no way to attach them to a plain <img src>.
trello.get('/image', async (req, res) => {
  const url = req.query?.url;
  if (!url) throw bad('Missing url');
  const cached = IMAGE_CACHE.get(url);
  let contentType, buf;
  if (cached && Date.now() - cached.ts < IMAGE_CACHE_TTL) {
    ({ contentType, buf } = cached);
  } else {
    const upstream = await fetchWithAnyAccount(url);
    contentType = upstream.headers.get('content-type') || 'application/octet-stream';
    buf = Buffer.from(await upstream.arrayBuffer());
    IMAGE_CACHE.delete(url); // re-insert at the end so the cache evicts least-recently-used first
    IMAGE_CACHE.set(url, { contentType, buf, ts: Date.now() });
    if (IMAGE_CACHE.size > IMAGE_CACHE_MAX) IMAGE_CACHE.delete(IMAGE_CACHE.keys().next().value);
  }
  res.setHeader('Content-Type', contentType);
  res.setHeader('Cache-Control', 'private, max-age=86400');
  res.send(buf);
});

// How long the import request waits for the first pull. A small board is done well within it (201 with the full result,
// as before); a big one answers 202 and keeps importing on the server, so a proxy in front of the app never times out (504).
const IMPORT_WAIT_MS = 20000;

// Create a Chronos project from a Trello board and pull its cards
trello.post('/import', requireRole('owner', 'manager'), async (req, res) => {
  if (!req.body?.board) throw bad('Choose a board or paste its link');
  const accountId = await accountOf(req.body?.account);
  let imported;
  try { imported = await importBoard(req.user, req.body.board, accountId, { waitMs: IMPORT_WAIT_MS, base: publicBase(req) }); } catch (e) {
    if (e.code === 'TRELLO_FORBIDDEN' || e.code === 'TRELLO_NOT_FOUND') throw bad('This Trello account cannot see that board. Check the link, or pick the account that owns the board.');
    throw e;
  }
  const { project, result, pending } = imported;
  if (pending) {
    // Still importing. On a Node server it simply keeps running; after() also keeps it alive on hosts that stop work once the reply is sent.
    try { after(() => pending); } catch { /* outside a Next.js request (e.g. a script): the pull runs on regardless */ }
    res.status(202).json({ id: String(project._id), name: project.name, result: null, importing: true });
    return;
  }
  res.status(201).json({ id: String(project._id), name: project.name, result });
});

// Pull the latest changes from Trello. `auto` = background refresh (any project member, throttled); manual = managers.
trello.post('/projects/:id/sync', async (req, res) => {
  const project = await Project.findById(req.params.id);
  if (!project || !canViewProject(req.user, project)) throw notFound('Project not found');
  if (!project.trello?.boardId) throw bad('This project is not linked to Trello');
  const auto = !!req.body?.auto;
  if (!auto && !isProjectManager(req.user, project)) throw forbidden('Only the project manager can sync manually');
  const result = await pullBoard(project, { userId: req.user._id, auto, full: !auto && !!req.body?.full, base: publicBase(req) }); // full: true = compare every card (slow), only on request
  const fresh = await Project.findById(project._id).select('trello.lastSyncAt trello.syncError');
  res.json({ result, lastSyncAt: fresh.trello.lastSyncAt, syncError: fresh.trello.syncError || null });
});

// Live updates on/off for a project: a Trello webhook that tells us about changes right away. Off by default; the only thing
// it creates or removes in Trello is this app's own webhook on the board.
const publicBase = (req) => process.env.PUBLIC_URL
  || `${String(req.headers['x-forwarded-proto'] || 'https').split(',')[0]}://${String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0]}`;
trello.post('/projects/:id/live', async (req, res) => {
  const project = await Project.findById(req.params.id);
  if (!project || !canViewProject(req.user, project)) throw notFound('Project not found');
  if (!project.trello?.boardId) throw bad('This project is not linked to Trello');
  if (!isProjectManager(req.user, project)) throw forbidden('Only the admin or this project’s manager can change live updates');
  const enabled = !!req.body?.enabled;
  if (enabled) await enableLive(project, publicBase(req)); else await disableLive(project);
  await audit(req.user, 'project.trello_live', 'Project', project, enabled ? 'Turned on live Trello updates' : 'Turned off live Trello updates', { project: project._id });
  res.json({ enabled });
});

// Disconnect a workspace from Trello: it stays here with every task, comment and history entry, but stops syncing.
// Nothing is changed or deleted on the Trello board; the only thing removed there is this app's own live-updates webhook (if it was on).
trello.post('/projects/:id/disconnect', async (req, res) => {
  const project = await Project.findById(req.params.id);
  if (!project || !canViewProject(req.user, project)) throw notFound('Project not found');
  if (!project.trello?.boardId) throw bad('This project is not linked to Trello');
  if (!isProjectManager(req.user, project)) throw forbidden('Only the admin or this project’s manager can disconnect it from Trello');
  // take the sync lock first, so a sync cannot start (or be running) while the link is being removed
  const locked = await Project.findOneAndUpdate(
    { _id: project._id, 'trello.boardId': { $ne: null }, $or: [{ 'trello.syncing': null }, { 'trello.syncing': { $lt: new Date(Date.now() - LOCK_STALE_MS) } }] },
    { $set: { 'trello.syncing': new Date() } },
    { returnDocument: 'after' },
  );
  if (!locked) throw bad('A sync is running right now. Try again in a minute.');
  try {
    const webhookRemoved = await removeWebhookQuietly(locked);
    // the board's labels become the project's own labels, so tasks keep theirs
    const labels = (locked.trello.labels || []).map((l) => ({ id: l.id, name: l.name, color: l.color }));
    await Project.updateOne({ _id: project._id }, { $set: { labels }, $unset: { trello: '' } });
    await audit(req.user, 'project.trello_disconnect', 'Project', project,
      `Disconnected "${project.name}" from Trello${locked.trello.name ? ` board "${locked.trello.name}"` : ''}. Everything stays here; nothing was changed in Trello.`, { project: project._id, webhookRemoved });
    res.json({ ok: true, webhookRemoved });
  } catch (e) {
    await Project.updateOne({ _id: project._id, 'trello.boardId': { $ne: null } }, { $set: { 'trello.syncing': null } }).catch(() => {}); // still linked: give the lock back
    throw e;
  }
});

// Past sync runs for this project (time + status), newest first, plus whether one is running right now — read
// straight from the project document (the actual lock trelloSync.js holds), not guessed from stale client state,
// so it's correct the instant any sync starts (your own click, another tab/device, or the daily auto-refresh) and
// self-corrects once it ends (completes, fails, or — per the same 2-minute rule trelloSync.js itself uses — is
// abandoned, e.g. killed by a serverless time limit before it could clear the lock).
// Same people who can trigger a manual sync can see its history.
trello.get('/projects/:id/sync-log', async (req, res) => {
  const project = await Project.findById(req.params.id);
  if (!project || !canViewProject(req.user, project)) throw notFound('Project not found');
  if (!isProjectManager(req.user, project)) throw forbidden('Only the admin or this project’s manager can view sync history');
  const events = await AuditEvent.find({ project: project._id, action: 'project.trello_sync' })
    .populate('actor', 'name color').sort({ createdAt: -1 }).limit(50);
  const syncing = project.trello?.syncing;
  const job = jobRunning(project.trello?.syncJob) ? project.trello.syncJob : null; // a big sync between two passes still counts as running
  const running = syncing && Date.now() - new Date(syncing).getTime() < LOCK_STALE_MS ? syncing : job ? job.at : null;
  res.json({ running, progress: running && job ? { done: job.done, total: job.total } : null, events });
});

// Create a new list on the linked Trello board (push direction). Managers/owners only.
trello.post('/projects/:id/lists', async (req, res) => {
  const project = await Project.findById(req.params.id);
  if (!project || !canViewProject(req.user, project)) throw notFound('Project not found');
  if (!project.trello?.boardId) throw bad('This project is not linked to Trello');
  if (!isProjectManager(req.user, project)) throw forbidden('Only the project manager can add a list');
  const name = String(req.body?.name || '').trim();
  if (!name) throw bad('Name the list');
  const list = await withProjectTrello(project, () => tCreateList(project.trello.boardId, name));
  await Project.updateOne({ _id: project._id }, { $push: { 'trello.lists': { id: list.id, name: list.name } } });
  res.status(201).json({ id: list.id, name: list.name });
});
