// "Live updates": a Trello webhook that calls this server when a board changes, so the change shows up right away.
// The webhook only TRIGGERS the normal changes-only pull (trelloSync.js); it carries no data we trust. If a call is ever missed,
// nothing is lost: the next pull continues from where the last successful one started.
// It is opt-in per project. The only things this file ever creates or removes in Trello are this app's own webhook for a board.
import crypto from 'node:crypto';
import { Project } from './models/index.js';
import { bad } from './util.js';
import { tGet, tPost, tDel, withProjectTrello } from './trello.js';
import { encSecrets } from './trelloAccounts.js';

/** The secret part of a project's webhook address. Derived, not stored, so it never travels to the browser with the project. */
const tokenFor = (secret, projectId) => crypto.createHmac('sha256', String(secret)).update(`trello-webhook:${projectId}`).digest('hex').slice(0, 40);
export const webhookToken = (projectId) => tokenFor(encSecrets()[0], projectId);
/** Every address token that is still valid (webhooks made before a key change keep working). */
export const webhookTokens = (projectId) => encSecrets().map((s) => tokenFor(s, projectId));

const PRIVATE_HOST = /^https?:\/\/(localhost|127\.|0\.0\.0\.0|\[::1\]|10\.|192\.168\.)/i;

const callbackFor = (base, projectId) => `${String(base || '').replace(/\/+$/, '')}/api/trello-webhook/${projectId}/${webhookToken(projectId)}`;

/** Turns live updates on for a project (creates this app's webhook on its board). `base` = the public https address of this app. */
export async function enableLive(project, base) {
  if (!/^https:\/\//i.test(String(base || '')) || PRIVATE_HOST.test(base)) {
    throw bad('Live updates need the app to be reachable on a public https address. Turn them on from the production site.');
  }
  const t = project.trello;
  const callbackURL = callbackFor(base, project._id);
  if (t.webhookId) {
    try {
      const w = await withProjectTrello(project, () => tGet(`/webhooks/${t.webhookId}`));
      if (w?.active !== false && w?.callbackURL === callbackURL) return { already: true };
    } catch { /* it is gone or unreadable: make a fresh one below */ }
    await withProjectTrello(project, () => tDel(`/webhooks/${t.webhookId}`)).catch(() => {}); // our own old webhook (e.g. the app moved to a new address)
  }
  const made = await withProjectTrello(project, () => tPost('/webhooks', { callbackURL, idModel: t.boardId, description: 'Chronos live updates' }));
  await Project.updateOne({ _id: project._id }, { $set: { 'trello.webhookId': made.id } });
  return { already: false };
}

/**
 * Best-effort removal of this app's own webhook (used when a workspace is disconnected from Trello).
 * Returns null when there was none, true when it is gone, false when it could not be removed (e.g. the account was already removed).
 */
export async function removeWebhookQuietly(project) {
  const id = project.trello?.webhookId;
  if (!id) return null;
  try { await withProjectTrello(project, () => tDel(`/webhooks/${id}`)); return true; } catch (e) { return e.code === 'TRELLO_NOT_FOUND'; }
}

/** Turns live updates off: removes this app's webhook only. */
export async function disableLive(project) {
  const id = project.trello?.webhookId;
  if (id) {
    try { await withProjectTrello(project, () => tDel(`/webhooks/${id}`)); } catch (e) { if (e.code !== 'TRELLO_NOT_FOUND') throw e; } // already gone is fine
  }
  await Project.updateOne({ _id: project._id }, { $unset: { 'trello.webhookId': '' } });
}
