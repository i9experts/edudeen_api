/* eslint-disable prettier/prettier */
import { SellerDigestService, sellerStatsHtml } from './seller-digest.service';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test';
const now = new Date('2026-12-04T05:05:00Z');

function lean(rows: any[]) {
  const cursor = () => ({ [Symbol.asyncIterator]: async function* () { for (const r of rows) yield r; } });
  const c: any = { select: () => c, sort: () => c, limit: () => c, cursor, lean: () => Object.assign(Promise.resolve(rows), { cursor }) };
  return c;
}

function build(o: { vis?: any[]; ord?: any[]; term?: any[]; ev?: any[]; searches?: any[]; liveByStore?: any[]; matchCount?: number; sellers?: any[]; prefs?: any[]; on?: boolean; stores?: any[] } = {}) {
  const queued: any[] = [];
  const outbox: any = { enqueue: jest.fn(async (m: any) => { queued.push(m); return 'queued'; }) };
  const settings: any = { get: async () => ({ sellerDigest: o.on !== false }) };
  const db: any = { repositories: {
    orderModel: { aggregate: async () => o.ord ?? [] },
    recentSearchModel: { aggregate: async () => o.searches ?? [] },
    productModel: {
      countDocuments: jest.fn(async () => o.matchCount ?? 0),
      find: () => lean([{ _id: 'p1', storeId: 's1' }]),
      aggregate: async () => o.liveByStore ?? [{ _id: 's1', n: 3 }],
    },
    storeModel: { find: () => lean(o.stores ?? [{ _id: 's1', name: 'Noor Store', sellerId: 'sel1', baseCurrency: 'PKR' }]) },
    sellerModel: { find: () => lean(o.sellers ?? [{ _id: 'sel1', email: 'owner@x.com' }]) },
    notificationPreferenceModel: { find: () => lean(o.prefs ?? []) },
  } };
  const visits: any = { aggregate: async () => o.vis ?? [] };
  const terms: any = { aggregate: async () => o.term ?? [] };
  const events: any = { find: () => lean(o.ev ?? []) };
  return { svc: new SellerDigestService(visits, terms, events, settings, outbox, db, {} as any), queued };
}

describe('sellerStatsHtml', () => {
  it('shows the numbers, escapes text and never names a buyer', () => {
    const html = sellerStatsHtml({ visits: 42, orders: 3, value: 4500, reach: 5, topTerms: [{ term: '<img src=x>', visits: 7 }] }, 'PKR', ['class 9 chemistry']);
    expect(html).toContain('42');
    expect(html).toContain('Rs 4,500');
    expect(html).toContain('5</strong> buyers');
    expect(html).not.toContain('<img src=x>');
    expect(html).toContain('class 9 chemistry');
    expect(html).toContain('No buyer is identified');
  });
  it('omits empty parts', () => {
    const html = sellerStatsHtml({ visits: 0, orders: 0, value: 0, reach: 0, topTerms: [] }, 'PKR', []);
    expect(html).not.toContain('e-mailed about');
    expect(html).not.toContain('nobody has them');
  });
});

describe('SellerDigestService', () => {
  it('collects visits, orders, search terms and reach per store', async () => {
    const { svc } = build({
      vis: [{ _id: 's1', n: 40 }], ord: [{ _id: 's1', orders: 2, value: 3000 }],
      term: [{ _id: { s: 's1', t: 'maths' }, n: 9 }], ev: [{ productId: 'p1', notified: 4 }],
    });
    const w = (await svc.weekStats(now)).get('s1')!;
    expect(w).toEqual({ visits: 40, orders: 2, value: 3000, reach: 4, topTerms: [{ term: 'maths', visits: 9 }] });
  });

  it('unmet demand = searched by 3+ buyers, meaningful, and matches no live product', async () => {
    const searches = [{ _id: 'quran tajweed advanced', users: 5 }, { _id: 'book', users: 9 }];
    const none = build({ searches, matchCount: 0 });
    expect(await none.svc.unmetDemand(now)).toEqual(['quran tajweed advanced']); // "book" is generic
    const found = build({ searches, matchCount: 2 });
    expect(await found.svc.unmetDemand(now)).toEqual([]);
  });

  it('queues one weekly mail per store with the seller unsubscribe link and a weekly dedupe key', async () => {
    const { svc, queued } = build({ vis: [{ _id: 's1', n: 10 }] });
    const r = await svc.run(now);
    expect(r.queued).toBe(1);
    expect(queued[0]).toEqual(expect.objectContaining({ kind: 'seller_digest', to: 'owner@x.com', role: 'seller', userId: 'sel1', dedupeKey: 'seller-digest:2026-12-04:s1' }));
    expect(queued[0].html).toContain('/api/alerts/unsubscribe/');
    expect(queued[0].subject).toContain('10 visits');
    expect(queued[0].headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
  });

  it('skips stores with no live product, opted-out sellers, and stores with nothing to report', async () => {
    expect((await build({ vis: [{ _id: 's1', n: 10 }], liveByStore: [] }).svc.run(now)).queued).toBe(0);
    expect((await build({ vis: [{ _id: 's1', n: 10 }], prefs: [{ userId: 'sel1', prefs: { emailAlerts: false } }] }).svc.run(now)).queued).toBe(0);
    expect((await build({}).svc.run(now)).queued).toBe(0); // no visits, orders, reach or opportunities
  });

  it('is off when the admin switch is off', async () => {
    expect(await build({ on: false, vis: [{ _id: 's1', n: 10 }] }).svc.run(now)).toEqual({ queued: 0, skipped: 'switched off' });
  });
});
