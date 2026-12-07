// RESTORE DRILL: proves a backup can really be restored. Restores an archive into a SCRATCH database and prints
// document counts. It never touches the live database.
//
//   RESTORE_URI="mongodb://localhost:27017" npm run restore:drill -- <backup.gz>
//
// An encrypted backup first:  gpg --batch --pinentry-mode loopback --passphrase "<key>" -o backup.gz -d backup.gz.gpg
// Safety: RESTORE_URI is separate from MONGO_URI (the live one) and the script refuses to run when they point at the
// same server, or when the scratch database name is the live one. Needs MongoDB Database Tools (mongorestore).
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import mongoose from 'mongoose';

const archive = process.argv[2];
const restoreUri = process.env.RESTORE_URI;
const liveUri = process.env.MONGO_URI || '';
const scratchDb = process.env.RESTORE_DB || 'edudeen_restore_drill';

if (!archive || !existsSync(archive)) { console.error('Usage: npm run restore:drill -- <backup.gz>  (file not found)'); process.exit(1); }
if (!restoreUri) { console.error('RESTORE_URI is not set (a scratch MongoDB, NOT the live one)'); process.exit(1); }

const hostOf = (u) => { try { return new URL(u.replace(/^mongodb(\+srv)?:/, 'http:')).host; } catch { return u; } };
if (liveUri && hostOf(liveUri) === hostOf(restoreUri)) { console.error('Refusing: RESTORE_URI points at the same server as MONGO_URI.'); process.exit(1); }
if (['edudeen', 'edudeen_prod', 'production', 'prod', 'test'].includes(scratchDb.toLowerCase())) { console.error(`Refusing: "${scratchDb}" looks like a real database name.`); process.exit(1); }

// Restore every namespace of the archive into the scratch database (drop it first so the drill is repeatable).
// '$db$' and '$coll$' are mongorestore namespace variables: every <anyDb>.<coll> becomes <scratchDb>.<coll>.
const r = spawnSync(
  'mongorestore',
  [`--uri=${restoreUri}`, `--archive=${archive}`, '--gzip', '--drop', '--nsFrom=$db$.$coll$', `--nsTo=${scratchDb}.$coll$`],
  { stdio: 'inherit' },
);
if (r.error) { console.error('Could not run mongorestore:', r.error.message); process.exit(1); }
if (r.status !== 0) { console.error('mongorestore failed'); process.exit(r.status ?? 1); }

await mongoose.connect(restoreUri, { dbName: scratchDb });
const db = mongoose.connection.db;
const cols = (await db.listCollections().toArray()).map((c) => c.name).sort();
console.log(`\nRestored ${cols.length} collections into "${scratchDb}":`);
const counts = {};
for (const c of cols) counts[c] = await db.collection(c).estimatedDocumentCount();
for (const c of cols) console.log(`  ${c.padEnd(40)} ${counts[c]}`);

// Sanity: these must exist and not be empty in a real Edudeen backup.
const must = ['users', 'sellers', 'products', 'orders', 'stores'];
const bad = must.filter((c) => !(counts[c] > 0));
await mongoose.disconnect();
if (bad.length) { console.error(`\nDRILL FAILED: empty or missing collections: ${bad.join(', ')}`); process.exit(1); }
console.log('\nDRILL PASSED: the backup restores and the key collections have data.');
console.log(`Remember to drop the scratch database "${scratchDb}" when you are done.`);
