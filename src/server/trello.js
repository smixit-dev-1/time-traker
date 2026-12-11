// Thin client for the Trello REST API (https://developer.atlassian.com/cloud/trello/rest/).
// Credentials come from the server environment only and are sent in a header, never in URLs or logs.
import { AsyncLocalStorage } from 'node:async_hooks';
import { HttpError, bad } from './util.js';
import { envCreds, credsOfAccount, credsFailureReason } from './trelloAccounts.js';

const BASE = 'https://api.trello.com/1';

// Which Trello account a call uses. Code that works on one project runs inside withProjectTrello(project, ...), which
// switches to that project's connected account; everything else (and every project without an account) uses .env, as before.
const scope = new AsyncLocalStorage();
const activeCreds = () => scope.getStore() || envCreds();
const authHeader = () => { const c = activeCreds(); return `OAuth oauth_consumer_key="${c.key}", oauth_token="${c.token}"`; };

export const trelloConfigured = () => !!activeCreds();

/** Runs fn with the credentials of a connected Trello account. No accountId = the default (.env) account. */
export async function withTrelloAccount(accountId, fn) {
  if (!accountId) return scope.run(null, fn);
  const creds = await credsOfAccount(accountId);
  if (!creds) {
    const why = credsFailureReason(accountId);
    throw new HttpError(400, why === 'decrypt-failed'
      ? 'The saved Trello key and token of this account cannot be read (the server secret changed). Open Workspaces → Trello accounts → Edit and enter them again. (reason: decrypt-failed)'
      : `The Trello account of this project was removed or switched off. Ask the admin to reconnect it.${why ? ` (reason: ${why})` : ''}`, 'TRELLO_ACCOUNT_MISSING');
  }
  return scope.run(creds, fn);
}
/** Runs fn as the Trello account the project's board belongs to. */
export const withProjectTrello = (project, fn) => withTrelloAccount(project?.trello?.accountId, fn);
/** Runs fn with explicit { key, token } credentials (used to test a new account before it is saved). */
export const withCreds = (creds, fn) => scope.run(creds, fn);

// Trello allows about 100 requests / 10 s per token. A big sync reads one card's history per request, several at once, which went over that
// limit (429 answers, slow retries, histories silently skipped). Every request now takes its turn: at most ~8 a second per token.
const nextSlot = new Map(); // token -> earliest time the next request may start
const GAP_MS = 115;
async function throttle() {
  const id = String(activeCreds()?.token || 'env');
  const now = Date.now();
  const at = Math.max(now, nextSlot.get(id) || 0);
  nextSlot.set(id, at + GAP_MS);
  if (at > now) await new Promise((r) => setTimeout(r, at - now));
}

async function call(method, path, { params, body } = {}, attempt = 0) {
  if (!trelloConfigured())
    throw new HttpError(400, 'Trello is not configured. Connect a Trello account under Workspaces.', 'TRELLO_NOT_CONFIGURED');
  const url = new URL(BASE + path);
  for (const [k, v] of Object.entries(params || {})) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
  let res;
  await throttle();
  try {
    res = await fetch(url, {
      method,
      headers: {
        Authorization: authHeader(),
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(25000),
    });
  } catch {
    throw new HttpError(502, 'Could not reach Trello. Check the internet connection and try again.', 'TRELLO_UNREACHABLE');
  }
  if (res.status === 429 && attempt < 2) {
    // Trello rate limit (about 100 requests / 10 s per token): wait and retry
    await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
    return call(method, path, { params, body }, attempt + 1);
  }
  const text = await res.text();
  if (!res.ok) {
    if (res.status === 401) throw new HttpError(400, 'Trello refused access. The token cannot see this board (or it was revoked).', 'TRELLO_FORBIDDEN');
    if (res.status === 404) throw new HttpError(400, 'Trello could not find that board or card.', 'TRELLO_NOT_FOUND');
    throw new HttpError(502, `Trello error ${res.status}: ${text.slice(0, 120)}`, 'TRELLO_ERROR');
  }
  return text ? JSON.parse(text) : null;
}

export const tGet = (path, params) => call('GET', path, { params });
export const tPut = (path, body, params) => call('PUT', path, { body, params });
export const tPost = (path, body, params) => call('POST', path, { body, params });
export const tDel = (path, params) => call('DELETE', path, { params });

/** Posts a native comment on a Trello card (shows up as a real Trello comment, author = our connected account). */
export const tAddComment = (cardId, text) => call('POST', `/cards/${cardId}/actions/comments`, { body: { text } });

/** Fetches a Trello-hosted file (card attachments, comment image previews) with the server's OAuth credentials. Raw bytes, not JSON. */
export async function tFetchFile(url) {
  const host = (() => { try { return new URL(url).hostname; } catch { return ''; } })();
  if (!/(^|\.)trello\.com$/i.test(host)) throw new HttpError(400, 'Not a Trello URL', 'TRELLO_BAD_URL');
  if (!trelloConfigured()) throw new HttpError(400, 'Trello is not configured. Connect a Trello account under Workspaces.', 'TRELLO_NOT_CONFIGURED');
  let res;
  try {
    res = await fetch(url, {
      headers: { Authorization: authHeader() },
      signal: AbortSignal.timeout(25000),
    });
  } catch {
    throw new HttpError(502, 'Could not reach Trello.', 'TRELLO_UNREACHABLE');
  }
  if (!res.ok) throw new HttpError(res.status === 404 ? 404 : 502, 'Trello could not serve that file.', 'TRELLO_ERROR');
  return res; // caller streams body + reads content-type
}

/** Uploads a file to a Trello card as an attachment. `file` is a Web File/Blob (e.g. from req.formData()). */
export async function tUploadAttachment(cardId, file) {
  if (!trelloConfigured()) throw new HttpError(400, 'Trello is not configured. Connect a Trello account under Workspaces.', 'TRELLO_NOT_CONFIGURED');
  const form = new FormData();
  form.append('file', file, file.name || 'attachment');
  let res;
  try {
    res = await fetch(`${BASE}/cards/${cardId}/attachments`, {
      method: 'POST',
      headers: { Authorization: authHeader() },
      body: form,
      signal: AbortSignal.timeout(60000),
    });
  } catch {
    throw new HttpError(502, 'Could not reach Trello. Check the internet connection and try again.', 'TRELLO_UNREACHABLE');
  }
  const text = await res.text();
  if (!res.ok) throw new HttpError(502, `Trello rejected the upload (${res.status}): ${text.slice(0, 160)}`, 'TRELLO_ERROR');
  return text ? JSON.parse(text) : null;
}

/** Accepts a board URL (https://trello.com/b/AbCd1234/name), the 8-character short link or the 24-character id. */
export function parseBoardRef(input = '') {
  const s = String(input).trim();
  const m = s.match(/trello\.com\/b\/([A-Za-z0-9]+)/i);
  const ref = m ? m[1] : s;
  if (!/^[A-Za-z0-9]{8}$/.test(ref) && !/^[a-f0-9]{24}$/i.test(ref)) throw bad('Enter a Trello board link such as https://trello.com/b/AbCd1234/my-board');
  return ref;
}

const CARD_FIELDS = 'name,desc,due,dueComplete,closed,idList,idLabels,labels,idMembers,shortUrl,dateLastActivity,pos,idShort';

/** All cards of a board (paged, newest first), with their checklists. */
/** Only the ids of the open cards of a board (a very light read): used to check that a changes-only sync has not missed a card. */
export async function fetchOpenCardIds(boardId) {
  const out = [];
  let before;
  for (let page = 0; page < 50; page += 1) {
    const batch = await tGet(`/boards/${boardId}/cards/open`, { fields: 'id', limit: 1000, before });
    out.push(...batch.map((c) => c.id));
    if (batch.length < 1000) break;
    before = batch.map((c) => c.id).sort()[0];
  }
  return out;
}

export async function fetchAllCards(boardId, { includeClosed = true } = {}) {
  const out = [];
  let before;
  for (let page = 0; page < 50; page += 1) {
    const batch = await tGet(`/boards/${boardId}/cards/${includeClosed ? 'all' : 'open'}`, {
      fields: CARD_FIELDS, checklists: 'all', checklist_fields: 'name',
      attachments: 'true', attachment_fields: 'name,url,previews,date,bytes,mimeType',
      limit: 1000, before,
    });
    out.push(...batch);
    if (batch.length < 1000) break;
    before = batch.map((c) => c.id).sort()[0]; // card ids start with their creation time: continue with older cards
  }
  return out;
}

/**
 * Only the cards that changed on a board since `since`: reads the board's recent actions (read-only), collects the cards they touched
 * and loads just those cards. Far fewer requests than fetchAllCards on a big board.
 * Returns { cards, complete }. complete = false means "too many changes to be sure" (or a card could not be read): the caller
 * must do a full pull instead. `get` is only injectable so the logic can be tested without Trello.
 */
export async function fetchChangedCards(boardId, since, { get = tGet, maxPages = 5, concurrency = 6 } = {}) {
  const ids = new Set();
  let before;
  let complete = false;
  for (let page = 0; page < maxPages; page += 1) {
    const actions = await get(`/boards/${boardId}/actions`, { filter: 'all', fields: 'type,date,data', limit: 1000, since: since.toISOString(), before });
    for (const a of actions) if (a?.data?.card?.id) ids.add(a.data.card.id);
    if (actions.length < 1000) { complete = true; break; }
    before = actions[actions.length - 1].id; // Trello returns newest first: continue with older ones
  }
  if (!complete) return { cards: [], complete: false };

  const list = [...ids];
  const cards = [];
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (next < list.length && !failed) {
      const id = list[next++];
      try {
        const card = await get(`/cards/${id}`, {
          fields: `${CARD_FIELDS},idBoard`, checklists: 'all', checklist_fields: 'name',
          attachments: 'true', attachment_fields: 'name,url,previews,date,bytes,mimeType',
        });
        if (card && card.idBoard === boardId) cards.push(card); // a card moved to another board is not ours any more
      } catch (e) {
        if (e.code !== 'TRELLO_NOT_FOUND') failed = true; // deleted card: nothing to read. Anything else: be safe, ask for a full pull
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, list.length) }, worker));
  return { cards, complete: !failed };
}

/** Creates a new list on a Trello board, appended at the end. */
export const tCreateList = (boardId, name) => tPost('/lists', { idBoard: boardId, name, pos: 'bottom' });

export const BOARD_PARAMS = {
  fields: 'name,url,closed,shortLink',
  lists: 'open', list_fields: 'name',
  labels: 'all', label_fields: 'name,color', label_limit: 1000,
  members: 'all', member_fields: 'fullName,username',
};
