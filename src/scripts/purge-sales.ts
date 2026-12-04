/* eslint-disable prettier/prettier, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return -- one-off script over raw Mongo documents */
/**
 * PURGE ALL MARKETPLACE SALES DATA (test orders). DRY RUN BY DEFAULT. Cannot be undone; no backup copies are kept.
 *
 *   node --experimental-strip-types src/scripts/purge-sales.ts                                    # dry run: shows what would change
 *   node --experimental-strip-types src/scripts/purge-sales.ts --apply --confirm=DELETE-ALL-SALES  # deletes
 *
 * (npm run purge:sales / purge:sales:apply). Uses MONGO_URI from the environment. Re-running finds nothing left.
 *
 * DELETES every order and everything a sale created:
 * - Orders and checkouts: orders, checkouts, payment transactions, bank-transfer proofs, refund/return requests,
 *   sale-credit jobs, payouts, tax reports.
 * - Seller ledger: rows from orders, gift card redemptions and payouts. Each seller balance is then rebuilt from the
 *   rows that remain, which is zero when none remain.
 * - Gift cards: cards bought at checkout and their history, plus every redemption/restore row. Seller-issued cards
 *   stay, back at full value.
 * - Loyalty and reviews: loyalty points from orders (member balances rebuilt); vouchers used on orders reactivated;
 *   reviews tied to an order (product and store ratings rebuilt).
 * - Notifications about orders, payouts and refunds.
 * - Accounting: journals posted from sales (seller ledger, payouts paid, gift cards, shipping income, COD
 *   remittances, courier invoices, bank-transfer reclassifications, Stripe charges of these orders) and their
 *   reversals, plus COD remittances and courier invoices themselves. Stripe settlement rows of these orders are kept
 *   but marked "test order purged", so a later sync never posts them again. Posting watermarks of those sources are
 *   reset, so the engine resumes cleanly.
 * PUTS BACK stock taken by orders (physical items not already cancelled, refunded or returned), and resets product
 * purchase counts, coupon usage counts, campaign subsidy totals and store dispatch trust stats.
 * KEEPS users, sellers, stores, products, categories, seller plans and invoices, add-ons, Premium, payroll, tax/EOBI
 * statements, KYC, Academy, social posts, home content, messages, opening balances, manual journals, depreciation,
 * Stripe payout and fee entries, and the activity log.
 */
import mongoose from 'mongoose';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const CONFIRM = 'DELETE-ALL-SALES';
const BATCH = 500;

const chunks = <T>(arr: T[], n = BATCH): T[][] => { const out: T[][] = []; for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n)); return out; };
const oid = (id: unknown) => {
  const s = String(id);
  return /^[a-f0-9]{24}$/i.test(s) ? new mongoose.Types.ObjectId(s) : s;
};
const fmt = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: 2 });

async function run() {
  const apply = process.argv.includes('--apply');
  const confirmed = process.argv.includes(`--confirm=${CONFIRM}`);
  if (apply && !confirmed) {
    console.error(`Refusing to delete: add --confirm=${CONFIRM} together with --apply.`);
    process.exit(1);
  }
  const uri = process.env.MONGO_URI;
  if (!uri) { console.error('MONGO_URI is not set'); process.exit(1); }
  const P = await import(pathToFileURL(path.join(process.cwd(), 'src/scripts/purge-sales.plan.ts')).href);

  await mongoose.connect(uri);
  const db = mongoose.connection.db;
  if (!db) throw new Error('Failed to obtain DB connection');
  const c = (name: string) => db.collection(name);
  console.log(`${apply ? 'APPLYING' : 'DRY RUN'}: purge of all sales data on database "${db.databaseName}"\n`);

  // ── Gather ────────────────────────────────────────────────────────────────
  const orders: any[] = await c('orders').find({}, { projection: { userId: 1, sellerOrders: 1, isDelete: 1, paymentType: 1 } }).toArray();
  const liveOrders = orders.filter((o) => o.isDelete !== true);
  const payments: any[] = await c('paymenttransactions').find({}, { projection: { stripePaymentIntentId: 1, paymentType: 1 } }).toArray();
  const intents = new Set(payments.map((p) => p.stripePaymentIntentId).filter(Boolean).map(String));

  const txs: any[] = await c('transactions').find({}, { projection: { storeId: 1, type: 1, referenceType: 1, amount: 1, currency: 1, status: 1 } }).toArray();
  const saleTx = txs.filter((t) => P.isSaleTransaction(t));
  const keepTx = txs.filter((t) => !P.isSaleTransaction(t));

  const boughtCards: any[] = await c('giftcards').find({ issuedBy: 'purchase' }, { projection: { _id: 1 } }).toArray();
  const boughtIds = boughtCards.map((g) => String(g._id));
  const giftTx: any[] = await c('giftcardtransactions').find(
    { $or: [{ giftCardId: { $in: boughtIds } }, { type: { $in: ['redeem', 'refund'] } }] }, { projection: { _id: 1 } },
  ).toArray();
  const cardsToReset = await c('giftcards').countDocuments({
    issuedBy: { $ne: 'purchase' },
    $or: [{ 'redeemedCheckoutIds.0': { $exists: true } }, { 'restoredRefKeys.0': { $exists: true } }, { $expr: { $ne: ['$balance', '$initialValue'] } }],
  });

  const loyaltyTx: any[] = await c('loyaltytransactions').find({ orderId: { $ne: null } }, { projection: { _id: 1 } }).toArray();
  const vouchersFilter = { status: 'used', $or: [{ orderId: { $ne: null } }, { checkoutId: { $ne: null } }] };
  const vouchers = await c('rewardvouchers').countDocuments(vouchersFilter);
  const ratingsFilter = { orderId: { $ne: null } };
  const ratings = await c('ratings').countDocuments(ratingsFilter);
  const notifFilter = { $or: ['orderId', 'checkoutId', 'payoutId', 'refundRequestId', 'sellerOrderId'].map((k) => ({ [`data.${k}`]: { $exists: true } })) };
  const notifications = await c('notifications').countDocuments(notifFilter);

  const btxRows: any[] = intents.size
    ? await c('acct_stripe_btx').find({ paymentIntentId: { $in: [...intents] }, reason: { $ne: 'test order purged' } }, { projection: { btxId: 1, journalId: 1 } }).toArray()
    : [];

  // Course progress and certificates earned through these purchases (access itself comes from the orders).
  const learnPairs = new Map<string, Set<string>>();
  for (const o of orders) {
    if (!o.userId) continue;
    for (const so of o.sellerOrders ?? []) for (const it of so.items ?? []) {
      if (!it?.productId) continue;
      const set = learnPairs.get(String(o.userId)) ?? new Set<string>();
      set.add(String(it.productId)); learnPairs.set(String(o.userId), set);
    }
  }
  const progressFilter = learnPairs.size
    ? { $or: [...learnPairs.entries()].map(([userId, ids]) => ({ userId, productId: { $in: [...ids] } })) }
    : null;
  const progress = progressFilter ? await c('courseprogresses').countDocuments(progressFilter) : 0;
  const certificates = progressFilter ? await c('courseprogresses').countDocuments({ ...progressFilter, certificateCode: { $type: 'string' } }) : 0;

  const journalTypes = [...P.SALE_SOURCES_ALL, ...P.SALE_SOURCES_BY_ID];
  const journals: any[] = await c('acct_journal_entries').find(
    { $or: [{ 'source.type': { $in: journalTypes } }, { reversalOf: { $ne: null } }] }, { projection: { source: 1, reversalOf: 1, total: 1, reversedBy: 1 } },
  ).toArray();
  const purgedIds: Record<string, Set<string>> = {
    seller_tx: new Set(saleTx.map((t) => String(t._id))),
    gift_card_tx: new Set(giftTx.map((t) => String(t._id))),
    gift_card_breakage: new Set(boughtIds),
    stripe_btx: new Set(btxRows.map((r) => String(r.btxId))),
  };
  const btxJournalIds = new Set<string>(btxRows.map((r) => r.journalId).filter(Boolean).map(String));
  // Journals a purged Stripe row points at may not match the selection query above (e.g. if posted under another type).
  const extraJournals: any[] = btxJournalIds.size
    ? await c('acct_journal_entries').find({ _id: { $in: [...btxJournalIds].map(oid) as any[] } }, { projection: { source: 1, reversalOf: 1, total: 1 } }).toArray()
    : [];
  const pool = [...journals, ...extraJournals.filter((x) => !journals.some((j) => String(j._id) === String(x._id)))];
  const jDel: any[] = P.journalsToDelete(pool, purgedIds, btxJournalIds);
  const doomed = new Set(jDel.map((j) => String(j._id)));
  const journalPkr = jDel.reduce((s, j) => s + (Number(j.total) || 0), 0);

  const { byVariant, byProduct } = P.stockToRestore(liveOrders);
  const units = [...byVariant.values()].reduce((s, n) => s + n, 0);

  const deleteAllCounts: Record<string, number> = {};
  for (const name of P.DELETE_ALL_COLLECTIONS) deleteAllCounts[name] = await c(name).countDocuments({});
  const balances = await c('sellerbalances').countDocuments({});

  // ── Report ────────────────────────────────────────────────────────────────
  console.log('Delete every document:');
  for (const [k, n] of Object.entries(deleteAllCounts)) console.log(`  ${k.padEnd(30)} ${n}`);
  console.log('\nDelete some documents / update:');
  const rows: [string, number | string][] = [
    ['transactions (sale/refund/payout rows)', saleTx.length], ['transactions kept (plan fees, manual)', keepTx.length],
    ['sellerbalances rebuilt', balances], ['giftcards bought at checkout', boughtIds.length], ['giftcardtransactions', giftTx.length],
    ['giftcards reset to full value', cardsToReset], ['loyaltytransactions from orders', loyaltyTx.length], ['rewardvouchers reactivated', vouchers],
    ['ratings tied to orders', ratings], ['notifications about orders', notifications],
    ['courseprogresses from purchases', `${progress} (${certificates} with a certificate)`], ['acct_stripe_btx marked purged', btxRows.length],
    ['acct_journal_entries', `${jDel.length} (Rs ${fmt(journalPkr)})`], ['stock units put back', `${units} on ${byVariant.size} variants`],
  ];
  for (const [k, v] of rows) console.log(`  ${k.padEnd(40)} ${v}`);
  if (byProduct.size) {
    const top = [...byProduct.entries()].sort((a, b) => b[1] - a[1]).slice(0, 20);
    const names = new Map(((await c('products').find({ _id: { $in: top.map(([id]) => oid(id)) as any[] } }, { projection: { name: 1 } }).toArray()) as any[]).map((p) => [String(p._id), p.name]));
    console.log('\nStock to put back (top 20 products):');
    for (const [id, q] of top) console.log(`  +${String(q).padStart(5)}  ${names.get(id) ?? id}`);
  }
  const cardPaid = payments.filter((p) => p.stripePaymentIntentId).length;
  if (cardPaid) {
    const live = String(process.env.STRIPE_SECRET_KEY ?? '').startsWith('sk_live');
    console.log(`\nWARNING: ${cardPaid} payment(s) went through Stripe${live ? ' on your LIVE Stripe account' : ''}. This script does not refund money.`);
    console.log('If any were real charges, refund them in the Stripe dashboard. Stripe payouts and fees stay in the books.');
  }
  if (!apply) {
    console.log(`\nDry run: nothing changed. To delete, run again with --apply --confirm=${CONFIRM}`);
    await mongoose.disconnect();
    return;
  }

  // ── Apply ─────────────────────────────────────────────────────────────────
  // 1. Stock back first, while the orders still exist.
  for (const part of chunks([...byVariant.entries()])) {
    await c('productvariants').bulkWrite(part.map(([id, q]) => ({ updateOne: { filter: { _id: oid(id) as any, unlimitedStock: { $ne: true } }, update: { $inc: { stock: q } } } })), { ordered: false });
  }
  // 2. Accounting.
  const doomedIds = [...doomed];
  for (const part of chunks(doomedIds)) await c('acct_journal_entries').deleteMany({ _id: { $in: part.map(oid) as any[] } });
  for (const part of chunks(doomedIds)) await c('acct_journal_entries').updateMany({ reversedBy: { $in: part } }, { $set: { reversedBy: null } });
  await c('acct_source_marks').deleteMany({ sourceType: { $in: [...P.SALE_SOURCES_ALL] } });
  for (const t of P.SALE_SOURCES_BY_ID) {
    for (const part of chunks([...purgedIds[t]])) await c('acct_source_marks').deleteMany({ sourceType: t, sourceId: { $in: part } });
  }
  await c('acct_posting_state').updateMany({ sourceType: { $in: journalTypes.filter((t) => t !== 'stripe_btx') } }, { $set: { watermark: null } });
  for (const part of chunks(btxRows.map((r) => r.btxId))) {
    await c('acct_stripe_btx').updateMany({ btxId: { $in: part } }, { $set: { status: 'skipped', reason: 'test order purged', journalId: null } });
  }
  // 3. Whole collections.
  for (const name of P.DELETE_ALL_COLLECTIONS) await c(name).deleteMany({});
  // 4. Seller ledger and balances.
  for (const part of chunks(saleTx.map((t) => t._id))) await c('transactions').deleteMany({ _id: { $in: part } });
  const remaining = new Map<string, any[]>();
  for (const t of keepTx) { const k = `${t.storeId}|${t.currency ?? 'USD'}`; remaining.set(k, [...(remaining.get(k) ?? []), t]); }
  const bals: any[] = await c('sellerbalances').find({}, { projection: { storeId: 1, currency: 1 } }).toArray();
  for (const part of chunks(bals)) {
    await c('sellerbalances').bulkWrite(part.map((b) => ({
      updateOne: { filter: { _id: b._id }, update: { $set: P.balanceFromTransactions(remaining.get(`${b.storeId}|${b.currency ?? 'USD'}`) ?? []) } },
    })), { ordered: false });
  }
  // 5. Gift cards.
  for (const part of chunks(giftTx.map((t) => t._id))) await c('giftcardtransactions').deleteMany({ _id: { $in: part } });
  for (const part of chunks(boughtIds)) await c('giftcards').deleteMany({ _id: { $in: part.map(oid) as any[] } });
  await c('giftcards').updateMany({ issuedBy: { $ne: 'purchase' } }, [{ $set: { balance: '$initialValue', redeemedCheckoutIds: [], restoredRefKeys: [] } }]);
  // 6. Loyalty.
  for (const part of chunks(loyaltyTx.map((t) => t._id))) await c('loyaltytransactions').deleteMany({ _id: { $in: part } });
  await c('rewardvouchers').updateMany(vouchersFilter, { $set: { status: 'active', orderId: null, checkoutId: null, usedAt: null } });
  const ltx: any[] = await c('loyaltytransactions').find({}, { projection: { memberId: 1, points: 1 } }).toArray();
  const byMember = new Map<string, any[]>();
  for (const t of ltx) byMember.set(String(t.memberId), [...(byMember.get(String(t.memberId)) ?? []), t]);
  const members: any[] = await c('loyaltymembers').find({}, { projection: { _id: 1 } }).toArray();
  for (const part of chunks(members)) {
    await c('loyaltymembers').bulkWrite(part.map((m) => ({ updateOne: { filter: { _id: m._id }, update: { $set: P.loyaltyFromTransactions(byMember.get(String(m._id)) ?? []) } } })), { ordered: false });
  }
  // 6b. Course progress and certificates from these purchases.
  if (progressFilter) await c('courseprogresses').deleteMany(progressFilter);
  // 7. Reviews and rating aggregates.
  await c('ratings').deleteMany(ratingsFilter);
  const left: any[] = await c('ratings').find({}, { projection: { productId: 1, storeId: 1, rating: 1 } }).toArray();
  const group = (key: 'productId' | 'storeId') => { const m = new Map<string, any[]>(); for (const r of left) if (r[key]) m.set(String(r[key]), [...(m.get(String(r[key])) ?? []), r]); return m; };
  await c('products').updateMany({}, { $set: { purchaseCount: 0, averageRating: 0, ratingSum: 0, totalRatings: 0 } });
  for (const part of chunks([...group('productId').entries()])) {
    await c('products').bulkWrite(part.map(([id, rs]) => { const a = P.ratingAggregate(rs); return { updateOne: { filter: { _id: oid(id) as any }, update: { $set: { averageRating: a.average, ratingSum: a.sum, totalRatings: a.count } } } }; }), { ordered: false });
  }
  await c('stores').updateMany({}, { $set: { averageRating: 0, reviewCount: 0, trustStats: null } });
  for (const part of chunks([...group('storeId').entries()])) {
    await c('stores').bulkWrite(part.map(([id, rs]) => { const a = P.ratingAggregate(rs); return { updateOne: { filter: { _id: oid(id) as any }, update: { $set: { averageRating: a.average, reviewCount: a.count } } } }; }), { ordered: false });
  }
  // 8. Counters and notifications.
  await c('coupons').updateMany({ usageCount: { $gt: 0 } }, { $set: { usageCount: 0 } });
  await c('campaigns').updateMany({ totalPlatformSubsidyUSD: { $gt: 0 } }, { $set: { totalPlatformSubsidyUSD: 0 } });
  await c('notifications').deleteMany(notifFilter);

  const leftOrders = await c('orders').countDocuments({});
  console.log(`\nDone. Orders left: ${leftOrders}. Journals removed: ${doomedIds.length}. Stock units put back: ${units}.`);
  console.log('Run the dry run again to confirm nothing is left.');
  await mongoose.disconnect();
}

run().catch(async (err) => { console.error(err); await mongoose.disconnect().catch(() => undefined); process.exit(1); });
