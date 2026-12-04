/* eslint-disable prettier/prettier */
import {
  addMonths, anomaly, classifyChannel, deviceOf, funnelRows, monthsBetween, normaliseTerm, pktDay, ragStatus, referrerHost, retentionMatrix, windowFrom,
} from './growth.util';
import { GrowthTrackingService } from './growth-tracking.service';
import { GrowthAnalyticsService } from './growth-analytics.service';
import { GrowthOpsService } from './growth-ops.service';
import { permissionForRequest } from '../staff/permissions';

describe('channel classification', () => {
  it('reads UTM tags first, then the referrer', () => {
    expect(classifyChannel({ source: 'google', medium: 'cpc' })).toBe('google_ads');
    expect(classifyChannel({ gclid: 'abc', referrer: 'https://www.google.com/' })).toBe('google_ads');
    expect(classifyChannel({ referrer: 'https://www.google.com.pk/' })).toBe('google_search');
    expect(classifyChannel({ source: 'facebook', medium: 'social' })).toBe('facebook');
    expect(classifyChannel({ fbclid: 'x' })).toBe('facebook');
    expect(classifyChannel({ referrer: 'https://l.instagram.com/' })).toBe('instagram');
    expect(classifyChannel({ source: 'whatsapp' })).toBe('whatsapp');
    expect(classifyChannel({ referrer: 'https://wa.me/' })).toBe('whatsapp');
    expect(classifyChannel({ medium: 'email', source: 'brevo' })).toBe('email');
    expect(classifyChannel({ referrer: 'https://www.bing.com/' })).toBe('other_search');
    expect(classifyChannel({ referrer: 'https://t.co/abc' })).toBe('other_social');
    expect(classifyChannel({ source: 'school-flyer', campaign: 'back-to-school' })).toBe('campaign');
    expect(classifyChannel({ referrer: 'https://someblog.pk/post' })).toBe('referral');
    expect(classifyChannel({ referrer: 'https://www.edudeen.com/c/science' })).toBe('direct');
    expect(classifyChannel({})).toBe('direct');
  });

  it('keeps only the referrer host (paths can carry private tokens)', () => {
    expect(referrerHost('https://www.example.com/reset?token=secret')).toBe('example.com');
    expect(referrerHost('not a url')).toBe('');
  });

  it('device and search term', () => {
    expect(deviceOf('Mozilla/5.0 (Linux; Android 14; SM-A145F) Mobile Safari')).toBe('mobile');
    expect(deviceOf('Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)')).toBe('tablet');
    expect(deviceOf('Mozilla/5.0 (Windows NT 10.0; Win64; x64)')).toBe('desktop');
    expect(normaliseTerm('  Class 5   SCIENCE book!! ')).toBe('class 5 science book');
    expect(normaliseTerm('اردو قاعدہ')).toBe('اردو قاعدہ');
  });
});

describe('dates and windows', () => {
  it('Pakistan-time days, months and windows', () => {
    expect(pktDay(new Date('2026-12-03T20:00:00Z'))).toBe('2026-12-04');
    expect(addMonths('2026-11', 3)).toBe('2027-02');
    expect(monthsBetween('2026-11', '2027-02')).toBe(3);
    const w = windowFrom({ from: '2020-01-01', to: '2099-12-31' }, 30, 90);
    expect(w.to).toBe(pktDay()); // never in the future
    expect((Date.parse(w.to) - Date.parse(w.from)) / 86400000).toBe(89); // at most 90 days
    expect(windowFrom({ from: '2026-11-01', to: '2026-11-10' }).from).toBe('2026-11-01');
  });

  it('the report week is the last full Monday to Sunday', () => {
    const w = GrowthAnalyticsService.weekRange(1, new Date('2026-12-03T06:00:00Z')); // Thursday
    expect(w.startDay).toBe('2026-11-23');
    expect(GrowthAnalyticsService.weekRange(2, new Date('2026-12-03T06:00:00Z')).startDay).toBe('2026-11-16');
    expect(w.end.getTime() - w.start.getTime()).toBe(7 * 86400000 - 1);
  });
});

describe('funnel, cohorts, targets, alerts', () => {
  it('funnel rates from the previous step and from the start', () => {
    const rows = funnelRows({ visit: 1000, product_view: 400, add_to_cart: 100, checkout_start: 50, purchase: 20 });
    expect(rows.map((r) => r.step)).toEqual(['visit', 'product_view', 'add_to_cart', 'checkout_start', 'purchase']);
    expect(rows[1].fromPrevious).toBeCloseTo(0.4);
    expect(rows[4].fromStart).toBeCloseTo(0.02);
    expect(rows[2].dropOff).toBe(300);
    expect(funnelRows({ visit: 0, product_view: 0, add_to_cart: 0, checkout_start: 0, purchase: 0 })[3].fromPrevious).toBe(0);
  });

  it('retention: first active month is the cohort; future months are empty, not zero', () => {
    const activity = new Map<string, Set<string>>([
      ['a', new Set(['2026-09', '2026-10', '2026-12'])],
      ['b', new Set(['2026-09'])],
      ['c', new Set(['2026-11', '2026-12'])],
    ]);
    const m = retentionMatrix(activity, '2026-12', 4);
    expect(m.map((r) => r.cohort)).toEqual(['2026-09', '2026-11']);
    expect(m[0]).toMatchObject({ size: 2, cells: [1, 0.5, 0, 0.5, null] });
    expect(m[1].cells).toEqual([1, 1, null, null, null]);
  });

  it('target status follows the pace of the month; lower-is-better flips', () => {
    expect(ragStatus(500, 1000, 0.5)).toBe('green');
    expect(ragStatus(450, 1000, 0.5)).toBe('amber');
    expect(ragStatus(300, 1000, 0.5)).toBe('red');
    expect(ragStatus(0.02, 0.025, 0.5, false, false)).toBe('red'); // a rate is not pro-rated
    expect(ragStatus(4, 5, 0.5, true, false)).toBe('green');        // cost per buyer under target
    expect(ragStatus(6, 5, 0.5, true, false)).toBe('red');
    expect(ragStatus(10, null, 0.5)).toBe('none');
  });

  it('an alert needs a real drop against a big enough usual level', () => {
    expect(anomaly(2, [10, 12, 9, 11], { direction: 'drop', pct: 0.5, minBaseline: 3 })).toMatchObject({ expected: 10.5 });
    expect(anomaly(8, [10, 12, 9, 11], { direction: 'drop', pct: 0.5, minBaseline: 3 })).toBeNull();
    expect(anomaly(0, [1, 2, 1, 0], { direction: 'drop', pct: 0.5, minBaseline: 3 })).toBeNull(); // too small to mean anything
    expect(anomaly(9, [3, 4, 4, 3], { direction: 'rise', pct: 1, minBaseline: 2 })).not.toBeNull();
    expect(anomaly(5, [4], { direction: 'drop', pct: 0.5, minBaseline: 1 })).toBeNull(); // not enough history
  });
});

describe('event intake', () => {
  function svc(order: any = null) {
    const inserted: any[] = [];
    const events: any = { insertMany: jest.fn(async (docs: any[]) => { inserted.push(...docs); return docs; }) };
    const searches: any = { updateOne: jest.fn(async () => ({})) };
    const acquisitions: any = { updateOne: jest.fn(async () => ({ upsertedCount: 1 })) };
    const db: any = { repositories: {
      orderModel: { findOne: jest.fn(() => ({ select: () => ({ lean: async () => order }) })) },
      productModel: { find: jest.fn(() => ({ select: () => ({ lean: () => Promise.resolve([{ _id: '64b000000000000000000001', categoryId: '64b0000000000000000000c1', storeId: '64b0000000000000000000s1'.replace('s', '5') }]) }) })) },
    } };
    const fx: any = { convert: jest.fn(async (a: number, from: string) => (from === 'PKR' ? a / 280 : a)) };
    return { s: new GrowthTrackingService(events, searches, acquisitions, db, fx), inserted, searches, acquisitions };
  }
  const UA = 'Mozilla/5.0 (Linux; Android 14) Mobile';

  it('stores valid events with the session channel, device and place; drops unknown types and bad ids', async () => {
    const { s, inserted } = svc();
    const n = await s.ingest({
      vid: 'visitor_abc123', sid: 'session_xyz789',
      ctx: { source: 'facebook', medium: 'social', campaign: 'Back-To-School', city: 'Lahore', country: 'pk' },
      events: [
        { type: 'page_view', path: '/' },
        { type: 'product_view', productId: '64b000000000000000000001', categoryId: 'not-an-id' },
        { type: 'search', term: '  Class 5 SCIENCE ', results: 12 },
        { type: 'hack', path: '/' },
      ],
    }, UA, null);
    expect(n).toBe(3);
    expect(inserted[0]).toMatchObject({ channel: 'facebook', campaign: 'back-to-school', device: 'mobile', city: 'Lahore', country: 'PK' });
    // a bad category id is dropped, then filled from the product itself
    expect(inserted[1]).toMatchObject({ productId: '64b000000000000000000001', categoryId: '64b0000000000000000000c1', storeId: '64b000000000000000000051' });
    expect(inserted[2]).toMatchObject({ term: 'class 5 science', results: 12 });
    expect(inserted[0].expireAt.getTime() - inserted[0].at.getTime()).toBe(90 * 86400000);
  });

  it('refuses a batch without valid visitor/session ids', async () => {
    const { s } = svc();
    expect(await s.ingest({ vid: 'x', sid: 'session_xyz789', events: [{ type: 'page_view' }] }, UA, null)).toBe(0);
  });

  it('a purchase is valued from the real order in USD; unknown or old orders are not counted', async () => {
    const recent = { _id: '64b0000000000000000000aa', totalAmount: 2800, currency: 'PKR', userId: 'u1', createdAt: new Date(), isFreeClaim: false };
    const a = svc(recent);
    await a.s.ingest({ vid: 'visitor_abc123', sid: 'session_xyz789', events: [{ type: 'purchase', orderId: '64b0000000000000000000aa' }] }, UA, null);
    expect(a.inserted[0]).toMatchObject({ orderId: '64b0000000000000000000aa', valueUSD: 10, uid: 'u1' });
    const old = svc({ ...recent, createdAt: new Date(Date.now() - 3 * 86400000) });
    expect(await old.s.ingest({ vid: 'visitor_abc123', sid: 'session_xyz789', events: [{ type: 'purchase', orderId: '64b0000000000000000000aa' }] }, UA, null)).toBe(0);
    const none = svc(null);
    expect(await none.s.ingest({ vid: 'visitor_abc123', sid: 'session_xyz789', events: [{ type: 'purchase', orderId: 'nope' }] }, UA, null)).toBe(0);
  });

  it('counts searches with zero results separately; ignores one-letter searches', async () => {
    const { s, searches } = svc();
    await s.logSearch('Physics Class 9', 0);
    expect(searches.updateOne.mock.calls[0][0]).toMatchObject({ term: 'physics class 9' });
    expect(searches.updateOne.mock.calls[0][1]).toEqual({ $inc: { searches: 1, zeroResults: 1 } });
    await s.logSearch('a', 3);
    expect(searches.updateOne).toHaveBeenCalledTimes(1);
  });

  it('records the first channel of an account once', async () => {
    const { s, acquisitions } = svc();
    expect(await s.recordAcquisition('u1', 'user', { ctx: { source: 'google', medium: 'cpc', landing: '/c/science' } }, UA)).toBe(true);
    expect(acquisitions.updateOne.mock.calls[0][1].$setOnInsert).toMatchObject({ channel: 'google_ads', landingPath: '/c/science' });
    expect(await s.recordAcquisition('u1', 'admin', {}, UA)).toBe(false);
  });
});

describe('targets and spend', () => {
  function ops() {
    const targets: any = { find: jest.fn(() => ({ lean: async () => [] })), updateOne: jest.fn(async () => ({})), deleteOne: jest.fn(async () => ({})) };
    const spend: any = { create: jest.fn(async (d: any) => d) };
    const fx: any = { convert: jest.fn(async (a: number) => a / 280) };
    const o = new GrowthOpsService(targets, spend, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, fx, undefined);
    return { o, targets, spend };
  }
  it('a percent target typed as 3 is stored as 3%; a blank removes it; unknown metrics are refused', async () => {
    const { o, targets } = ops();
    await o.setTargets('a1', { month: '2026-12', targets: { conversion_rate: 3, gmv: 50000, orders: '' } });
    expect(targets.updateOne.mock.calls.find((c: any[]) => c[0].metric === 'conversion_rate')[1].$set.value).toBeCloseTo(0.03);
    expect(targets.deleteOne).toHaveBeenCalledWith({ month: '2026-12', metric: 'orders' });
    await expect(o.setTargets('a1', { month: '2026-12', targets: { vanity: 1 } })).rejects.toThrow(/Unknown metric/);
    await expect(o.setTargets('a1', { month: '12-2026', targets: {} })).rejects.toThrow(/YYYY-MM/);
  });
  it('spend is stored in USD with the original amount', async () => {
    const { o, spend } = ops();
    await o.addSpend('a1', { month: '2026-12', channel: 'facebook', amount: 28000, currency: 'pkr', campaign: 'Winter Sale' });
    expect(spend.create.mock.calls[0][0]).toMatchObject({ amount: 28000, currency: 'PKR', amountUSD: 100, campaign: 'winter sale' });
    await expect(o.addSpend('a1', { month: '2026-12', channel: 'direct', amount: 5 })).rejects.toThrow(/channel/);
  });
});

describe('permissions', () => {
  it('reading growth needs analytics.view; changing it needs growth.manage', () => {
    expect(permissionForRequest('GET', '/api/admin/growth/cockpit')).toBe('analytics.view');
    expect(permissionForRequest('PUT', '/api/admin/growth/targets')).toBe('growth.manage');
    expect(permissionForRequest('POST', '/api/admin/growth/spend')).toBe('growth.manage');
  });
});
