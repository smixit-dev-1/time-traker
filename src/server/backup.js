// Daily database backup: dump every collection to one gzip-compressed EJSON file, upload it to Google Drive,
// and record the run in BackupLog. Same export shape as scripts/db-export.mjs, just zipped into a single file
// instead of a folder (so it can go straight to Drive without touching disk).
import mongoose from 'mongoose';
import zlib from 'node:zlib';
import { EJSON } from 'bson';
import { connectDb } from './db.js';
import { BackupLog } from './models/index.js';
import { uploadBackup, driveConfigured } from './googleDrive.js';
import { todayStr, audit, bad, COMPANY_TZ } from './util.js';

const SKIP = new Set(['backuplogs']); // never back up our own backup log: not meaningful to restore, and keeps it from growing the dump

// Off unless explicitly turned on. Set ENABLE_DB_BACKUP=true only on the production deployment's env vars — staging
// (and any other non-production copy) stays silent by default, so a staging database is never backed up by mistake.
export const backupsEnabled = () => process.env.ENABLE_DB_BACKUP === 'true';

async function dumpDatabase() {
  await connectDb();
  const db = mongoose.connection.db;
  const dump = { exportedAt: new Date().toISOString(), database: db.databaseName, collections: {} };
  const counts = {};
  for (const c of await db.listCollections({}, { nameOnly: true }).toArray()) {
    if (c.name.startsWith('system.') || SKIP.has(c.name.toLowerCase())) continue;
    const docs = await db.collection(c.name).find({}).toArray();
    dump.collections[c.name] = docs;
    counts[c.name] = docs.length;
  }
  return { dump, counts };
}

/** Runs one backup now: dump -> gzip -> upload to Drive (if configured) -> log the result. Throws on failure, after logging it. */
export async function runBackup({ trigger = 'scheduled', user = null } = {}) {
  if (!backupsEnabled()) throw bad('Backups are disabled in this environment (set ENABLE_DB_BACKUP=true to enable them here).', 'BACKUPS_DISABLED');
  const date = todayStr();
  try {
    const { dump, counts } = await dumpDatabase();
    const gz = zlib.gzipSync(Buffer.from(EJSON.stringify(dump, { relaxed: false }), 'utf8'));
    const fileName = `chronos-backup-${date}.json.gz`;
    const uploaded = driveConfigured() ? await uploadBackup(fileName, gz) : null;
    await BackupLog.create({
      date, status: 'success', trigger, fileName, fileId: uploaded?.id || null, bytes: gz.length,
      collections: counts, triggeredBy: user?._id || null,
    });
    if (user) await audit(user, 'backup.run', 'Backup', { _id: uploaded?.id || fileName }, `Ran a database backup (${trigger}): ${fileName}`, {});
    return { ok: true, fileName, fileId: uploaded?.id || null, bytes: gz.length, uploadedToDrive: !!uploaded, collections: counts };
  } catch (e) {
    await BackupLog.create({ date, status: 'error', trigger, error: String(e.message).slice(0, 500), triggeredBy: user?._id || null }).catch(() => {});
    throw e;
  }
}

const BACKUP_HOUR = Math.min(23, Math.max(0, Number(process.env.BACKUP_HOUR ?? 1))); // company-tz hour the daily backup runs; default 1am
const CHECK_EVERY_MS = 30 * 60 * 1000;

/**
 * Starts the in-process daily backup scheduler (checks every 30 min; runs once a day, once BACKUP_HOUR has passed,
 * if today's backup has not already succeeded). Only fires while this Node process stays running — on serverless
 * hosting (e.g. Vercel) nothing keeps a process alive between requests, so trigger backups from `POST /api/backups/run`
 * on an external schedule (e.g. Vercel Cron) instead.
 */
export function scheduleBackups() {
  if (!backupsEnabled()) { console.log('[backup] disabled in this environment (ENABLE_DB_BACKUP is not "true")'); return; }
  if (globalThis.__chronosBackupScheduler) return; // hot-reload / re-entry safe: only one timer per process
  globalThis.__chronosBackupScheduler = true;
  const check = async () => {
    try {
      const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: COMPANY_TZ, hour: '2-digit', hour12: false }).format(new Date()));
      if (hour < BACKUP_HOUR) return;
      const date = todayStr();
      if (await BackupLog.exists({ date, status: 'success' })) return;
      console.log('[backup] running scheduled daily backup…');
      const r = await runBackup({ trigger: 'scheduled' });
      console.log(`[backup] done: ${r.fileName} (${r.bytes} bytes)${r.uploadedToDrive ? ', uploaded to Drive' : ', Drive upload skipped (not configured)'}`);
    } catch (e) {
      console.error('[backup] scheduled run failed:', e.message);
    }
  };
  check(); // also check right at startup, in case BACKUP_HOUR already passed today before the server was running
  setInterval(check, CHECK_EVERY_MS);
}
