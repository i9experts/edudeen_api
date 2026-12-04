/* eslint-disable prettier/prettier, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return -- one-off script over raw Mongo documents */
/**
 * Seeds the four starter Edudeen Picks (Duas & Adhkar, Qur'an & Tafseer, Creative play & crafts, Sunnah essentials)
 * as DRAFTS, filled with matching live products. DRY RUN BY DEFAULT.
 *
 *   node --experimental-strip-types src/scripts/seed-picks.ts           # dry run: per pick, match count + first 15 names
 *   node --experimental-strip-types src/scripts/seed-picks.ts --apply   # creates the picks
 *
 * (npm run seed:picks / seed:picks:apply). Uses MONGO_URI from the environment. Safe to re-run: a pick whose web
 * address (slug) already exists is skipped and never changed. Products are matched by name (live listings only:
 * active, not deleted, not a test, sold by an active store), best sellers first, up to 60 per pick. Review each
 * draft in Admin → Edudeen Picks and set it to Active to publish.
 */
import mongoose from 'mongoose';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

async function run() {
  const apply = process.argv.includes('--apply');
  const uri = process.env.MONGO_URI;
  if (!uri) { console.error('MONGO_URI is not set'); process.exit(1); }
  const P = await import(pathToFileURL(path.join(process.cwd(), 'src/scripts/seed-picks.plan.ts')).href);

  await mongoose.connect(uri);
  const db = mongoose.connection.db;
  if (!db) throw new Error('Failed to obtain DB connection');
  console.log(`${apply ? 'APPLYING' : 'DRY RUN'}: seed Edudeen Picks on database "${db.databaseName}"\n`);

  const stores = await db.collection('stores').find({ status: 'active', isDelete: false }, { projection: { _id: 1 } }).toArray();
  const storeIds = stores.flatMap((s: any) => [String(s._id), s._id]);
  const live = { status: 'active', isDelete: false, isTest: { $ne: true }, storeId: { $in: storeIds } };
  const existing = new Set<string>((await db.collection('curatedcollections').find({}, { projection: { slug: 1 } }).toArray()).map((c: any) => String(c.slug)));

  let created = 0;
  for (const pick of P.PICKS) {
    const candidates = await db.collection('products')
      .find({ ...live, name: { $regex: P.nameRegexSource(pick.names), $options: 'i' } }, { projection: { name: 1, purchaseCount: 1, averageRating: 1, createdAt: 1 } })
      .toArray();
    const plan = P.planPick(pick, candidates, existing);
    const tagged = pick.tags.length ? await db.collection('products').countDocuments({ ...live, tags: { $in: pick.tags } }) : 0;

    console.log(`── ${pick.title}  (/picks/${pick.slug}, order ${pick.order})`);
    if (plan.action === 'skip') { console.log('   Already exists: skipped, left unchanged.\n'); continue; }
    console.log(`   ${plan.matched} product(s) match by name; ${plan.productIds.length} will be hand-picked${plan.matched > plan.productIds.length ? ` (capped at ${P.MAX_PICKED})` : ''}.`);
    if (pick.tags.length) console.log(`   Rule top-up by tags [${pick.tags.join(', ')}]: ${tagged} live product(s) tagged.`);
    if (plan.matched === 0) console.log('   WARNING: no products match. The pick would be empty and hidden until products are added.');
    plan.preview.forEach((n: string, i: number) => console.log(`   ${String(i + 1).padStart(2)}. ${n}`));
    if (plan.productIds.length > plan.preview.length) console.log(`   … and ${plan.productIds.length - plan.preview.length} more`);

    if (apply) {
      const productIds = plan.productIds;
      await db.collection('curatedcollections').insertOne(P.pickDocument(pick, productIds, new Date()));
      existing.add(pick.slug);
      created++;
      console.log('   Created as a draft.');
    }
    console.log('');
  }

  console.log(apply
    ? `Done. ${created} pick(s) created as drafts. Open Admin → Edudeen Picks to review and set them to Active.`
    : 'Dry run only: nothing was written. Re-run with --apply to create the drafts.');
  await mongoose.disconnect();
}

run().catch(async (err) => { console.error(err); await mongoose.disconnect().catch(() => undefined); process.exit(1); });
