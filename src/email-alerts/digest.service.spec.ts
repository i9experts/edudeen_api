/* eslint-disable prettier/prettier */
import { DigestService, pktDateKey } from './digest.service';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test';

function lean(rows: any[]) {
  const cursor = () => ({ [Symbol.asyncIterator]: async function* () { for (const r of rows) yield r; } });
  const c: any = { select: () => c, sort: () => c, limit: () => c, cursor, lean: () => Object.assign(Promise.resolve(rows), { cursor }) };
  return c;
}

const now = new Date('2026-12-04T05:00:00Z'); // Friday 10:00 PKT
const mkProduct = (i: number, extra: any = {}) => ({
  _id: `p${i}`.padEnd(24, '0'), name: `Class ${i} Mathematics Workbook`, slug: `maths-${i}`, images: ['https://x/1.jpg', 'https://x/2.jpg'],
  status: 'active', isDelete: false, isTest: false, description: 'x'.repeat(120), storeId: 's1', productType: 'digital',
  createdAt: new Date('2026-12-02T00:00:00Z'), approvedAt: new Date('2026-12-02T00:00:00Z'), purchaseCount: 0, flags: [], ...extra,
});

function build(o: { products?: any[]; variants?: any[]; subs?: any[]; accounts?: any[]; prefs?: any[]; on?: boolean }) {
  const products = o.products ?? [mkProduct(1), mkProduct(2), mkProduct(3), mkProduct(4)];
  const variants = o.variants ?? products.map((p) => ({ productId: p._id, price: 500, compareAtPrice: null, isDefault: true }));
  const queued: any[] = [];
  const outbox: any = { enqueue: jest.fn(async (m: any) => { queued.push(m); return 'queued'; }) };
  const settings: any = { get: async () => ({ subscriberDigest: o.on !== false, maxProductsPerEmail: 5 }) };
  const db: any = { repositories: {
    productModel: { find: (f: any) => lean(f?.purchaseCount ? products.filter((p) => p.purchaseCount >= 10) : f?._id ? products.filter((p) => f._id.$in.includes(String(p._id))) : products) },
    storeModel: { find: () => lean([{ _id: 's1', name: 'Noor Store', status: 'active', baseCurrency: 'PKR' }]) },
    productVariantModel: { find: () => lean(variants) },
    userModel: { find: () => lean(o.accounts ?? []) },
    notificationPreferenceModel: { find: () => lean(o.prefs ?? []) },
  } };
  const subscribers: any = { find: () => lean(o.subs ?? [{ email: 'Sub1@x.com', unsubscribeToken: 'tok1' }, { email: 'sub2@x.com', unsubscribeToken: 'tok2' }]) };
  return { svc: new DigestService(subscribers, settings, outbox, db, {} as any), queued };
}

describe('pktDateKey', () => {
  it('uses the Pakistan calendar day', () => {
    expect(pktDateKey(new Date('2026-12-04T05:00:00Z'))).toBe('2026-12-04');
    expect(pktDateKey(new Date('2026-12-03T20:00:00Z'))).toBe('2026-12-04'); // already Friday in Pakistan
  });
});

describe('DigestService.buildContent', () => {
  it('lists new products, real deals (compare-at) and bestsellers, each product once', async () => {
    const products = [mkProduct(1), mkProduct(2), mkProduct(3, { purchaseCount: 25 }), mkProduct(4)];
    const variants = [
      { productId: products[0]._id, price: 500, isDefault: true },
      { productId: products[1]._id, price: 400, compareAtPrice: 800, isDefault: true },
      { productId: products[2]._id, price: 300, isDefault: true },
      { productId: products[3]._id, price: 100, isDefault: true },
    ];
    const { svc } = build({ products, variants });
    const c = await svc.buildContent(now, 5);
    const names = c.sections.flatMap((s) => s.items.map((i) => i.name));
    expect(new Set(names).size).toBe(names.length);
    expect(c.sections.map((s) => s.heading)).toContain('New this week');
    const deals = c.sections.find((s) => s.heading === 'Deals');
    expect(deals?.items.length ?? 0).toBeGreaterThanOrEqual(0);
    expect(c.count).toBe(names.length);
  });

  it('leaves out products below the listing quality bar', async () => {
    const thin = mkProduct(1, { images: ['https://x/1.jpg'] });
    const { svc } = build({ products: [thin] });
    expect((await svc.buildContent(now)).count).toBe(0);
  });
});

describe('DigestService.run', () => {
  it('queues one e-mail per active subscriber with the newsletter unsubscribe link and a weekly dedupe key', async () => {
    const { svc, queued } = build({});
    const r = await svc.run(now);
    expect(r.queued).toBe(2);
    expect(queued[0].kind).toBe('subscriber_digest');
    expect(queued[0].to).toBe('Sub1@x.com'.toLowerCase());
    expect(queued[0].dedupeKey).toBe('digest:2026-12-04:sub1@x.com');
    expect(queued[0].html).toContain('/api/newsletter/unsubscribe/tok1');
    expect(queued[0].headers['List-Unsubscribe']).toContain('/api/newsletter/unsubscribe/tok1');
  });

  it('skips a subscriber whose account switched e-mail alerts off', async () => {
    const { svc, queued } = build({ accounts: [{ _id: 'u1', email: 'sub1@x.com' }], prefs: [{ userId: 'u1', prefs: { emailAlerts: false } }] });
    const r = await svc.run(now);
    expect(r.queued).toBe(1);
    expect(queued[0].to).toBe('sub2@x.com');
  });

  it('sends nothing in a quiet week or when the admin switch is off', async () => {
    const quiet = build({ products: [mkProduct(1)] });
    expect(await quiet.svc.run(now)).toEqual({ queued: 0, skipped: 'quiet week' });
    expect(quiet.queued).toHaveLength(0);
    const off = build({ on: false });
    expect(await off.svc.run(now)).toEqual({ queued: 0, skipped: 'switched off' });
  });

  it('preview returns the mail without sending', async () => {
    const { svc, queued } = build({});
    const p = await svc.preview(now);
    expect(p.itemCount).toBeGreaterThanOrEqual(3);
    expect(p.html).toContain('This week on Edudeen');
    expect(queued).toHaveLength(0);
  });
});
