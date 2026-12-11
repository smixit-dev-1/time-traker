// Tests for the "changes only" fetch and the live-updates address. No database, no network: Trello is faked.
//   node scripts/test/live-sync.test.mjs
import assert from 'node:assert/strict';
import { fetchChangedCards } from '../../src/server/trello.js';
import { webhookToken } from '../../src/server/trelloLive.js';

const BOARD = 'board1';
const SINCE = new Date('2026-12-10T05:00:00Z');
let passed = 0;
const test = async (name, fn) => { await fn(); passed += 1; console.log('ok  -', name); };
const notFound = () => Object.assign(new Error('nf'), { code: 'TRELLO_NOT_FOUND' });

// A fake Trello: `actions` = board actions (newest first), `cards` = id -> card (or an Error to throw).
const fake = ({ actions = [], cards = {} }) => {
  const calls = [];
  const get = async (path, params = {}) => {
    calls.push({ path, params });
    if (path === `/boards/${BOARD}/actions`) {
      const from = params.before ? actions.findIndex((a) => a.id === params.before) + 1 : 0;
      return actions.slice(from, from + 1000);
    }
    const m = /^\/cards\/(\w+)$/.exec(path);
    if (m) { const c = cards[m[1]]; if (c instanceof Error) throw c; if (!c) throw notFound(); return c; }
    throw new Error(`unexpected ${path}`);
  };
  return { get, calls };
};
const act = (i, cardId) => ({ id: `a${i}`, type: 'updateCard', date: '2026-12-10T06:00:00Z', data: cardId ? { card: { id: cardId } } : { list: { id: 'l' } } });

await test('loads only the cards that were touched, each once', async () => {
  const f = fake({ actions: [act(1, 'c1'), act(2, 'c2'), act(3, 'c1'), act(4, null)], cards: { c1: { id: 'c1', idBoard: BOARD }, c2: { id: 'c2', idBoard: BOARD }, c9: { id: 'c9', idBoard: BOARD } } });
  const r = await fetchChangedCards(BOARD, SINCE, { get: f.get });
  assert.equal(r.complete, true);
  assert.deepEqual(r.cards.map((c) => c.id).sort(), ['c1', 'c2']);
  assert.equal(f.calls.filter((c) => c.path.startsWith('/cards/')).length, 2); // c9 (untouched) never requested
});

await test('asks Trello only for actions after the given time, read-only (GET)', async () => {
  const f = fake({ actions: [] });
  await fetchChangedCards(BOARD, SINCE, { get: f.get });
  assert.equal(f.calls[0].params.since, SINCE.toISOString());
});

await test('nothing changed = no card requests', async () => {
  const f = fake({ actions: [] });
  const r = await fetchChangedCards(BOARD, SINCE, { get: f.get });
  assert.deepEqual(r, { cards: [], complete: true });
  assert.equal(f.calls.length, 1);
});

await test('a deleted card is skipped, the rest still load', async () => {
  const f = fake({ actions: [act(1, 'gone'), act(2, 'c2')], cards: { c2: { id: 'c2', idBoard: BOARD } } });
  const r = await fetchChangedCards(BOARD, SINCE, { get: f.get });
  assert.equal(r.complete, true);
  assert.deepEqual(r.cards.map((c) => c.id), ['c2']);
});

await test('a card moved to another board is left out', async () => {
  const f = fake({ actions: [act(1, 'c1')], cards: { c1: { id: 'c1', idBoard: 'other' } } });
  assert.deepEqual((await fetchChangedCards(BOARD, SINCE, { get: f.get })).cards, []);
});

await test('any other card error = not complete, so the caller does a full pull', async () => {
  const f = fake({ actions: [act(1, 'c1')], cards: { c1: Object.assign(new Error('boom'), { code: 'TRELLO_ERROR' }) } });
  assert.equal((await fetchChangedCards(BOARD, SINCE, { get: f.get })).complete, false);
});

await test('pages through more than 1000 actions', async () => {
  const actions = Array.from({ length: 1500 }, (_, i) => act(i, `c${i % 3}`));
  const f = fake({ actions, cards: { c0: { id: 'c0', idBoard: BOARD }, c1: { id: 'c1', idBoard: BOARD }, c2: { id: 'c2', idBoard: BOARD } } });
  const r = await fetchChangedCards(BOARD, SINCE, { get: f.get });
  assert.equal(r.complete, true);
  assert.equal(r.cards.length, 3);
  assert.equal(f.calls.filter((c) => c.path.endsWith('/actions')).length, 2);
});

await test('too many changes (more pages than allowed) = not complete', async () => {
  const actions = Array.from({ length: 5000 }, (_, i) => act(i, `c${i}`));
  const f = fake({ actions });
  const r = await fetchChangedCards(BOARD, SINCE, { get: f.get, maxPages: 2 });
  assert.deepEqual(r, { cards: [], complete: false });
});

await test('webhook token: stable per project, different per project, not guessable from the id', async () => {
  process.env.JWT_SECRET = 'test-secret-test-secret-test-secret!';
  const a = webhookToken('6b0ff9b244f828c907d79d8a');
  assert.equal(a, webhookToken('6b0ff9b244f828c907d79d8a'));
  assert.notEqual(a, webhookToken('6b0ff9b244f828c907d79d8b'));
  assert.match(a, /^[a-f0-9]{40}$/);
  assert.ok(!a.includes('6b0ff9b244f828c907d79d8a'));
});

console.log(`\n${passed} passed`);
process.exit(0);
