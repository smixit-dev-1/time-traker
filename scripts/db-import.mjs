// Imports a folder made by scripts/db-export.mjs into the database in MONGODB_URI (.env).
// Usage: node scripts/db-import.mjs <folder> [--drop]
//   Without --drop it refuses to touch a collection that already has data.
//   With --drop each collection in the dump is replaced.
// Start the app once afterwards: it creates the indexes by itself.
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import mongoose from 'mongoose';
import { EJSON } from 'bson';

const args = process.argv.slice(2);
const drop = args.includes('--drop');
const dir = path.resolve(args.find((a) => !a.startsWith('--')) || '');
if (!args.find((a) => !a.startsWith('--')) || !fs.existsSync(dir)) {
  console.error('Usage: node scripts/db-import.mjs <folder> [--drop]');
  process.exit(1);
}
await mongoose.connect(process.env.MONGODB_URI);
const db = mongoose.connection.db;
console.log(`Importing into database "${db.databaseName}"`);
let failed = false;
for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json') && !x.startsWith('_'))) {
  const name = f.replace(/\.json$/, '');
  const docs = EJSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
  const col = db.collection(name);
  const existing = await col.countDocuments();
  if (existing && !drop) { console.log(`${name}: skipped (already has ${existing} documents; use --drop to replace)`); failed = true; continue; }
  if (existing) await col.deleteMany({});
  if (docs.length) await col.insertMany(docs, { ordered: false });
  console.log(`${name}: ${docs.length}`);
}
console.log(failed ? '\nSome collections were skipped.' : '\nDone. Start the app (npm run dev) so the indexes are created.');
await mongoose.disconnect();
