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

/**
 * Runs one backup now: dump -> gzip -> upload to Drive (if configured) -> log the result. Throws on failure, after logging it.
 * A 'scheduled' run first atomically claims today's date (via the BackupLog unique index) before doing any work, so
 * if more than one server instance decides to run the daily backup around the same moment — normal on serverless
 * hosting, where several concurrent/cold-started instances can each run their own copy of the scheduler — only the
 * first one actually runs; the rest see their claim rejected and return immediately instead of all uploading.
 * A 'manual' run (the Settings "Back up now" button) is never deduplicated — it always runs when asked.
 */
export async function runBackup({ trigger = 'scheduled', user = null } = {}) {
  if (!backupsEnabled()) throw bad('Backups are disabled in this environment (set ENABLE_DB_BACKUP=true to enable them here).', 'BACKUPS_DISABLED');
  const date = todayStr();
  let claim = null;
  if (trigger === 'scheduled') {
    try {
      claim = await BackupLog.create({ date, trigger, status: 'running' });
    } catch (e) {
      if (e.code === 11000) return { ok: false, skipped: true, reason: 'Another instance already ran (or is running) today\'s scheduled backup.' };
      throw e;
    }
  }
  try {
    const { dump, counts } = await dumpDatabase();
    const gz = zlib.gzipSync(Buffer.from(EJSON.stringify(dump, { relaxed: false }), 'utf8'));
    const fileName = `chronos-backup-${date}.json.gz`;
    const uploaded = driveConfigured() ? await uploadBackup(fileName, gz) : null;
    const fields = { status: 'success', fileName, fileId: uploaded?.id || null, bytes: gz.length, collections: counts };
    if (claim) await BackupLog.updateOne({ _id: claim._id }, { $set: fields });
    else await BackupLog.create({ date, trigger, triggeredBy: user?._id || null, ...fields });
    if (user) await audit(user, 'backup.run', 'Backup', { _id: uploaded?.id || fileName }, `Ran a database backup (${trigger}): ${fileName}`, {});
    return { ok: true, fileName, fileId: uploaded?.id || null, bytes: gz.length, uploadedToDrive: !!uploaded, collections: counts };
  } catch (e) {
    const fields = { status: 'error', error: String(e.message).slice(0, 500) };
    if (claim) await BackupLog.updateOne({ _id: claim._id }, { $set: fields }).catch(() => {});
    else await BackupLog.create({ date, trigger, triggeredBy: user?._id || null, ...fields }).catch(() => {});
    throw e;
  }
}

const BACKUP_HOUR = Math.min(23, Math.max(0, Number(process.env.BACKUP_HOUR ?? 1))); // company-tz hour the daily backup runs; default 1am
const CHECK_EVERY_MS = 30 * 60 * 1000;

/**
 * Starts the in-process daily backup scheduler (checks every 30 min; runs once a day, once BACKUP_HOUR has passed).
 * Only fires while this Node process stays running continuously — so it's a no-op on Vercel (and any other
 * serverless host, detected via the VERCEL env var Vercel sets automatically): there, nothing stays running between
 * requests, so "once a day" really means "whenever the next request happens to cold-start a container after
 * BACKUP_HOUR" — unpredictable, and every such cold start independently re-attempts it. Use a real Vercel Cron Job
 * calling `POST /api/backups/run` once a day instead (the atomic claim in runBackup() still protects against
 * duplicate scheduled runs even then, but Cron is what makes the timing actually reliable).
 */
export function scheduleBackups() {
  if (!backupsEnabled()) { console.log('[backup] disabled in this environment (ENABLE_DB_BACKUP is not "true")'); return; }
  if (process.env.VERCEL) { console.log('[backup] skipping the in-process scheduler on Vercel — set up a Vercel Cron Job calling POST /api/backups/run instead (see README)'); return; }
  if (globalThis.__chronosBackupScheduler) return; // hot-reload / re-entry safe: only one timer per process
  globalThis.__chronosBackupScheduler = true;
  const check = async () => {
    try {
      const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: COMPANY_TZ, hour: '2-digit', hour12: false }).format(new Date()));
      if (hour < BACKUP_HOUR) return;
      console.log('[backup] running scheduled daily backup…');
      const r = await runBackup({ trigger: 'scheduled' });
      if (r.skipped) { console.log(`[backup] skipped: ${r.reason}`); return; }
      console.log(`[backup] done: ${r.fileName} (${r.bytes} bytes)${r.uploadedToDrive ? ', uploaded to Drive' : ', Drive upload skipped (not configured)'}`);
    } catch (e) {
      console.error('[backup] scheduled run failed:', e.message);
    }
  };
  check(); // also check right at startup, in case BACKUP_HOUR already passed today before the server was running
  setInterval(check, CHECK_EVERY_MS);
}
