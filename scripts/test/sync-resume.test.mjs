// A big board is read in several short passes (hosts like Vercel kill one request after ~60 s). Trello is faked, the database is a
// throwaway one on the local MongoDB, and it is dropped at the end.   node scripts/test/sync-resume.test.mjs
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/smx_tmp_resume_test';
process.env.TRELLO_ENC_KEY = 'test-key-for-resume-test-0123456789';
process.env.SYNC_PASS_MS = '1200'; // short passes, so a small fake board needs several
process.env.SYNC_HARD_MS = '4000';
delete process.env.PUBLIC_URL;

const CARDS = 150;
const cards = Array.from({ length: CARDS }, (_, i) => ({
  id: `c${String(i).padStart(4, '0')}`, name: `Card ${i}`, desc: '', due: null, dueComplete: false, closed: false, idList: 'L1', idLabels: [], labels: [],
  idMembers: [], shortUrl: `https://trello.com/c/x${i}`, dateLastActivity: '2026-12-01T10:00:00.000Z', pos: i * 1000, idShort: i + 1, attachments: [], checklists: [],
}));
let trelloCalls = 0;
let failCards = false;
let hangCards = false;
let badCard = false;
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  const u = new URL(url);
  if (u.hostname !== 'api.trello.com') return realFetch(url, opts);
  trelloCalls += 1;
  const json = (x) => new Response(JSON.stringify(x), { status: 200, headers: { 'content-type': 'application/json' } });
  const p = u.pathname.replace('/1', '');
  if (p === '/boards/board1') return json({ id: 'board1', name: 'Big board', url: 'https://trello.com/b/x', shortLink: 'x', closed: false, lists: [{ id: 'L1', name: 'Backlog' }], labels: [], members: [] });
  if (p === '/boards/board1/cards/all') { if (failCards) return new Response('boom', { status: 500 });
    if (hangCards) { hangCards = false; await new Promise((r) => setTimeout(r, 6000)); } await new Promise((r) => setTimeout(r, 200)); return json(badCard ? cards.map((c) => (c.id === 'c0007' ? { ...c, due: 'not-a-date' } : c)) : cards); }
  if (p === '/boards/board1/cards/open') return json(cards.filter((c) => !c.closed).map((c) => ({ id: c.id })));
  if (p === '/boards/board1/actions') return json([]);
  if (/^\/cards\/[^/]+\/actions$/.test(p)) { await new Promise((r) => setTimeout(r, 120)); return json([]); } // one slow request per card: the real bottleneck
  return new Response('nope ' + p, { status: 404 });
};

const { connectDb } = await import('../../src/server/db.js');
const { Project, Task, User, TrelloAccount, AuditEvent } = await import('../../src/server/models/index.js');
const { seal } = await import('../../src/server/trelloAccounts.js');
const { pullBoard, jobIsLive, LOCK_STALE_MS } = await import('../../src/server/trelloSync.js');
const { tGet, withCreds } = await import('../../src/server/trello.js');

let passed = 0;
const { seal: sealWith, unseal } = { seal, unseal: (await import('../../src/server/trelloAccounts.js')).unseal };
const test = async (name, fn) => { await fn(); passed += 1; console.log('ok  -', name); };

await connectDb();
await mongoose.connection.dropDatabase();
try {
  const mgr = await User.create({ name: 'Admin', email: 'admin@test.local', role: 'owner', passwordHash: 'x', active: true });
  const acc = await TrelloAccount.create({ name: 'Acc', key: seal('k'), token: seal('t'), active: true });
  const mk = () => Project.create({ name: 'Big board', manager: mgr._id, members: [mgr._id], trello: { accountId: acc._id, boardId: 'board1' } });
  let project = await mk();
  const reload = async () => Project.findById(project._id);
  const sync = async (opts = {}) => pullBoard(await reload(), { userId: mgr._id, ...opts });

  await test('a big board is read in several passes and every card ends up in the app', async () => {
    const passes = [];
    for (let i = 0; i < 30; i += 1) {
      const r = await sync();
      passes.push(r);
      if (!r.partial) break;
      assert.ok(r.progress.done > 0 && r.progress.total === CARDS, 'a partial pass reports progress');
      const mid = await reload();
      assert.ok(jobIsLive(mid.trello.syncJob), 'the half-done sync is remembered');
      assert.equal(mid.trello.syncing, null, 'the lock is free between passes');
      assert.equal(mid.trello.lastSyncAt, undefined, 'it is not called "synced" before it is');
    }
    assert.ok(passes.length > 1, `needed several passes, got ${passes.length}`);
    const last = passes[passes.length - 1];
    assert.equal(last.partial, undefined);
    assert.equal(last.created, CARDS, 'the final result counts every card, not just the last pass');
    assert.equal(await Task.countDocuments({ project: project._id }), CARDS);
    assert.equal(await Task.countDocuments({ project: project._id, 'trello.activitySynced': true }), CARDS, 'every card had its history read');
    const done = await reload();
    assert.equal(done.trello.syncJob, undefined, 'the job is cleared');
    assert.ok(done.trello.lastSyncAt && done.trello.syncedUntil && done.trello.lastFullSyncAt, 'marked as synced');
    assert.equal(done.trello.syncError, undefined === done.trello.syncError ? undefined : null);
  });

  await test('Sync history gets ONE row for the whole sync, with its real start and end', async () => {
    const rows = await AuditEvent.find({ project: project._id, action: 'project.trello_sync' });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].meta.status, 'success');
    assert.equal(rows[0].meta.result.created, CARDS);
    assert.equal(rows[0].meta.result.trelloCards, CARDS, 'proof: every open Trello card counted');
    assert.equal(rows[0].meta.result.missing, 0, 'proof: none missing');
    assert.ok(new Date(rows[0].meta.endedAt) - new Date(rows[0].meta.startedAt) > 1500, 'started at the first pass, not the last');
  });

  await test('the next sync only looks at what changed (fast, no card re-reads)', async () => {
    trelloCalls = 0;
    const r = await sync();
    assert.equal(r.partial, undefined);
    assert.equal(r.mode, 'changes');
    assert.equal(r.created, 0);
    assert.ok(trelloCalls < 6, `few Trello calls, got ${trelloCalls}`);
  });

  await test('a run that was killed leaves a lock that frees itself; a live one is respected', async () => {
    await Project.updateOne({ _id: project._id }, { $set: { 'trello.syncing': new Date(Date.now() - 20000) } });
    assert.equal((await sync()).skipped, 'busy', 'a sync running 20 s ago is respected');
    await Project.updateOne({ _id: project._id }, { $set: { 'trello.syncing': new Date(Date.now() - LOCK_STALE_MS - 5000) } });
    const r = await sync();
    assert.ok(!r.skipped, 'a lock older than the limit is taken over');
    assert.equal((await reload()).trello.syncing, null);
  });

  await test('a pass that hangs is a pause, not a failure: the lock is freed and the next pass finishes the job', async () => {
    hangCards = true;
    const r = await sync({ full: true });
    assert.equal(r.partial, true);
    assert.equal(r.timedOut, true);
    const mid = await reload();
    assert.equal(mid.trello.syncing, null, 'lock freed');
    assert.ok(jobIsLive(mid.trello.syncJob), 'job kept');
    assert.equal(await AuditEvent.countDocuments({ project: project._id, 'meta.status': 'error' }), 0, 'not reported as a failure');
    const next = await sync();
    assert.equal(next.partial, undefined, 'the next pass completes it');
    assert.equal((await reload()).trello.syncJob, undefined);
  });

  await test('credentials saved with an older key still open after TRELLO_ENC_KEY is added or changed', async () => {
    const keep = { enc: process.env.TRELLO_ENC_KEY, jwt: process.env.JWT_SECRET };
    delete process.env.TRELLO_ENC_KEY; process.env.JWT_SECRET = 'the-old-jwt-secret-of-production-0123456789';
    const old = sealWith('my-trello-token');
    process.env.TRELLO_ENC_KEY = 'brand-new-fixed-encryption-key-0123456789';
    assert.equal(unseal(old), 'my-trello-token', 'sealed before TRELLO_ENC_KEY existed');
    const fresh = sealWith('another');
    assert.equal(unseal(fresh), 'another');
    process.env.TRELLO_ENC_KEY_OLD = 'rotated-away-key-0123456789'; process.env.TRELLO_ENC_KEY = keep.enc || 'x';
    assert.throws(() => unseal(fresh), 'a key that is not in the list cannot open it');
    delete process.env.TRELLO_ENC_KEY_OLD;
    if (keep.enc) process.env.TRELLO_ENC_KEY = keep.enc; else delete process.env.TRELLO_ENC_KEY;
    if (keep.jwt) process.env.JWT_SECRET = keep.jwt; else delete process.env.JWT_SECRET;
  });

  await test('requests to Trello take turns (under its 100 per 10 s limit)', async () => {
    const t0 = Date.now();
    await withCreds({ key: 'k', token: 'throttle-test-token' }, () => Promise.all(Array.from({ length: 12 }, () => tGet('/boards/board1'))));
    assert.ok(Date.now() - t0 >= 11 * 115 - 40, `12 requests spread over time, took ${Date.now() - t0} ms`);
  });

  await test('one card that cannot be saved does not stop the others, and is reported (the full read is not marked done)', async () => {
    await Task.deleteMany({ project: project._id });
    await Project.updateOne({ _id: project._id }, { $unset: { 'trello.syncedUntil': '', 'trello.lastFullSyncAt': '', 'trello.syncJob': '' }, $set: { 'trello.syncing': null } });
    badCard = true;
    let r;
    for (let i = 0; i < 30; i += 1) { r = await sync(); if (!r.partial) break; }
    badCard = false;
    assert.equal(await Task.countDocuments({ project: project._id }), CARDS - 1, 'all the other cards are in');
    assert.equal(r.missing, 1);
    assert.equal(r.failed[0].id, 'c0007');
    const p = await reload();
    assert.equal(p.trello.lastFullSyncAt, undefined, 'not marked as fully read');
    const row = (await AuditEvent.find({ project: project._id, action: 'project.trello_sync', 'meta.status': 'success' }).sort({ createdAt: -1 }))[0];
    assert.match(row.summary || row.message || JSON.stringify(row), /could not be saved/);
    const again = await sync(); // the next sync reads everything again and, the card now being fine, completes it
    for (let i = 0; i < 30 && again.partial; i += 1) await sync();
    assert.equal(await Task.countDocuments({ project: project._id }), CARDS, 'healed on the next sync');
  });

  await test('a sync whose rounds make no progress is stopped with a clear error, not left looping', async () => {
    await Project.updateOne({ _id: project._id }, { $set: { 'trello.syncing': null, 'trello.syncJob': { startedAt: new Date(), mode: 'full', passes: 9, stalls: 6, at: new Date(), done: 5, total: 150 } } });
    await assert.rejects(() => sync(), /not getting any further/);
    assert.equal((await reload()).trello.syncJob, undefined);
  });

  await test('a real failure is recorded once and clears the half-done sync', async () => {
    await Project.updateOne({ _id: project._id }, { $set: { 'trello.syncJob': { startedAt: new Date(), mode: 'full', passes: 1, at: new Date(), done: 5, total: 150, created: 5 } } });
    const errorsBefore = await AuditEvent.countDocuments({ project: project._id, 'meta.status': 'error' });
    failCards = true;
    await assert.rejects(() => sync({ full: true }));
    failCards = false;
    const p = await reload();
    assert.equal(p.trello.syncJob, undefined);
    assert.equal(p.trello.syncing, null);
    assert.ok(p.trello.syncError);
    assert.equal(await AuditEvent.countDocuments({ project: project._id, 'meta.status': 'error' }), errorsBefore + 1, 'recorded exactly once');
  });

  console.log(`\n${passed} tests passed`);
} finally {
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
}
