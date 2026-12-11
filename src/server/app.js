import mongoose from 'mongoose';
import { Router, Res } from './router.js';
import { connectDb } from './db.js';
import { auth, users } from './routes/auth.js';
import { projects } from './routes/projects.js';
import { tasks } from './routes/tasks.js';
import { timer, timeEntries } from './routes/time.js';
import { dashboard, reports, notifications, auditLog } from './routes/insights.js';
import { trello } from './routes/trello.js';
import { trelloWebhook } from './routes/trelloWebhook.js';
import { reminders } from './routes/reminders.js';
import { backups, backupCron } from './routes/backups.js';
import { COMPANY_TZ } from './util.js';

const root = Router();
root.use('/auth', auth);
root.use('/users', users);
root.use('/projects', projects);
root.use('/tasks', tasks);
root.use('/timer', timer);
root.use('/time-entries', timeEntries);
root.use('/dashboard', dashboard);
root.use('/reports', reports);
root.use('/notifications', notifications);
root.use('/audit', auditLog);
root.use('/trello', trello);
root.use('/trello-webhook', trelloWebhook); // called by Trello itself: no login, protected by the secret in its address
root.use('/reminders', reminders);
root.use('/backups', backups);
root.use('/cron', backupCron);

function errorResponse(res, err) {
  if (err.name === 'ValidationError') return res.status(400).json({ error: Object.values(err.errors)[0].message });
  if (err.name === 'CastError') return res.status(400).json({ error: 'Invalid identifier supplied' });
  const status = err.status || 500;
  if (status >= 500) console.error(err);
  return res.status(status).json({ error: status >= 500 ? 'Something went wrong on the server' : err.message, code: err.code });
}

const HEALTH_DB_TIMEOUT_MS = 5000;

/**
 * GET /api/health: no login needed, read-only (it only pings MongoDB, nothing is written or changed).
 * 200 when the server and the database are fine, 503 when not, so uptime monitors and the host's health check can act on it.
 * It runs before the normal start-up checks so a broken database or setting shows here as a clear answer instead of a plain 500.
 * Never includes secrets or raw error text (a MongoDB error can contain the host name).
 */
async function health(res) {
  const config = {
    mongodbUri: !!process.env.MONGODB_URI,
    jwtSecret: process.env.NODE_ENV !== 'production' || (process.env.JWT_SECRET || '').length >= 32,
  };
  const database = { status: 'down', latencyMs: null };
  if (config.mongodbUri) {
    const t0 = Date.now();
    let timer;
    const probe = connectDb().then(() => mongoose.connection.db.admin().ping());
    probe.catch(() => {}); // if the timeout wins, a later failure here must not become an unhandled rejection (that can stop Node)
    try {
      await Promise.race([
        probe,
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), HEALTH_DB_TIMEOUT_MS); }),
      ]);
      database.status = 'up';
      database.latencyMs = Date.now() - t0;
    } catch (e) {
      database.error = e.message === 'timeout' ? `no answer within ${HEALTH_DB_TIMEOUT_MS / 1000}s` : 'cannot reach the database';
    } finally { clearTimeout(timer); }
  } else database.error = 'MONGODB_URI is not set';

  const ok = database.status === 'up' && config.mongodbUri && config.jwtSecret;
  const commit = process.env.RENDER_GIT_COMMIT || process.env.VERCEL_GIT_COMMIT_SHA || null;
  return res.status(ok ? 200 : 503).setHeader('Cache-Control', 'no-store').json({
    status: ok ? 'ok' : 'error',
    ok, // kept from the earlier version of this endpoint
    db: database.status === 'up', // kept from the earlier version of this endpoint
    tz: COMPANY_TZ,
    time: new Date().toISOString(),
    uptimeSeconds: Math.round(process.uptime()),
    env: process.env.NODE_ENV || 'development',
    commit: commit ? commit.slice(0, 7) : null,
    checks: { database, config },
  });
}

/** Next.js route-handler entry: Request -> Response. */
export async function handle(request) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api/, '') || '/';
  const res = new Res();
  const req = {
    method: request.method,
    path,
    headers: Object.fromEntries(request.headers),
    query: Object.fromEntries(url.searchParams),
    params: {},
    body: {},
  };
  try {
    if (path.replace(/\/+$/, '') === '/health' && ['GET', 'HEAD'].includes(request.method)) return (await health(res)).toResponse();
    if (!['GET', 'HEAD'].includes(request.method)) {
      if ((request.headers.get('content-type') || '').startsWith('multipart/form-data')) {
        req.formData = await request.formData(); // file uploads: kept as-is, never JSON-parsed
      } else {
        const text = await request.text();
        if (text) {
          try { req.body = JSON.parse(text); } catch { return res.status(400).json({ error: 'Request body must be valid JSON' }).toResponse(); }
        }
      }
    }
    if (process.env.NODE_ENV === 'production' && (process.env.JWT_SECRET || '').length < 32) {
      console.error('JWT_SECRET must be set to a random string of at least 32 characters in production.');
      return res.status(500).json({ error: 'Server is not configured correctly' }).toResponse();
    }
    await connectDb();
    if (!(await root.handle(req, res, path))) res.status(404).json({ error: 'Endpoint not found' });
  } catch (err) {
    errorResponse(res, err);
  }
  return res.toResponse();
}
