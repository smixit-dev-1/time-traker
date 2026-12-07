import { Router } from '../router.js';
import { authenticate, requireRole } from '../util.js';
import { BackupLog } from '../models/index.js';
import { runBackup, backupsEnabled } from '../backup.js';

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
