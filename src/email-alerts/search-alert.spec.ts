/* eslint-disable prettier/prettier */
import { formatAlertPrice, groupMatchesByUser, isFreshListing, queryMatchesProduct } from './search-match.util';
import { liveIdsForUpdate, ProductLiveBridge } from './product-live.hooks';
import { SearchAlertService } from './search-alert.service';

const book = { name: 'Class 5 Mathematics Workbook', tags: ['maths', 'ریاضی', 'grade 5'], author: 'A. Khan', publisher: 'Noor Press' };

describe('queryMatchesProduct', () => {
  it('matches when every word is in name / tags / author / publisher', () => {
    expect(queryMatchesProduct('mathematics workbook', book)).toBe(true);
    expect(queryMatchesProduct('noor press', book)).toBe(true);
    expect(queryMatchesProduct('maths', book)).toBe(true);
  });
  it('does not match on a missing word or on the description only', () => {
    expect(queryMatchesProduct('science workbook', book)).toBe(false);
    expect(queryMatchesProduct('quran', book)).toBe(false);
  });
  it('ignores too-short and generic-only searches', () => {
    expect(queryMatchesProduct('ma', book)).toBe(false);
    expect(queryMatchesProduct('book', { name: 'Any book' })).toBe(false);
    expect(queryMatchesProduct('class 5', book)).toBe(false);
    expect(queryMatchesProduct('free pdf', { name: 'Free pdf' })).toBe(false);
  });
  it('still uses the synonym table (Roman Urdu)', () => {
    expect(queryMatchesProduct('maths', { name: 'Mathematics made easy' })).toBe(true);
  });
});

describe('isFreshListing', () => {
  const now = new Date('2026-12-03T00:00:00Z');
  it('approved in the last 2 days = new; approved long ago = not new', () => {
    expect(isFreshListing({ approvedAt: new Date('2026-12-02T00:00:00Z') }, now)).toBe(true);
    expect(isFreshListing({ approvedAt: new Date('2026-10-01T00:00:00Z') }, now)).toBe(false);
  });
  it('never approved: new only if no buyer has seen or bought it', () => {
    expect(isFreshListing({ viewCount: 0, purchaseCount: 0 }, now)).toBe(true);
    expect(isFreshListing({ viewCount: 12, purchaseCount: 0 }, now)).toBe(false);
    expect(isFreshListing({ viewCount: 0, purchaseCount: 3 }, now)).toBe(false);
  });
});

describe('helpers', () => {
  it('formats prices', () => {
    expect(formatAlertPrice(1440, 'PKR')).toBe('Rs 1,440');
    expect(formatAlertPrice(12.5, 'USD')).toBe('$12.50');
    expect(formatAlertPrice(0, 'PKR')).toBe('Free');
  });
  it('groups one entry per person, each product once, capped', () => {
    const g = groupMatchesByUser([
      { userId: 'u1', productId: 'p1', query: 'a' }, { userId: 'u1', productId: 'p1', query: 'b' }, { userId: 'u1', productId: 'p2', query: 'c' },
      { userId: 'u1', productId: 'p3', query: 'd' }, { userId: 'u2', productId: 'p1', query: 'a' },
    ], 2);
    expect(g.get('u1')).toEqual([{ productId: 'p1', query: 'a' }, { productId: 'p2', query: 'c' }]);
    expect(g.get('u2')).toHaveLength(1);
  });
});

describe('liveIdsForUpdate (Product hook)', () => {
  const q = (update: any, filter: any, rows: any[] = [{ _id: 'a1' }, { _id: 'a2' }]) => ({
    getUpdate: () => update, getFilter: () => filter,
    model: { find: jest.fn(() => ({ select: () => ({ limit: () => ({ lean: async () => rows }) }) })) },
  });
  it('reports not-yet-active products an update turns active', async () => {
    const qq = q({ $set: { status: 'active' } }, { _id: 'x' });
    expect(await liveIdsForUpdate(qq)).toEqual(['a1', 'a2']);
    expect(qq.model.find).toHaveBeenCalledWith({ _id: 'x', status: { $ne: 'active' } });
  });
  it('ignores other status changes and plan-restore', async () => {
    expect(await liveIdsForUpdate(q({ $set: { status: 'inactive' } }, {}))).toEqual([]);
    expect(await liveIdsForUpdate(q({ $set: { price: 1 } }, {}))).toEqual([]);
    expect(await liveIdsForUpdate(q({ $set: { status: 'active' }, $unset: { pausedFromStatus: 1 } }, { pausedFromStatus: { $in: ['active'] } }))).toEqual([]);
  });
  it('never throws', async () => {
    expect(await liveIdsForUpdate({ getUpdate: () => { throw new Error('x'); } })).toEqual([]);
  });
});

// ── the service end to end with in-memory fakes ──────────────────────────────────────────────
function chainLean(rows: any[]) {
  const cursor = () => ({ [Symbol.asyncIterator]: async function* () { for (const r of rows) yield r; } });
  // Like a mongoose Query: `.lean()` can be awaited AND still has `.cursor()`.
  const c: any = { select: () => c, sort: () => c, limit: () => c, cursor, lean: () => Object.assign(Promise.resolve(rows), { cursor }) };
  return c;
}

function build(opts: { searches: any[]; users?: any[]; prefs?: any[]; orders?: any[]; counts?: Map<string, number>; product?: any; storeStatus?: string; setting?: boolean; followers?: any[] }) {
  const now = new Date('2026-12-03T12:00:00Z');
  const event = { _id: 'e1', productId: 'p'.padEnd(24, '1'), status: 'new', createdAt: new Date('2026-12-03T11:00:00Z') };
  const product = { _id: event.productId, name: 'Class 5 Mathematics Workbook', slug: 'class-5-maths', tags: ['maths'], images: ['https://x/1.jpg', 'https://x/2.jpg'], status: 'active', isDelete: false, isTest: false, description: 'x'.repeat(120), storeId: 's1', sellerId: 'sel1', approvedAt: new Date('2026-12-03T10:00:00Z'), flags: [], productType: 'digital', ...(opts.product ?? {}) };
  const eventUpdates: any[] = [];
  const eventModel: any = {
    updateMany: jest.fn(async () => ({ modifiedCount: 1 })),
    find: jest.fn(() => chainLean([event])),
    updateOne: jest.fn(async (_f: any, u: any) => { eventUpdates.push(u.$set); return {}; }),
  };
  const queued: any[] = [];
  const outbox: any = { enqueue: jest.fn(async (m: any) => { queued.push(m); return 'queued'; }), countsByUser: jest.fn(async () => opts.counts ?? new Map()) };
  const settings: any = { get: async () => ({ buyerSearchAlerts: opts.setting !== false, maxPerUserPerDay: 1, maxProductsPerEmail: 5, searchWindowDays: 14 }) };
  const db: any = { repositories: {
    productModel: { find: () => chainLean([product]) },
    storeModel: { find: () => chainLean([{ _id: 's1', name: 'Noor Store', status: opts.storeStatus ?? 'active', baseCurrency: 'PKR', sellerId: 'sel1' }]) },
    productVariantModel: { find: () => chainLean([{ productId: product._id, price: 450, isDefault: true, status: 'active' }]) },
    recentSearchModel: { find: () => chainLean(opts.searches) },
    userModel: { find: () => chainLean(opts.users ?? [{ _id: 'u1', email: 'Buyer1@x.com' }]) },
    notificationPreferenceModel: { find: () => chainLean(opts.prefs ?? []) },
    orderModel: { find: () => chainLean(opts.orders ?? []) },
    sellerModel: { find: () => chainLean([{ _id: 'sel1', email: 'owner@x.com' }]) },
    storeFollowerModel: { find: () => chainLean(opts.followers ?? []) },
  } };
  const redis: any = {};
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'test';
  const svc = new SearchAlertService(eventModel, settings, outbox, db, redis);
  return { svc, now, queued, eventUpdates, eventModel, product };
}

describe('SearchAlertService.run: followers of the store', () => {
  const follower = { _id: 'f1', email: 'Fan@x.com', isVerified: true };
  it('e-mails a verified follower once about the new product', async () => {
    const t = build({ searches: [], users: [follower], followers: [{ userId: 'f1' }] });
    const r = await t.svc.run(t.now);
    expect(r.mails).toBe(1);
    expect(t.queued).toHaveLength(1);
    expect(t.queued[0].to).toBe('fan@x.com');
    expect(t.queued[0].subject).toContain('Noor Store');
    expect(t.queued[0].dedupeKey).toMatch(/^fl:f1:/);
    expect(t.queued[0].headers).toBeDefined();
  });
  it('sends nothing by e-mail to an unverified, opted-out, over-limit or store-owner follower', async () => {
    const cases = [
      build({ searches: [], users: [{ ...follower, isVerified: false }], followers: [{ userId: 'f1' }] }),
      build({ searches: [], users: [follower], prefs: [{ userId: 'f1', prefs: { emailAlerts: false } }], followers: [{ userId: 'f1' }] }),
      build({ searches: [], users: [follower], counts: new Map([['f1', 1]]), followers: [{ userId: 'f1' }] }),
      build({ searches: [], users: [{ ...follower, email: 'owner@x.com' }], followers: [{ userId: 'f1' }] }),
    ];
    for (const t of cases) { await t.svc.run(t.now); expect(t.queued).toHaveLength(0); }
  });
  it('does nothing for a store with no followers', async () => {
    const t = build({ searches: [], users: [follower], followers: [] });
    expect((await t.svc.run(t.now)).mails).toBe(0);
  });
});

describe('SearchAlertService.run', () => {
  it('e-mails a buyer whose saved search matches the new product, with a product link and unsubscribe', async () => {
    const t = build({ searches: [{ userId: 'u1', query: 'maths workbook' }, { userId: 'u9', query: 'quran' }] });
    const r = await t.svc.run(t.now);
    expect(r.mails).toBe(1);
    expect(t.queued).toHaveLength(1);
    const m = t.queued[0];
    expect(m.to).toBe('buyer1@x.com');
    expect(m.kind).toBe('search_alert');
    expect(m.html).toContain('/product/class-5-maths');
    expect(m.html).toContain('Rs 450');
    expect(m.html).toContain('/api/alerts/unsubscribe/');
    expect(m.headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
    expect(t.eventUpdates.some((u) => u.status === 'done' && u.notified === 1)).toBe(true);
  });

  it('does not e-mail someone who opted out, is at the daily limit, already bought it, or owns the store', async () => {
    const searches = [{ userId: 'u1', query: 'maths workbook' }];
    expect((await build({ searches, prefs: [{ userId: 'u1', prefs: { emailAlerts: false } }] }).svc.run(new Date('2026-12-03T12:00:00Z'))).mails).toBe(0);
    expect((await build({ searches, counts: new Map([['u1', 1]]) }).svc.run(new Date('2026-12-03T12:00:00Z'))).mails).toBe(0);
    expect((await build({ searches, orders: [{ userId: 'u1', sellerOrders: [{ items: [{ productId: 'p'.padEnd(24, '1') }] }] }] }).svc.run(new Date('2026-12-03T12:00:00Z'))).mails).toBe(0);
    expect((await build({ searches, users: [{ _id: 'u1', email: 'OWNER@x.com' }] }).svc.run(new Date('2026-12-03T12:00:00Z'))).mails).toBe(0);
  });

  it('skips a product that is not live / not new / on an inactive store, and says why', async () => {
    const a = build({ searches: [{ userId: 'u1', query: 'maths workbook' }], product: { status: 'inactive' } });
    expect((await a.svc.run(a.now)).mails).toBe(0);
    expect(a.eventUpdates[0]).toEqual(expect.objectContaining({ status: 'skipped', reason: 'not live' }));
    const b = build({ searches: [{ userId: 'u1', query: 'maths workbook' }], product: { approvedAt: new Date('2026-01-01') } });
    await b.svc.run(b.now);
    expect(b.eventUpdates[0].reason).toBe('not a new listing');
    const c = build({ searches: [{ userId: 'u1', query: 'maths workbook' }], storeStatus: 'suspended' });
    await c.svc.run(c.now);
    expect(c.eventUpdates[0].reason).toBe('store not active');
    const d = build({ searches: [{ userId: 'u1', query: 'maths workbook' }], product: { images: ['https://x/1.jpg'] } });
    await d.svc.run(d.now);
    expect(d.eventUpdates[0].reason).toBe('listing too thin');
  });

  it('does nothing while the admin switch is off', async () => {
    const t = build({ searches: [{ userId: 'u1', query: 'maths workbook' }], setting: false });
    const r = await t.svc.run(t.now);
    expect(r.mails).toBe(0);
    expect(t.queued).toHaveLength(0);
    expect(t.eventModel.find).not.toHaveBeenCalled(); // events stay 'new' and wait
  });

  it('record() stores one event per valid product id and the bridge points at it', async () => {
    const t = build({ searches: [] });
    t.eventModel.bulkWrite = jest.fn(async () => ({}));
    await t.svc.record(['a'.repeat(24), 'a'.repeat(24), 'not-an-id']);
    expect(t.eventModel.bulkWrite).toHaveBeenCalledTimes(1);
    expect((t.eventModel.bulkWrite as jest.Mock).mock.calls[0][0]).toHaveLength(1);
    t.svc.onModuleInit();
    expect(ProductLiveBridge.handler).toEqual(expect.any(Function));
  });
});
