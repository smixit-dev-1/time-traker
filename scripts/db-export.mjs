// Exports the whole database (MONGODB_URI from .env) to a folder of JSON files, one per collection.
// Usage: node scripts/db-export.mjs [output-folder]        (default: ../chronos-db-dump, outside the repo)
// Give the folder (zipped) to a teammate and have them run: node scripts/db-import.mjs <folder>
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import mongoose from 'mongoose';
import { EJSON } from 'bson';

const out = path.resolve(process.argv[2] || '../chronos-db-dump');
await mongoose.connect(process.env.MONGODB_URI);
const db = mongoose.connection.db;
fs.mkdirSync(out, { recursive: true });
const meta = { exportedAt: new Date().toISOString(), database: db.databaseName, collections: {} };
for (const c of await db.listCollections({}, { nameOnly: true }).toArray()) {
  if (c.name.startsWith('system.')) continue;
  const docs = await db.collection(c.name).find({}).toArray();
  fs.writeFileSync(path.join(out, `${c.name}.json`), EJSON.stringify(docs, { relaxed: false }, 2));
  meta.collections[c.name] = docs.length;
  console.log(`${c.name}: ${docs.length}`);
}
fs.writeFileSync(path.join(out, '_meta.json'), JSON.stringify(meta, null, 2));
console.log(`\nExported to ${out}`);
await mongoose.disconnect();
