/**
 * READ-ONLY dry run: how many live products the out-of-stock auto-hide would hide on its first run.
 * Writes nothing. Same rule as src/inventory/stock-visibility.util.ts (keep in step):
 *   hide = status 'active', type 'physical', not paused by the plan, not deleted, has variants,
 *          no unlimited-stock variant, and the SUM of its non-deleted variants' stock is 0 or less.
 *
 *   npm run report:stock-hide
 */
import mongoose from 'mongoose';

const LOW_MAX = 3; // 1..3 units left = "low" (stays live, shows in the seller's Out of stock tab)

async function run() {
  const uri = process.env.MONGO_URI;
  if (!uri) { console.error('MONGO_URI is not set'); process.exit(1); }
  await mongoose.connect(uri);
  const db = mongoose.connection.db;
  if (!db) throw new Error('Failed to obtain DB connection');
  const products = db.collection('products');
  const variants = db.collection('productvariants');
  const stores = db.collection('stores');

  const physical = await products
    .find({ type: 'physical', isDelete: { $ne: true } }, { projection: { name: 1, status: 1, storeId: 1, pausedFromStatus: 1, pausedByStockAt: 1 } })
    .toArray();
  const ids = physical.map((p) => String(p._id));
  const byProduct = new Map<string, { total: number; unlimited: boolean; n: number }>();
  for (let i = 0; i < ids.length; i += 2000) {
    const rows = await variants.find({ productId: { $in: ids.slice(i, i + 2000) }, isDelete: false }, { projection: { productId: 1, stock: 1, unlimitedStock: 1 } }).toArray();
    for (const v of rows) {
      const k = String(v.productId);
      const cur = byProduct.get(k) ?? { total: 0, unlimited: false, n: 0 };
      cur.n++;
      if (v.unlimitedStock) cur.unlimited = true;
      cur.total += Number(v.stock) || 0;
      byProduct.set(k, cur);
    }
  }

  const toHide: any[] = [];
  const out = { inactive: 0, draftOrReview: 0, planPaused: 0, noVariants: 0, alreadyHidden: 0, unlimited: 0 };
  let low = 0;
  for (const p of physical) {
    const s = byProduct.get(String(p._id));
    if (!s || s.n === 0) { out.noVariants++; continue; }
    if (s.unlimited) { out.unlimited++; continue; }
    if (p.pausedByStockAt) { out.alreadyHidden++; continue; }
    if (s.total <= 0) {
      if (p.status === 'active' && !p.pausedFromStatus) toHide.push(p);
      else if (p.pausedFromStatus) out.planPaused++;
      else if (p.status === 'inactive') out.inactive++;
      else out.draftOrReview++;
    } else if (s.total <= LOW_MAX && ['active', 'scheduled', 'inactive'].includes(p.status)) low++;
  }

  console.log('\nOUT-OF-STOCK AUTO-HIDE - DRY RUN (nothing was changed)\n');
  console.log(`Physical products checked: ${physical.length}`);
  console.log(`WOULD BE HIDDEN on the first run: ${toHide.length}`);
  console.log('Not touched with 0 stock:');
  console.log(`  already inactive (seller's own): ${out.inactive}`);
  console.log(`  draft / in review / rejected / scheduled: ${out.draftOrReview}`);
  console.log(`  paused by an ended plan: ${out.planPaused}`);
  console.log(`  unlimited-stock products: ${out.unlimited}`);
  console.log(`  physical products with no variant rows: ${out.noVariants}`);
  console.log(`Live-or-hidden products with 1-${LOW_MAX} left (stay live, appear in the Out of stock tab, tab not red): ${low}`);

  if (toHide.length) {
    const perStore = new Map<string, number>();
    for (const p of toHide) perStore.set(String(p.storeId), (perStore.get(String(p.storeId)) ?? 0) + 1);
    const names = new Map<string, string>();
    const storeRows = await stores.find({ _id: { $in: [...perStore.keys()].filter((k) => /^[a-f0-9]{24}$/i.test(k)).map((k) => new mongoose.Types.ObjectId(k)) } }, { projection: { name: 1 } }).toArray();
    for (const s of storeRows) names.set(String(s._id), String(s.name ?? ''));
    console.log('\nBy store:');
    for (const [id, n] of [...perStore.entries()].sort((a, b) => b[1] - a[1]).slice(0, 40)) console.log(`  ${names.get(id) || id}: ${n}`);
    console.log('\nFirst 40 products that would be hidden:');
    for (const p of toHide.slice(0, 40)) console.log(`  - ${p.name} (${p._id})`);
  }
  await mongoose.disconnect();
}

run().catch((e) => { console.error(e); process.exit(1); });
