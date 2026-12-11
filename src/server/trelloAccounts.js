// Trello accounts connected from the admin panel: encrypted storage and credential lookup.
// Trello credentials live only in the database (Workspaces -> Trello accounts). Nothing is read from .env any more.
import crypto from 'node:crypto';
import { TrelloAccount } from './models/index.js';

export const ENV_ACCOUNT = 'env';

/**
 * Every secret that may have sealed saved credentials, main one first: TRELLO_ENC_KEY, then JWT_SECRET (what the app used before
 * TRELLO_ENC_KEY existed), then TRELLO_ENC_KEY_OLD (comma separated, for a rotation). New data is always sealed with the first one; opening
 * tries them all, so adding or changing TRELLO_ENC_KEY never makes the accounts that are already saved unreadable.
 */
export const encSecrets = () => [...new Set([process.env.TRELLO_ENC_KEY, process.env.JWT_SECRET, ...String(process.env.TRELLO_ENC_KEY_OLD || '').split(','), 'chronos-dev-secret']
  .map((x) => String(x || '').trim()).filter(Boolean))];
const keyOf = (s) => crypto.createHash('sha256').update(String(s)).digest();

/** AES-256-GCM: "iv.tag.data" (base64). */
export function seal(text) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', keyOf(encSecrets()[0]), iv);
  const data = Buffer.concat([c.update(String(text), 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), data].map((b) => b.toString('base64')).join('.');
}
export function unseal(sealed) {
  const [iv, tag, data] = String(sealed).split('.').map((x) => Buffer.from(x, 'base64'));
  let last;
  for (const s of encSecrets()) {
    try {
      const d = crypto.createDecipheriv('aes-256-gcm', keyOf(s), iv);
      d.setAuthTag(tag);
      return Buffer.concat([d.update(data), d.final()]).toString('utf8');
    } catch (e) { last = e; } // wrong key: try the next one
  }
  throw last;
}

export const envCreds = () => null; // kept so callers stay simple: there is no .env account any more
export const envConfigured = () => false;

const cache = new Map(); // accountId -> { creds, at }
const TTL = 60 * 1000;
export const forgetCreds = (id) => (id ? cache.delete(String(id)) : cache.clear());

/** Decrypted { key, token } of a connected account, or null when it does not exist / is switched off. */
export async function credsOfAccount(accountId) {
  const id = String(accountId);
  const hit = cache.get(id);
  if (hit && Date.now() - hit.at < TTL) return hit.creds;
  const a = await TrelloAccount.findById(id).select('+key +token active');
  let creds = null;
  let reason = null;
  if (!a) reason = 'not-found';
  else if (!a.active) reason = 'inactive';
  else if (!a.key || !a.token) reason = 'empty-credentials';
  else {
    try { creds = { key: unseal(a.key), token: unseal(a.token) }; } catch { reason = 'decrypt-failed'; }
  }
  if (reason) console.error(`[trello] account ${id} unusable: ${reason}`);
  cache.set(id, { creds, reason, at: Date.now() });
  return creds;
}

/** Why credsOfAccount returned null for this account (from the cache it just filled), or null. */
export const credsFailureReason = (accountId) => cache.get(String(accountId))?.reason || null;

/** Every credential set the server can use (the .env one first), for things that are not tied to one project. */
export async function allCreds() {
  const out = [];
  const e = envCreds();
  if (e) out.push({ id: ENV_ACCOUNT, ...e });
  for (const a of await TrelloAccount.find({ active: true }).select('+key +token')) {
    try { out.push({ id: String(a._id), key: unseal(a.key), token: unseal(a.token) }); } catch { /* skip an unreadable account */ }
  }
  return out;
}

/** Is at least one Trello account usable (the .env one or a connected one)? */
export async function anyTrelloConfigured() {
  return envConfigured() || !!(await TrelloAccount.exists({ active: true }));
}
