// Where Trello calls us when a board with live updates changes. No login (Trello cannot log in): the address itself carries a secret
// token that only this server can make. We answer right away and then run the normal changes-only pull.
import crypto from 'node:crypto';
import { after } from 'next/server.js'; // with .js: also loads outside the Next.js bundler (plain Node scripts / tests)
import { Router } from '../router.js';
import { Project } from '../models/index.js';
import { pullBoard, jobIsLive } from '../trelloSync.js';
import { webhookTokens } from '../trelloLive.js';

export const trelloWebhook = Router();

// Trello checks the address with a HEAD request when a webhook is created.
trelloWebhook.use((req, res, next) => {
  if (req.method === 'HEAD') { res.status(200).send(''); return; }
  next();
});

const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

const RETRY_MS = [3000, 10000, 30000]; // a pull already running (busy): try again shortly, it will pick our change up
const active = new Map(); // projectId -> { again } — a burst of calls for one board becomes one pull plus at most one more

async function pullWithRetry(projectId, base) {
  for (let i = 0; i <= RETRY_MS.length; i += 1) {
    const project = await Project.findById(projectId);
    if (!project?.trello?.webhookId && !jobIsLive(project?.trello?.syncJob)) return; // live updates were switched off meanwhile (and no half-done sync to finish)
    const r = await pullBoard(project, { auto: true, force: true, base });
    if (r?.skipped !== 'busy') return;
    if (i < RETRY_MS.length) await new Promise((resolve) => setTimeout(resolve, RETRY_MS[i]));
  }
}

function refresh(projectId, base) {
  const running = active.get(projectId);
  if (running) { running.again = true; return Promise.resolve(); }
  const state = { again: false };
  active.set(projectId, state);
  return (async () => {
    try {
      do { state.again = false; await pullWithRetry(projectId, base); } while (state.again);
    } catch (e) {
      console.error('Trello live refresh failed:', e.message); // pullBoard has already written the failure to Sync history
    } finally { active.delete(projectId); }
  })();
}

trelloWebhook.post('/:projectId/:token', async (req, res) => {
  const { projectId, token } = req.params;
  if (!/^[a-f0-9]{24}$/i.test(projectId) || !webhookTokens(projectId).some((t) => same(token, t))) { res.status(404).json({ error: 'Not found' }); return; }
  const project = await Project.findById(projectId).select('trello.webhookId trello.syncJob');
  res.status(200).json({ ok: true });
  // Also the way a big sync hands over to its next pass (see trelloSync.js continueInBackground): same secret address, no login.
  if (!project?.trello?.webhookId && !jobIsLive(project?.trello?.syncJob)) return; // live updates are off and nothing half-done: ignore
  const proto = String(req.headers['x-forwarded-proto'] || 'https').split(',')[0];
  const base = process.env.PUBLIC_URL || `${proto}://${String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0]}`;
  const work = () => refresh(projectId, base);
  try { after(work); } catch { work(); } // after() keeps the work alive on hosts that stop once the reply is sent; elsewhere it just runs
});
