// One-time move of the Trello account from .env into the database.
// Reads TRELLO_KEY / TRELLO_TOKEN, stores them (encrypted) as a connected Trello account, and links every
// Trello project that has no account yet to it. After it succeeds you can delete the TRELLO_* lines from .env.
// Safe to run again: it reuses the account if it is already stored and only touches projects that have no account.
// Usage: node src/server/adopt-env-trello.js ["Account name"]
import 'dotenv/config';
import mongoose from 'mongoose';
import { Project, TrelloAccount } from './models/index.js';
import { tGet, withCreds } from './trello.js';
import { seal } from './trelloAccounts.js';

const creds = process.env.TRELLO_KEY && process.env.TRELLO_TOKEN ? { key: process.env.TRELLO_KEY, token: process.env.TRELLO_TOKEN } : null;
if (!creds) {
  console.error('TRELLO_KEY and TRELLO_TOKEN are not set in .env, so there is nothing to move.');
  process.exit(1);
}
await mongoose.connect(process.env.MONGODB_URI);
try {
  const me = await withCreds(creds, () => tGet('/members/me', { fields: 'id,username,fullName' }));
  let acc = await TrelloAccount.findOne({ trelloMemberId: me.id });
  if (acc) console.log(`Account "${acc.name}" (@${me.username}) is already stored in the database.`);
  else {
    acc = await TrelloAccount.create({
      name: process.argv[2] || me.fullName || me.username, key: seal(creds.key), token: seal(creds.token),
      trelloMemberId: me.id, username: me.username, fullName: me.fullName,
    });
    console.log(`Stored Trello account "${acc.name}" (@${me.username}) in the database.`);
  }
  const r = await Project.updateMany({ 'trello.boardId': { $ne: null }, 'trello.accountId': null }, { $set: { 'trello.accountId': acc._id } });
  console.log(`Linked ${r.modifiedCount} Trello project(s) to it.`);
  console.log('Done. You can now remove TRELLO_KEY, TRELLO_TOKEN and TRELLO_SECRET from .env and restart the server.');
} catch (e) {
  console.error('Failed:', e.message);
  process.exitCode = 1;
} finally {
  await mongoose.disconnect();
}
