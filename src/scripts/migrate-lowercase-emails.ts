/**
 * Lower-cases (and trims) the e-mail of every buyer, seller and admin account, so "John@X.com" and "john@x.com"
 * can never be two people. DRY-RUN by default: prints what would change and writes nothing.
 *
 *   npm run migrate:emails            (dry-run)
 *   npm run migrate:emails:apply      (writes)
 *
 * Safe by design:
 *  - an account whose lower-case e-mail is ALREADY used by another account in the same collection is NOT touched and
 *    is listed as a COLLISION (the owner decides which one to keep; nothing is merged or deleted);
 *  - only the `email` field is updated; sessions/tokens keep working (the JWT carries ids, not the e-mail);
 *  - re-running is harmless (idempotent).
 * Deploy the API with the NormalizeEmail DTO change FIRST, then run this: until it runs, a mixed-case old account
 * cannot sign in because the typed e-mail is now lower-cased before the lookup.
 */
import mongoose from 'mongoose';

const APPLY = process.argv.includes('--apply');
const norm = (s: unknown) => String(s ?? '').trim().toLowerCase();

async function run() {
  const uri = process.env.MONGO_URI;
  if (!uri) { console.error('MONGO_URI is not set'); process.exit(1); }
  await mongoose.connect(uri);
  const db = mongoose.connection.db;
  if (!db) throw new Error('Failed to obtain DB connection');

  const existing = new Set((await db.listCollections().toArray()).map((c) => c.name));
  let totalChange = 0, totalCollide = 0, totalWritten = 0;

  for (const name of ['users', 'sellers', 'admins']) {
    if (!existing.has(name)) { console.log(`\n[${name}] collection not found, skipped`); continue; }
    const col = db.collection(name);
    const total = await col.countDocuments({});
    const needs = await col
      .find({ email: { $type: 'string' }, $expr: { $ne: ['$email', { $toLower: { $trim: { input: '$email' } } }] } }, { projection: { email: 1 } })
      .toArray();

    // Every e-mail currently in the collection, lower-cased, to find collisions (a twin that already exists).
    const owners = new Map<string, string[]>();
    for await (const d of col.find({ email: { $type: 'string' } }, { projection: { email: 1 } })) {
      const k = norm(d.email);
      owners.set(k, [...(owners.get(k) ?? []), String(d._id)]);
    }

    const safe: any[] = [];
    const collide: any[] = [];
    for (const d of needs) {
      const twins = owners.get(norm(d.email)) ?? [];
      (twins.length > 1 ? collide : safe).push(d);
    }

    console.log(`\n[${name}] ${total} accounts, ${needs.length} with a mixed-case/space e-mail: ${safe.length} safe, ${collide.length} collisions`);
    for (const d of safe.slice(0, 15)) console.log(`   ${d._id}  "${d.email}"  ->  "${norm(d.email)}"`);
    if (safe.length > 15) console.log(`   ... and ${safe.length - 15} more`);
    for (const d of collide) console.log(`   COLLISION ${d._id}  "${d.email}" also owned by ${(owners.get(norm(d.email)) ?? []).filter((x) => x !== String(d._id)).join(', ')}  (NOT changed)`);

    totalChange += safe.length;
    totalCollide += collide.length;

    if (APPLY && safe.length) {
      const res = await col.bulkWrite(
        safe.map((d) => ({ updateOne: { filter: { _id: d._id, email: d.email }, update: { $set: { email: norm(d.email) } } } })),
        { ordered: false },
      );
      totalWritten += res.modifiedCount;
      console.log(`   written: ${res.modifiedCount}`);
    }
  }

  console.log(`\nAccounts to change: ${totalChange}; collisions needing the owner: ${totalCollide}`);
  console.log(APPLY ? `APPLIED: ${totalWritten} e-mails lower-cased.` : 'DRY RUN: nothing was changed. Run `npm run migrate:emails:apply` to write.');
  await mongoose.disconnect();
}

run().catch((e) => { console.error(e); process.exit(1); });
