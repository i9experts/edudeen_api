/* eslint-disable prettier/prettier */
import { BadRequestException } from '@nestjs/common';
import {
  DEFAULT_RATE_CARD, cleanPlace, deviceFromUserAgent, instalmentsFor, isAllowedAssetUrl, isArCode, newArCode, normaliseItem, normalisePages, normaliseRateCard,
  normaliseQuote, pagesSignature, payableInstalment, pktDay, roundMoney, statusAfterApproval, statusAfterPayment, stripeUnitAmount,
} from './ar.util';
import { permissionForRequest } from '../staff/permissions';
import { ArService } from './ar.service';

const IMG = 'https://res.cloudinary.com/demo/image/upload/v1/ar/p1.jpg';
const GLB = 'https://res.cloudinary.com/demo/raw/upload/v1/ar/heart.glb';

describe('AR quote maths', () => {
  it('rounds PKR to rupees and USD to cents; Stripe gets the smallest unit', () => {
    expect(roundMoney(1234.6, 'PKR')).toBe(1235);
    expect(roundMoney(10.005, 'USD')).toBeCloseTo(10.01, 2);
    expect(stripeUnitAmount(1500)).toBe(150000);
    expect(stripeUnitAmount(19.99)).toBe(1999);
  });

  it('totals the lines and validates the form', () => {
    const q = normaliseQuote({ currency: 'pkr', lines: [{ label: 'Setup', qty: 1, unitPrice: 20000 }, { label: 'AR page', qty: 12, unitPrice: 4500 }], advancePercent: 50 });
    expect(q.currency).toBe('PKR');
    expect(q.total).toBe(74000);
    expect(q.validDays).toBe(14);
    expect(() => normaliseQuote({ currency: 'EUR', lines: [{ label: 'x', qty: 1, unitPrice: 1 }] })).toThrow(BadRequestException);
    expect(() => normaliseQuote({ currency: 'USD', lines: [] })).toThrow(/at least one line/);
    expect(() => normaliseQuote({ currency: 'USD', lines: [{ label: '', qty: 1, unitPrice: 1 }] })).toThrow(/description/);
    expect(() => normaliseQuote({ currency: 'USD', lines: [{ label: 'x', qty: 0, unitPrice: 1 }] })).toThrow(/quantity/);
    expect(() => normaliseQuote({ currency: 'USD', lines: [{ label: 'x', qty: 1, unitPrice: 1 }], advancePercent: 100 })).toThrow(/Advance/);
  });

  it('splits into advance + balance that add up exactly; free quotes have no payments', () => {
    expect(instalmentsFor(74000, 0, 'PKR')).toEqual([{ key: 'full', amount: 74000 }]);
    expect(instalmentsFor(74001, 50, 'PKR')).toEqual([{ key: 'advance', amount: 37001 }, { key: 'balance', amount: 37000 }]);
    const usd = instalmentsFor(99.99, 30, 'USD');
    expect(usd[0].amount + usd[1].amount).toBeCloseTo(99.99, 2);
    expect(instalmentsFor(0, 50, 'USD')).toEqual([]);
  });
});

describe('AR status rules', () => {
  const paid = (k: string) => ({ key: k, status: 'paid' });
  const due = (k: string) => ({ key: k, status: 'due' });

  it('first payment starts production; the balance after approval makes it live', () => {
    expect(statusAfterPayment('accepted', [paid('advance'), due('balance')])).toBe('in_production');
    expect(statusAfterPayment('accepted', [paid('full')])).toBe('in_production');
    expect(statusAfterPayment('in_review', [paid('advance'), paid('balance')])).toBe('in_review');
    expect(statusAfterPayment('approved', [paid('advance'), paid('balance')])).toBe('live');
    expect(statusAfterPayment('approved', [paid('advance'), due('balance')])).toBe('approved');
  });

  it('approval goes live only when everything is paid', () => {
    expect(statusAfterApproval([paid('advance'), paid('balance')])).toBe('live');
    expect(statusAfterApproval([paid('advance'), due('balance')])).toBe('approved');
    expect(statusAfterApproval([])).toBe('live');
  });

  it('the balance can only be paid after the advance; a pending bank transfer blocks a second payment', () => {
    expect(payableInstalment([due('advance'), due('balance')], 'balance').ok).toBe(false);
    expect(payableInstalment([due('advance'), due('balance')], 'advance').ok).toBe(true);
    expect(payableInstalment([paid('advance'), due('balance')], 'balance').ok).toBe(true);
    expect(payableInstalment([{ key: 'full', status: 'submitted' }], 'full').reason).toMatch(/being checked/);
    expect(payableInstalment([{ key: 'full', status: 'rejected' }], 'full').ok).toBe(true);
    expect(payableInstalment([paid('full')], 'full').ok).toBe(false);
    expect(payableInstalment([paid('full')], 'nope').ok).toBe(false);
  });
});

describe('AR content validation', () => {
  it('codes are 8 safe characters', () => {
    for (let i = 0; i < 50; i++) expect(isArCode(newArCode())).toBe(true);
    expect(isArCode('ABCDEFGH')).toBe(false);
    expect(isArCode('abc1efgh')).toBe(false); // 1 is excluded (looks like l)
  });

  it('only https assets on our media host are accepted', () => {
    expect(isAllowedAssetUrl(IMG)).toBe(true);
    expect(isAllowedAssetUrl('http://res.cloudinary.com/x.jpg')).toBe(false);
    expect(isAllowedAssetUrl('https://evil.example.com/x.glb')).toBe(false);
    expect(isAllowedAssetUrl('javascript:alert(1)')).toBe(false);
  });

  it('clamps positions and sizes, fills defaults, and rejects broken items', () => {
    const m = normaliseItem({ type: 'model', url: GLB, u: 5, v: -1, scale: 99 }, 'P1');
    expect(m).toMatchObject({ type: 'model', u: 1, v: 0, scale: 5, animate: true, spin: false });
    expect(() => normaliseItem({ type: 'model', url: 'https://x.com/a.glb' }, 'P1')).toThrow(/3D model/);
    const l = normaliseItem({ type: 'label', text: 'Heart', u: 0.2, v: 0.3, tu: 0.5, tv: 0.5, color: 'red' }, 'P1');
    expect(l).toMatchObject({ text: 'Heart', tu: 0.5, tv: 0.5, color: '#1E3A8A' });
    expect(normaliseItem({ type: 'label', textUr: 'دل' }, 'P1').tu).toBeNull();
    expect(() => normaliseItem({ type: 'label' }, 'P1')).toThrow(/needs text/);
    expect(() => normaliseItem({ type: 'quiz', questions: [{ q: 'Q', options: ['a'], answer: 0 }] }, 'P1')).toThrow(/2 to 4/);
    expect(() => normaliseItem({ type: 'quiz', questions: [{ q: 'Q', options: ['a', 'b'], answer: 2 }] }, 'P1')).toThrow(/right answer/);
    expect(() => normaliseItem({ type: 'script' }, 'P1')).toThrow(/unknown/);
  });

  it('pages keep their ids, and the signature changes when an image or the order changes', () => {
    const pages = normalisePages([
      { id: 'page_aaaa', imageUrl: IMG, width: 1000, height: 1400, items: [{ type: 'audio', url: GLB.replace('.glb', '.mp3') }] },
      { id: 'page_bbbb', imageUrl: IMG.replace('p1', 'p2'), items: [] },
    ]);
    expect(pages.map((p) => p.id)).toEqual(['page_aaaa', 'page_bbbb']);
    expect(pages[1].name).toBe('Page 2');
    const sig = pagesSignature(pages);
    expect(pagesSignature([pages[1], pages[0]])).not.toBe(sig);
    expect(pagesSignature([{ ...pages[0], imageUrl: IMG.replace('p1', 'p9') }, pages[1]])).not.toBe(sig);
    expect(() => normalisePages([{ id: 'page_aaaa', imageUrl: IMG }, { id: 'page_aaaa', imageUrl: IMG }])).toThrow(/duplicate/);
    expect(() => normalisePages([{ imageUrl: 'https://x.com/p.jpg' }])).toThrow(/page image/);
  });
});

describe('AR scans', () => {
  it('device, day and place', () => {
    expect(deviceFromUserAgent('Mozilla/5.0 (Linux; Android 14; SM-A145F) Mobile')).toBe('android');
    expect(deviceFromUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X)')).toBe('iphone');
    expect(deviceFromUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64)')).toBe('desktop');
    expect(pktDay(new Date('2026-12-03T20:00:00Z'))).toBe('2026-12-04'); // 1 am in Pakistan
    expect(cleanPlace('Lahore<script>')).toBe('Lahorescript');
    expect(cleanPlace('  Dera   Ghazi Khan ')).toBe('Dera Ghazi Khan');
    expect(cleanPlace('کراچی')).toBe('کراچی');
  });

  it('staff need ar.view to read and ar.manage to change', () => {
    expect(permissionForRequest('GET', '/api/admin/ar')).toBe('ar.view');
    expect(permissionForRequest('POST', '/api/admin/ar/64b000000000000000000001/quote')).toBe('ar.manage');
    expect(permissionForRequest('GET', '/api/admin/archive')).not.toBe('ar.view');
  });
});

// ── Service flows with an in-memory project ────────────────────────────────

function makeService(project: any, opts: { plan?: any; sub?: any } = {}) {
  const doc: any = {
    ...project,
    history: project.history ?? [], messages: project.messages ?? [], payments: project.payments ?? [],
    markModified: jest.fn(), save: jest.fn(async () => doc), toObject: () => ({ ...doc }),
  };
  const lean = (v: any) => ({ lean: async () => v, select: () => ({ lean: async () => v }) });
  const arModel: any = {
    findOne: jest.fn(() => ({ then: (r: any) => Promise.resolve(doc).then(r), select: () => ({ lean: async () => doc }) })),
    findById: jest.fn(() => ({ select: () => ({ lean: async () => doc }), then: (r: any) => Promise.resolve(doc).then(r), lean: async () => doc })),
    updateOne: jest.fn(async (filter: any, update: any) => {
      const key = filter?.payments?.$elemMatch?.key;
      const inst = doc.payments.find((x: any) => x.key === key && x.status !== 'paid');
      if (!inst) return { modifiedCount: 0 };
      for (const [k, v] of Object.entries(update.$set)) inst[k.replace('payments.$.', '')] = v;
      return { modifiedCount: 1 };
    }),
    exists: jest.fn(async () => null),
    countDocuments: jest.fn(async () => 0),
  };
  const scanModel: any = { updateOne: jest.fn(async () => ({})) };
  const db: any = {
    repositories: {
      storeModel: { findOne: jest.fn(() => lean({ _id: 'store1', name: 'Paper Co', sellerId: 'seller1' })), findById: jest.fn(() => lean({ name: 'Paper Co', slug: 'paper-co' })) },
      adminModel: { find: jest.fn(() => ({ select: () => ({ lean: async () => [{ _id: 'owner1', isStaff: false }] }) })), findById: jest.fn(() => lean({ name: 'Ayesha' })) },
      sellerModel: { findById: jest.fn(() => lean({ email: 's@example.com' })) },
      productModel: { exists: jest.fn(async () => true) },
    },
  };
  const notify = jest.fn(async () => undefined);
  const entitlements: any = { getActivePlanForStore: jest.fn(async () => (opts.plan ? { plan: opts.plan, subscription: opts.sub ?? { status: 'active' } } : null)) };
  let settingsDoc: any = null;
  const settingsModel: any = {
    findOne: jest.fn(() => ({ lean: async () => settingsDoc })),
    updateOne: jest.fn(async (_f: any, u: any) => { settingsDoc = { ...(settingsDoc ?? {}), ...u.$set, updatedAt: new Date() }; return { acknowledged: true }; }),
  };
  const svc = new ArService(arModel, scanModel, { find: jest.fn(() => ({ select: () => ({ lean: async () => [] }) })) } as any, settingsModel, db,
    { log: jest.fn(async () => true) } as any, { notify } as any, { stripeClient: undefined } as any, entitlements, undefined, undefined);
  return { svc, doc, arModel, scanModel, settingsModel, notify, entitlements };
}

const SELLER = 'seller1';
const STORE = '64b000000000000000000001';
const ID = '64b0000000000000000000aa';

describe('ArService', () => {
  it('only paid plans can request AR', async () => {
    const free = makeService({}, { plan: { name: 'Free', isFree: true } });
    expect((await free.svc.eligibility(STORE)).eligible).toBe(false);
    const lapsed = makeService({}, { plan: { name: 'Pro', isFree: false }, sub: { status: 'expired' } });
    expect((await lapsed.svc.eligibility(STORE)).reason).toMatch(/not active/);
    const pro = makeService({}, { plan: { name: 'Pro', isFree: false }, sub: { status: 'trialing' } });
    expect((await pro.svc.eligibility(STORE)).eligible).toBe(true);
  });

  it('accepting a 50% quote creates advance + balance and waits for the advance', async () => {
    const { svc, doc } = makeService({
      _id: ID, storeId: STORE, sellerId: SELLER, title: 'Science 5', status: 'quoted',
      quote: { currency: 'PKR', total: 74000, advancePercent: 50, validUntil: new Date(Date.now() + 86400000), lines: [] },
    });
    await svc.sellerAcceptQuote(SELLER, STORE, ID);
    expect(doc.status).toBe('accepted');
    expect(doc.payments.map((p: any) => [p.key, p.amount, p.status])).toEqual([['advance', 37000, 'due'], ['balance', 37000, 'due']]);
  });

  it('an expired quote cannot be accepted', async () => {
    const { svc } = makeService({ _id: ID, storeId: STORE, sellerId: SELLER, status: 'quoted', quote: { currency: 'USD', total: 10, advancePercent: 0, validUntil: new Date(Date.now() - 1000) } });
    await expect(svc.sellerAcceptQuote(SELLER, STORE, ID)).rejects.toThrow(/expired/);
  });

  it('a payment is recorded once: the advance starts production, a repeat webhook changes nothing', async () => {
    const { svc, doc, notify } = makeService({
      _id: ID, storeId: STORE, sellerId: SELLER, title: 'Science 5', status: 'accepted',
      payments: [{ key: 'advance', amount: 37000, currency: 'PKR', status: 'due' }, { key: 'balance', amount: 37000, currency: 'PKR', status: 'due' }],
    });
    expect(await svc.markPaid(ID, 'advance', { method: 'card', by: 'stripe' })).toBe(true);
    expect(doc.status).toBe('in_production');
    expect(await svc.markPaid(ID, 'advance', { method: 'card', by: 'stripe' })).toBe(false);
    await new Promise((r) => setImmediate(r));
    expect(notify).toHaveBeenCalled();
  });

  it('approval with the balance unpaid waits; paying the balance then goes live', async () => {
    const { svc, doc } = makeService({
      _id: ID, storeId: STORE, sellerId: SELLER, title: 'Science 5', status: 'in_review',
      payments: [{ key: 'advance', amount: 1, currency: 'USD', status: 'paid' }, { key: 'balance', amount: 1, currency: 'USD', status: 'due' }],
    });
    await svc.sellerApprove(SELLER, STORE, ID);
    expect(doc.status).toBe('approved');
    await svc.markPaid(ID, 'balance', { method: 'bank', by: 'admin1' });
    expect(doc.status).toBe('live');
    expect(doc.liveAt).toBeInstanceOf(Date);
  });

  it('card payment is refused with a clear message when Stripe is not set up', async () => {
    const { svc } = makeService({ _id: ID, storeId: STORE, sellerId: SELLER, status: 'accepted', payments: [{ key: 'full', amount: 5, currency: 'USD', status: 'due' }] });
    await expect(svc.sellerPayByCard(SELLER, STORE, ID, { instalment: 'full' })).rejects.toThrow(/bank transfer/);
  });

  it('the viewer only serves live projects, or a valid preview link, and only with fresh targets', async () => {
    const pages = [{ id: 'page_aaaa', name: 'Heart', imageUrl: IMG, width: 1000, height: 1400, items: [] }];
    const base = { _id: ID, code: 'abcdefgh', storeId: STORE, title: 'Science 5', pages, previewToken: 'tok', contentVersion: 3 };
    const inProd = makeService({ ...base, status: 'in_review', targets: { url: GLB, signature: pagesSignature(pages) } });
    expect((await inProd.svc.viewerManifest('abcdefgh')).data).toMatchObject({ available: false, reason: 'not_live' });
    const preview = (await inProd.svc.viewerManifest('abcdefgh', 'tok')).data as any;
    expect(preview).toMatchObject({ available: true, preview: true });
    expect(preview.pages[0].aspect).toBeCloseTo(1.4);
    expect((await inProd.svc.viewerManifest('abcdefgh', 'wrong')).data).toMatchObject({ available: false });
    const stale = makeService({ ...base, status: 'live', targets: { url: GLB, signature: 'old' } });
    expect((await stale.svc.viewerManifest('abcdefgh')).data).toMatchObject({ available: false, reason: 'not_ready' });
    const paused = makeService({ ...base, status: 'paused', targets: { url: GLB, signature: pagesSignature(pages) } });
    expect((await paused.svc.viewerManifest('abcdefgh')).data).toMatchObject({ reason: 'paused' });
    await expect(inProd.svc.viewerManifest('../etc')).rejects.toThrow(/does not exist/);
  });

  it('scans are rolled up per day/page/place/device; unknown pages are ignored', async () => {
    const pages = [{ id: 'page_aaaa', imageUrl: IMG }];
    const { svc, scanModel, arModel } = makeService({ _id: ID, code: 'abcdefgh', status: 'live', pages });
    await svc.recordScan('abcdefgh', { event: 'open', city: 'Lahore', country: 'pk' }, 'Mozilla/5.0 (Linux; Android 14) Mobile');
    expect(scanModel.updateOne.mock.calls[0][0]).toMatchObject({ event: 'open', pageId: '', city: 'Lahore', country: 'PK', device: 'android' });
    expect(arModel.updateOne).toHaveBeenCalledWith({ _id: ID }, { $inc: { scanCount: 1 } });
    await svc.recordScan('abcdefgh', { event: 'page', pageId: 'nope' }, 'x');
    expect(scanModel.updateOne).toHaveBeenCalledTimes(1);
    await svc.recordScan('abcdefgh', { event: 'page', pageId: 'page_aaaa' }, 'x');
    expect(scanModel.updateOne).toHaveBeenCalledTimes(2);
  });
});

describe('AR and store team members', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { memberRequirement } = require('../store-team/permissions');
  it('members can look at AR projects but only the owner can request, accept or pay', () => {
    expect(memberRequirement('GET', '/api/store/64b000000000000000000001/ar')).toEqual({ need: null });
    expect(memberRequirement('POST', '/api/store/64b000000000000000000001/ar').denied).toMatch(/owner only/);
    expect(memberRequirement('POST', '/api/store/64b000000000000000000001/ar/64b0000000000000000000aa/pay/card').denied).toMatch(/owner only/);
    expect(memberRequirement('PATCH', '/api/store/64b000000000000000000001/arabic-page').denied).toBeUndefined();
  });
});

describe('AR rate card and discounts', () => {
  it('allows a discount line but never a total below zero', () => {
    const q = normaliseQuote({ currency: 'PKR', lines: [{ label: 'AR page', qty: 10, unitPrice: 5000 }, { label: 'Launch discount', qty: 1, unitPrice: -5000 }] });
    expect(q.total).toBe(45000);
    expect(() => normaliseQuote({ currency: 'PKR', lines: [{ label: 'AR page', qty: 1, unitPrice: 1000 }, { label: 'Discount', qty: 1, unitPrice: -2000 }] })).toThrow(/Discounts/);
  });

  it('normalises the rate card: units, blank prices, rounding, unique ids, defaults', () => {
    const c = normaliseRateCard({
      items: [
        { id: 'page', label: ' AR page ', unit: 'page', pricePKR: '4500.4', priceUSD: 16.999, auto: true },
        { id: 'page', label: 'Video', unit: 'item', pricePKR: '', priceUSD: null },
      ],
      advancePercent: '40', validDays: '',
    });
    expect(c.items[0]).toEqual({ id: 'page', label: 'AR page', unit: 'page', pricePKR: 4500, priceUSD: 17, auto: true });
    expect(c.items[1]).toMatchObject({ id: 'pagex', pricePKR: null, priceUSD: null, auto: false });
    expect(c).toMatchObject({ advancePercent: 40, validDays: 14, note: '' });
    expect(() => normaliseRateCard({ items: [{ label: 'x', unit: 'month' }] })).toThrow(/per project/);
    expect(() => normaliseRateCard({ items: [{ label: '', unit: 'item' }] })).toThrow(/name/);
    expect(() => normaliseRateCard({ items: [{ label: 'x', unit: 'item', pricePKR: -1 }] })).toThrow(/PKR/);
    expect(() => normaliseRateCard({ items: [], advancePercent: 100 })).toThrow(/advance/);
    expect(() => normaliseRateCard({ items: Array.from({ length: 31 }, () => ({ label: 'x', unit: 'item' })) })).toThrow(/At most/);
  });

  it('serves the starter card until one is saved, then the saved one', async () => {
    const { svc, settingsModel } = makeService({});
    const first = await svc.getRateCard();
    expect(first.data.saved).toBe(false);
    expect(first.data.items.map((i) => i.id)).toEqual(DEFAULT_RATE_CARD.items.map((i) => i.id));
    first.data.items[0].label = 'changed';
    expect(DEFAULT_RATE_CARD.items[0].label).toBe('Setup and design');
    const saved = await svc.setRateCard('admin1', { items: [{ label: 'AR page', unit: 'page', pricePKR: 5000, auto: true }], advancePercent: 30, validDays: 21 });
    expect(settingsModel.updateOne).toHaveBeenCalledWith({ key: 'default' }, expect.anything(), { upsert: true });
    expect(saved.data).toMatchObject({ saved: true, advancePercent: 30, validDays: 21 });
    expect(saved.data.items).toHaveLength(1);
  });

  it('rate card is read with ar.view and changed with ar.manage', () => {
    expect(permissionForRequest('GET', '/api/admin/ar/rate-card')).toBe('ar.view');
    expect(permissionForRequest('PUT', '/api/admin/ar/rate-card')).toBe('ar.manage');
  });
});
