// DEV ONLY. Seeds the LOCAL database with AI Studio test data (wallets, ledger, generations).
// Refuses anything that is not localhost / NODE_ENV=production. Safe to re-run: it rebuilds the AI data of
// the three test stores below and leaves every other store alone.
//   node scripts/seed-local-ai.mjs
//
// Sellers (new accounts, password = SEED_SELLER_PASSWORD from .env.local):
//   ai-pro@edudeen.test   PRO   wallet 200/mo, used 160 (80%), 25 left, one job in progress -> populated + amber meter
//   ai-free@edudeen.test  FREE  no subscription: 0 credits, plan-locked Email Campaigns
//   ai-zero@edudeen.test  PRO   0 credits left, used 200 of 200 (100%) -> insufficient credits + red meter
import { readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import mongoose from 'mongoose';

const root = resolve(import.meta.dirname, '..');
const env = {};
for (const l of readFileSync(join(root, '.env.local'), 'utf8').split('\n')) { const m = l.match(/^([A-Z0-9_]+)=(.*)$/); if (m) env[m[1]] = m[2]; }
const host = new URL(env.MONGO_URI).hostname;
if (env.NODE_ENV === 'production' || !['127.0.0.1', 'localhost'].includes(host)) {
  console.error('REFUSING: local Mongo only, never production.'); process.exit(1);
}
await mongoose.connect(env.MONGO_URI);
const db = mongoose.connection.db;
const oid = (s) => new mongoose.Types.ObjectId(s);
const now = new Date();
const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
const prevMonth = (d) => new Date(now.getFullYear(), now.getMonth() - 1, d, 11, 30);
const ago = (min) => new Date(now.getTime() - min * 60_000);
const period = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;

// ── --wipe: remove everything this script (and the early local AI test runs) created ──────────────
if (process.argv.includes('--wipe')) {
  const sellerIds = ['a01', 'a02', 'a03', 'a04', 'a05'].map((x) => `6c0000000000000000000${x}`);
  const storeIds = ['b01', 'b02', 'b03', 'b04', 'b05', 'b06'].map((x) => `6c0000000000000000000${x}`);
  const baseStoreDoc = await db.collection('stores').findOne({ name: 'Edudeen Test Store' });
  const prods = await db.collection('products').find({ storeId: { $in: storeIds } }, { projection: { _id: 1 } }).toArray();
  const out = {};
  out.variants = (await db.collection('productvariants').deleteMany({ productId: { $in: prods.map((p) => String(p._id)) } })).deletedCount;
  out.products = (await db.collection('products').deleteMany({ storeId: { $in: storeIds } })).deletedCount;
  const scope = baseStoreDoc ? [...storeIds, String(baseStoreDoc._id)] : storeIds;
  out.generations = (await db.collection('aigenerations').deleteMany({ storeId: { $in: scope } })).deletedCount;
  out.transactions = (await db.collection('aicredittransactions').deleteMany({ storeId: { $in: scope } })).deletedCount;
  out.wallets = (await db.collection('aicreditswallets').deleteMany({ storeId: { $in: scope } })).deletedCount;
  out.subscriptions = (await db.collection('sellerplatformsubscriptions').deleteMany({ storeId: { $in: scope } })).deletedCount;
  out.users = (await db.collection('users').deleteMany({ email: 'ai-buyer@edudeen.test' })).deletedCount;
  out.orders = (await db.collection('orders').deleteMany({ orderNumber: /^AI-ORD-/ })).deletedCount;
  out.plans = (await db.collection('platformplans').deleteMany({ name: 'Pro (local test)' })).deletedCount;
  out.stores = (await db.collection('stores').deleteMany({ _id: { $in: storeIds.map(oid) } })).deletedCount;
  out.sellers = (await db.collection('sellers').deleteMany({ _id: { $in: sellerIds.map(oid) }, email: /^ai-.*@edudeen\.test$/ })).deletedCount;
  console.log('wiped', JSON.stringify(out));
  process.exit(0);
}

// ── plan ────────────────────────────────────────────────────────────────────
const proLimits = {
  maxProducts: -1, maxStaffAccounts: 0, maxPosLocations: 1, aiCreditsPerMonth: 200, transactionFeeRate: 0.05,
  customDomainAllowed: false, whiteLabelAllowed: false, loyaltyProgramAllowed: true, subscriptionProductsAllowed: false,
  advancedAnalyticsAllowed: true, abandonedCartRecoveryAllowed: false, emailCampaignsAllowed: true, apiWebhooksAllowed: false,
  dedicatedAccountManager: false, prioritySupport: false, marketplaceFeaturedBadge: false, slaUptimePercent: null,
  advancedSeoToolsAllowed: true, seoAiSuggestionsAllowed: true, searchConsoleIntegrationAllowed: false, customRedirectsAllowed: false,
  maxActiveStoreBanners: 4, maxActivePromotions: 3,
};
await db.collection('platformplans').updateOne(
  { name: 'Pro (local test)' },
  { $set: { name: 'Pro (local test)', description: 'Local AI test plan', sortOrder: 2, isPubliclyVisible: true, isFree: false, isCustomPricing: false, monthlyPriceUSD: 29, yearlyPriceUSD: 290, trialDays: 0, featureBullets: [], limits: proLimits, status: 'active', isDelete: false, updatedAt: now }, $setOnInsert: { createdAt: now } },
  { upsert: true },
);
const plan = await db.collection('platformplans').findOne({ name: 'Pro (local test)' });

// ── sellers + stores (new, additive accounts; existing accounts are never touched) ──────────────
import bcrypt from 'bcrypt';
const base = await db.collection('sellers').findOne({});
const baseStore = base && await db.collection('stores').findOne({ sellerId: String(base._id) });
if (!base || !baseStore) { console.error('Run the base local seed first (one seller + store).'); process.exit(1); }
const pwHash = await bcrypt.hash(env.SEED_SELLER_PASSWORD, 10);
const accounts = [
  { key: 'pro', email: 'ai-pro@edudeen.test', name: 'AI Pro Seller', sid: '6c0000000000000000000a01', stid: '6c0000000000000000000b01', store: 'AI Pro Store', slug: 'ai-pro-store' },
  { key: 'free', email: 'ai-free@edudeen.test', name: 'AI Free Seller', sid: '6c0000000000000000000a02', stid: '6c0000000000000000000b02', store: 'AI Free Store', slug: 'ai-free-store' },
  { key: 'zero', email: 'ai-zero@edudeen.test', name: 'AI Zero Credits Seller', sid: '6c0000000000000000000a03', stid: '6c0000000000000000000b03', store: 'AI Zero Store', slug: 'ai-zero-store' },
  // two stores (store picker) and a seller for the password-change test; neither has AI data
  { key: 'multi', email: 'ai-multi@edudeen.test', name: 'AI Multi Seller', sid: '6c0000000000000000000a04', stid: '6c0000000000000000000b04', store: 'AI Multi Store A', slug: 'ai-multi-store-a' },
  { key: 'pw', email: 'ai-pw@edudeen.test', name: 'AI Password Seller', sid: '6c0000000000000000000a05', stid: '6c0000000000000000000b06', store: 'AI Password Store', slug: 'ai-password-store' },
];
const T = {};
for (const x of accounts) {
  if (!(await db.collection('sellers').findOne({ email: x.email }))) {
    const { _id: _s, ...sellerDoc } = base;
    await db.collection('sellers').insertOne({ ...sellerDoc, _id: oid(x.sid), email: x.email, name: x.name, password: pwHash, otp: null, storeId: null, createdAt: now, updatedAt: now });
  }
  if (!(await db.collection('stores').findOne({ _id: oid(x.stid) }))) {
    const { _id: _t, ...storeDoc } = baseStore;
    await db.collection('stores').insertOne({ ...storeDoc, _id: oid(x.stid), sellerId: x.sid, name: x.store, slug: x.slug, reviewCount: 0, averageRating: 0, createdAt: now, updatedAt: now });
  }
  await db.collection('sellers').updateOne({ _id: oid(x.sid) }, { $set: { password: pwHash } });
  T[x.key] = { sellerId: x.sid, storeId: x.stid };
}
// second store for the multi-store seller (the API allows one store per seller; this is a legacy shape the picker still handles)
if (!(await db.collection('stores').findOne({ _id: oid('6c0000000000000000000b05') }))) {
  const { _id: _t, ...storeDoc } = baseStore;
  await db.collection('stores').insertOne({ ...storeDoc, _id: oid('6c0000000000000000000b05'), sellerId: T.multi.sellerId, name: 'AI Multi Store B', slug: 'ai-multi-store-b', reviewCount: 0, averageRating: 0, createdAt: now, updatedAt: now });
}
// the pro store gets copies of the base store's products (+ variants) so the pickers and Price Optimizer have data
if (!(await db.collection('products').countDocuments({ storeId: T.pro.storeId }))) {
  for (const p of await db.collection('products').find({ storeId: String(baseStore._id), isDelete: false }).toArray()) {
    const { _id: pid, ...pd } = p; const np = new mongoose.Types.ObjectId();
    await db.collection('products').insertOne({ ...pd, _id: np, storeId: T.pro.storeId, sellerId: T.pro.sellerId, ...(pd.slug ? { slug: `${pd.slug}-ai-pro` } : {}), createdAt: now, updatedAt: now });
    for (const v of await db.collection('productvariants').find({ productId: String(pid) }).toArray()) {
      const { _id: _v, ...vd } = v;
      await db.collection('productvariants').insertOne({ ...vd, _id: new mongoose.Types.ObjectId(), productId: String(np), createdAt: now, updatedAt: now });
    }
  }
}

await db.collection('products').updateMany({ storeId: T.pro.storeId }, { $set: { sellerId: T.pro.sellerId } });

// ── subscriptions (pro + zero on the Pro plan; free has none) ───────────────
for (const t of [T.pro, T.zero]) {
  await db.collection('sellerplatformsubscriptions').updateOne(
    { storeId: t.storeId },
    { $set: { storeId: t.storeId, sellerId: t.sellerId, platformPlanId: String(plan._id), billingInterval: 'monthly', amountUSD: 29, status: 'active', startedAt: monthStart, trialEndsAt: null, currentPeriodStart: monthStart, currentPeriodEnd: new Date(now.getFullYear(), now.getMonth() + 1, 1), nextBillingDate: new Date(now.getFullYear(), now.getMonth() + 1, 1), isDelete: false, paymentProvider: 'manual', updatedAt: now }, $setOnInsert: { createdAt: now } },
    { upsert: true },
  );
}
await db.collection('sellerplatformsubscriptions').deleteMany({ storeId: T.free.storeId });

// ── rebuild AI data of the three test stores ────────────────────────────────
const ids = [T.pro.storeId, T.free.storeId, T.zero.storeId];
await db.collection('aigenerations').deleteMany({ storeId: { $in: ids } });
await db.collection('aicredittransactions').deleteMany({ storeId: { $in: ids } });
await db.collection('aicreditswallets').deleteMany({ storeId: { $in: ids } });

const COST = { listing_writer: 5, seo_booster: 5, email_campaigns: 5, worksheet_builder: 10, price_optimizer: 10, image_enhancer: 15 };
const products = await db.collection('products').find({ storeId: T.pro.storeId, isDelete: false }).limit(3).toArray();
const prodName = (i) => products[i % Math.max(products.length, 1)]?.name ?? 'Geometry Set (physical)';
const prodId = (i) => products[i % Math.max(products.length, 1)] ? String(products[i % products.length]._id) : null;

const sample = (tool, i) => {
  switch (tool) {
    case 'listing_writer': return {
      input: { productType: ['Maths workbook', 'Physics notes PDF', 'Geometry box', 'Urdu qaida'][i % 4], keywords: ['class 5', 'practice sets', 'answer key'], tone: ['professional', 'friendly', 'academic'][i % 3] },
      output: { title: `Oxford Primary Maths Workbook · Class 5 (Edition ${i + 1})`, description: 'Build strong foundations with 40 chapters of practice sets, worked examples and a full answer key, aligned with the national curriculum.\n\nShort daily exercises keep progress steady without long study sessions.', suggestedTags: ['maths', 'class 5', 'primary', 'workbook', 'answer key'] } };
    case 'seo_booster': return {
      input: { productId: prodId(i), title: prodName(i), currentTags: ['notes', 'physics'] },
      output: { optimizedTitle: 'Class 9 Physics Notes PDF · Matric Board | Solved Examples', optimizedTags: [{ tag: 'class 9 physics', isVerifiedData: false, competition: 'medium' }, { tag: 'matric notes', isVerifiedData: false, competition: 'low' }, { tag: 'physics pdf', isVerifiedData: false, competition: 'high' }], rankingNotes: 'Front-load the class and subject. Keep the title under 70 characters.', lowConfidence: i % 2 === 0, keywordResearch: [] } };
    case 'email_campaigns': return {
      input: { campaignGoal: ['new_arrival', 'promo', 'restock'][i % 3], tone: 'friendly', productIds: [] },
      output: { subject: 'New: Class 9 Physics notes are here', previewText: 'Solved examples and past-paper questions, ready to download.', body: 'Assalam-o-Alaikum!\n\nOur latest Matric physics notes are now available with solved examples and past-paper questions.\n\nTap the link below to take a look.\n\nThank you for learning with us.' } };
    case 'worksheet_builder': return {
      input: { subject: 'Maths', gradeLevel: 'Grade 4', topics: ['fractions'], questionCount: 4, includeAnswerKey: true },
      output: { title: 'Fractions · Grade 4', sections: [{ instructions: 'Choose the correct answer.', questions: [{ prompt: 'Add 3/8 + 2/8 and simplify.', type: 'multiple_choice', choices: ['3/8', '5/8', '1/2', '7/8'], answer: '5/8' }, { prompt: 'Which is the largest fraction?', type: 'multiple_choice', choices: ['1/2', '3/4', '2/3', '1/4'], answer: '3/4' }] }, { instructions: 'Answer in one line.', questions: [{ prompt: 'Write 4/8 in simplest form.', type: 'short_answer', answer: '1/2' }] }] } };
    case 'price_optimizer': return {
      input: { productId: prodId(i), categoryId: baseStore.categoryId, attributes: null },
      output: { suggestedPrice: 12.5, suggestedPriceMin: 9, suggestedPriceMax: 16, comparableListingsSampleSize: 14, lowConfidence: false, externalMarketNote: null, explanation: 'Comparable active listings in this category cluster around the suggested price. The range covers the middle half of those listings.' } };
    default: return {
      input: { imageUrl: 'http://127.0.0.1:3098/seed-before.jpg', enhancementType: 'upscale' },
      output: { enhancedImageUrl: 'http://127.0.0.1:3098/seed-after.jpg', originalImageUrl: 'http://127.0.0.1:3098/seed-before.jpg', note: 'Enhanced with the local test provider.' } };
  }
};

let seq = 0;
const gens = [];
const txns = [];
const add = (t, tool, { status = 'succeeded', when, errorMessage = null, accepted = false } = {}) => {
  const i = seq++;
  const { input, output } = sample(tool, i);
  const _id = new mongoose.Types.ObjectId();
  const at = when ?? ago(15 + i * 12);
  const cost = COST[tool];
  gens.push({ _id, scope: 'seller', sellerId: t.sellerId, storeId: t.storeId, adminId: null, toolType: tool, status, inputPayload: input,
    outputPayload: status === 'succeeded' ? output : null, errorMessage, providerUsed: 'claude', modelUsed: 'local-mock', creditsCharged: status === 'succeeded' ? cost : 0,
    sessionId: new mongoose.Types.ObjectId().toString(), regeneratedFromId: null, productId: input.productId ?? null, accepted, acceptedAt: accepted ? at : null,
    appliedToProduct: false, isCallLog: false, tokensIn: 0, tokensOut: 0, cacheReadTokens: 0, costUsd: 0, latencyMs: 1800, userId: null, createdAt: at, updatedAt: at, __v: 0 });
  txns.push({ _id: new mongoose.Types.ObjectId(), sellerId: t.sellerId, storeId: t.storeId, toolUsed: tool, creditsCharged: cost,
    status: status === 'succeeded' ? 'captured' : status === 'failed' ? 'refunded' : 'held', deducted: true, generationId: String(_id),
    note: status === 'failed' ? `${tool} failed: ${errorMessage}` : null, createdAt: at, updatedAt: at, __v: 0 });
};

// PRO seller, this month: captured credits must add up to 160 (80% of 200).
for (const [tool, n] of [['listing_writer', 7], ['seo_booster', 6], ['email_campaigns', 6], ['worksheet_builder', 4], ['price_optimizer', 1], ['image_enhancer', 1]]) {
  for (let k = 0; k < n; k++) add(T.pro, tool, { accepted: k % 3 === 0 });
}
// last month (not counted in "used this month")
add(T.pro, 'listing_writer', { when: prevMonth(26) });
add(T.pro, 'listing_writer', { when: prevMonth(22) });
add(T.pro, 'seo_booster', { when: prevMonth(18) });
add(T.pro, 'email_campaigns', { when: prevMonth(9) });
// one failed (refunded) and one still running (held)
add(T.pro, 'worksheet_builder', { status: 'failed', when: ago(5), errorMessage: 'The AI provider is busy right now. Please try again.' });
add(T.pro, 'image_enhancer', { status: 'processing', when: ago(1) });

// ZERO seller: 20 captured rows of 10 credits = 200 used of 200.
for (let k = 0; k < 20; k++) add(T.zero, 'worksheet_builder', { when: ago(30 + k * 20) });

const thisMonthCaptured = (t) => txns.filter((x) => x.storeId === t.storeId && x.status === 'captured' && x.createdAt >= monthStart).reduce((s, x) => s + x.creditsCharged, 0);
const held = (t) => txns.filter((x) => x.storeId === t.storeId && x.status === 'held').reduce((s, x) => s + x.creditsCharged, 0);
console.log('pro used this month', thisMonthCaptured(T.pro), 'held', held(T.pro), '| zero used', thisMonthCaptured(T.zero));

await db.collection('aigenerations').insertMany(gens);
await db.collection('aicredittransactions').insertMany(txns);
const mkWallet = (t, allowance, balance) => ({ storeId: t.storeId, sellerId: t.sellerId, balance, monthlyAllowance: allowance, purchasedBalance: 0, lastResetAt: monthStart, lastResetPeriod: period,
  ledger: [{ type: 'reset', amount: allowance, balanceAfter: allowance, reason: 'Monthly allowance reset', createdAt: monthStart }], createdAt: monthStart, updatedAt: now, __v: 0 });
await db.collection('aicreditswallets').insertMany([
  { ...mkWallet(T.pro, 200, 200 - thisMonthCaptured(T.pro) - held(T.pro) + 100), purchasedBalance: 100 },
  mkWallet(T.zero, 200, 0),
  { ...mkWallet(T.free, 0, 0), ledger: [] },
]);

// a buyer with a known password (cart, checkout and library checks on a device)
if (!(await db.collection('users').findOne({ email: 'ai-buyer@edudeen.test' }))) {
  const { _id: _u, ...ub } = (await db.collection('users').findOne({ email: 'buyer@edudeen.test' })) ?? (await db.collection('users').findOne({}));
  await db.collection('users').insertOne({ ...ub, _id: oid('6c0000000000000000000c01'), email: 'ai-buyer@edudeen.test', name: 'AI Buyer', password: pwHash, otp: null, createdAt: now, updatedAt: now });
}
await db.collection('users').updateOne({ email: 'ai-buyer@edudeen.test' }, { $set: { password: pwHash } });

// ── seller orders (inserted straight into the local DB: no checkout, no payment call) ───────────────
// One per Orders tab plus a COD package the seller collects, a free claim and a gift note. Order numbers start
// with AI-ORD- so --wipe can remove exactly these. Store: the pro store; buyer: the local test buyer.
await db.collection('orders').deleteMany({ orderNumber: /^AI-ORD-/ });
const buyerUser = (await db.collection('users').findOne({ email: 'buyer@edudeen.test' })) ?? (await db.collection('users').findOne({}));
const proProducts = await db.collection('products').find({ storeId: T.pro.storeId, isDelete: false }).toArray();
const pickProd = async (type) => {
  const p = proProducts.find((x) => x.productType === type) ?? proProducts[0];
  const v = await db.collection('productvariants').findOne({ productId: String(p._id) });
  return { p, v, price: Number(v?.price ?? 12) };
};
const hoursAgo = (h) => new Date(now.getTime() - h * 3_600_000);
const address = { recipientName: 'Ayesha Khan', phoneNumber: '+920000000001', addressLine1: '12 Garden Road', addressLine2: null, city: 'Karachi', state: 'Sindh', zipCode: '75500', country: 'Pakistan' };
const mkOrder = async (n, o) => {
  const { p, v, price } = await pickProd(o.type ?? 'physical');
  const qty = o.qty ?? 2;
  const unit = o.free ? 0 : price;
  const lineTotal = unit * qty;
  const ship = (o.type ?? 'physical') === 'physical' ? 4 : 0;
  const status = o.status ?? 'pending';
  const created = o.createdAgoH ? hoursAgo(o.createdAgoH) : hoursAgo(5);
  const item = { _id: new mongoose.Types.ObjectId(), productId: String(p._id), variantId: v ? String(v._id) : null, type: o.type ?? 'physical', productType: o.type ?? 'physical', name: p.name, image: null, sku: v?.sku ?? null, options: [], licenseType: null, quantity: qty, price: unit, totalPrice: lineTotal, status,
    cancelledAt: status === 'cancelled' ? hoursAgo(20) : null, cancelledBy: status === 'cancelled' ? 'buyer' : null, cancelReason: status === 'cancelled' ? 'Ordered by mistake' : null, returnStatus: 'none' };
  const sellerOrder = { _id: new mongoose.Types.ObjectId(), sellerId: T.pro.sellerId, storeId: T.pro.storeId, fulfillmentType: o.type ?? 'physical', fulfillmentMode: 'seller', codCollector: o.cod ? 'seller' : null, shippingFee: ship, settlementShippingFee: ship,
    dispatchDays: o.dispatchDays ?? 3, isPaid: !!o.paid, paidAt: o.paid ? hoursAgo(o.paidAgoH ?? 4) : null, codAmount: o.cod ? lineTotal + ship : 0, items: [item], subtotal: lineTotal, status,
    tracking: ['shipped', 'delivered', 'completed'].includes(status) ? { carrier: 'TCS', trackingNumber: `TCS${n}0042`, trackingUrl: null, expectedDeliveryDate: hoursAgo(-48), note: null } : null,
    shipment: null, trackingEvents: [], shippedAt: ['shipped', 'delivered', 'completed'].includes(status) ? hoursAgo(60) : null, deliveredAt: ['delivered', 'completed'].includes(status) ? hoursAgo(24) : null,
    cancelledAt: status === 'cancelled' ? hoursAgo(20) : null, cancelledBy: status === 'cancelled' ? 'buyer' : null, cancelReason: status === 'cancelled' ? 'Ordered by mistake' : null, returnStatus: 'none' };
  const total = lineTotal + ship;
  const orderStatus = status === 'completed' || status === 'delivered' ? 'completed' : status === 'cancelled' ? 'cancelled' : status === 'shipped' ? 'partially_shipped' : status === 'processing' ? 'processing' : 'pending';
  await db.collection('orders').insertOne({
    orderNumber: `AI-ORD-${String(n).padStart(4, '0')}`, userId: String(buyerUser._id), checkoutId: `ai-chk-${n}`, currency: 'USD', fxSnapshots: [], sellerOrders: [sellerOrder],
    shippingAddress: (o.type ?? 'physical') === 'physical' ? address : null, shippingEstimate: null, subtotal: lineTotal, shippingFee: ship, taxAmount: 0, couponDiscountTotal: 0, giftCardDiscountTotal: 0,
    campaignDiscountTotal: 0, autoDiscountTotal: 0, platformSponsoredDiscountTotal: 0, subscriberDiscountTotal: 0, isPremiumOrder: false, premiumDiscountTotal: 0, premiumPlatformDiscountTotal: 0,
    giftMessage: o.gift ?? null, giftWrap: !!o.gift, totalAmount: total, paymentType: o.free ? 'free' : o.cod ? 'cash_on_delivery' : 'stripe',
    paymentStatus: o.free || o.paid ? 'paid' : 'unpaid', isPaid: !!(o.free || o.paid), isFreeClaim: !!o.free, paidAt: o.free || o.paid ? hoursAgo(o.paidAgoH ?? 4) : null,
    orderStatus, hasReturnApproved: false, attributionSource: 'other', isDelete: false, createdAt: created, updatedAt: created, __v: 0 });
};
await mkOrder(1, { status: 'pending', paid: true, paidAgoH: 3, createdAgoH: 4 });                         // needs action, ship-by in the future
await mkOrder(2, { status: 'processing', paid: true, paidAgoH: 120, createdAgoH: 121, dispatchDays: 1 }); // needs action, ship-by overdue
await mkOrder(3, { status: 'shipped', paid: true, createdAgoH: 70 });
await mkOrder(4, { status: 'delivered', paid: true, createdAgoH: 100 });
await mkOrder(5, { status: 'completed', paid: true, createdAgoH: 200 });
await mkOrder(6, { status: 'cancelled', paid: false, createdAgoH: 30 });                                  // cancelled by the buyer: "Ordered by mistake"
await mkOrder(7, { status: 'pending', cod: true, paid: false, createdAgoH: 6 });                          // COD package collected by the seller
await mkOrder(8, { status: 'completed', type: 'digital', free: true, qty: 1, createdAgoH: 8 });          // free claim
await mkOrder(9, { status: 'pending', paid: true, paidAgoH: 2, createdAgoH: 3, gift: 'Happy birthday, Hamza! Hope you enjoy the maths set.' }); // gift note
console.log('seeded orders 9 (AI-ORD-0001 .. 0009) in', T.pro.storeId);

console.log('seeded generations', gens.length, 'transactions', txns.length);
console.log('pro  store', T.pro.storeId, '\nfree store', T.free.storeId, '\nzero store', T.zero.storeId);
process.exit(0);
