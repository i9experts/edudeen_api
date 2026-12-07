/**
 * READ-ONLY report: duplicate ACTIVE commission rules (same scope + storeId). Writes nothing.
 *
 *   npm run report:commission-rule-duplicates
 *
 * Run it BEFORE deploying the unique index `one_active_rule_per_scope_store` ({scope, storeId}, only where isActive):
 * the index build fails on the live database if two active rules share a scope + store.
 */
import mongoose from 'mongoose';

async function run() {
  const uri = process.env.MONGO_URI;
  if (!uri) { console.error('MONGO_URI is not set'); process.exit(1); }
  await mongoose.connect(uri);
  const db = mongoose.connection.db;
  if (!db) throw new Error('Failed to obtain DB connection');

  const names = (await db.listCollections().toArray()).map((c) => c.name).filter((n) => /commission/i.test(n));
  if (!names.length) {
    console.log('No commission rules collection found. Nothing to check.');
    await mongoose.disconnect();
    return;
  }

  let groups = 0;
  for (const name of names) {
    const col = db.collection(name);
    const total = await col.countDocuments({ isActive: true });
    const dupes = await col
      .aggregate([
        { $match: { isActive: true } },
        { $group: { _id: { scope: '$scope', storeId: '$storeId' }, n: { $sum: 1 }, ids: { $push: '$_id' }, rates: { $push: '$rate' } } },
        { $match: { n: { $gt: 1 } } },
      ])
      .toArray();
    console.log(`\nCollection "${name}": ${total} active rules`);
    for (const d of dupes) {
      groups++;
      console.log(`  DUPLICATE scope=${d._id.scope} storeId=${d._id.storeId ?? 'null'} x${d.n}  rates=${d.rates.join(', ')}  ids=${d.ids.join(', ')}`);
    }
  }

  console.log(`\nDuplicate groups: ${groups}`);
  console.log(groups ? 'FIX THESE (deactivate all but one per group) before deploying the index.' : 'Safe: the unique index can be built.');
  console.log('Nothing was changed.');
  await mongoose.disconnect();
}

run().catch((e) => { console.error(e); process.exit(1); });
