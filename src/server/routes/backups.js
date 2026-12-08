import { Router } from '../router.js';
import { authenticate, requireRole, HttpError } from '../util.js';
import { BackupLog } from '../models/index.js';
import { runBackup, backupsEnabled } from '../backup.js';

// Vercel Cron target — no user session (Cron can't supply one). Not mounted under `backups` below, since that
// router requires a logged-in owner for everything; this one checks CRON_SECRET instead. Vercel automatically
// sends `Authorization: Bearer <CRON_SECRET>` on every Cron-triggered request once that env var is set — see
// https://vercel.com/docs/cron-jobs/manage-cron-jobs#securing-cron-jobs. Point a daily Cron Job at GET /api/cron/backup.
export const backupCron = Router();
backupCron.get('/backup', async (req, res) => {
  const secret = process.env.CRON_SECRET;
  if (!secret) throw new HttpError(500, 'CRON_SECRET is not set — refusing an unauthenticated backup trigger.');
  if (req.headers.authorization !== `Bearer ${secret}`) throw new HttpError(401, 'Unauthorized');
  res.json(await runBackup({ trigger: 'scheduled' }));
});

export const backups = Router();
backups.use(authenticate);

// Recent backup runs (scheduled and manual), newest first, plus whether this environment even allows them
// (ENABLE_DB_BACKUP — off by default, so a staging deployment is never backed up by mistake). Owner only.
backups.get('/', requireRole('owner'), async (req, res) => {
  const logs = await BackupLog.find({}).populate('triggeredBy', 'name color').sort({ createdAt: -1 }).limit(60);
  res.json({ enabled: backupsEnabled(), logs });
});

// Run one now, outside the daily schedule (e.g. before a risky change, or to verify Drive upload is working).
backups.post('/run', requireRole('owner'), async (req, res) => {
  res.status(201).json(await runBackup({ trigger: 'manual', user: req.user }));
});
