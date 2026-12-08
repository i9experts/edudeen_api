/* eslint-disable prettier/prettier */
import { BadRequestException } from '@nestjs/common';
import { DEFAULT_TRUST_SETTINGS, advanceAmountPKR, allocateAdvance, cashAfterAdvance, needsAdvance, normaliseSettings } from './trust.util';
import { TrustAdvanceService } from './trust-advance.service';
import { codDueFor } from '../dispatch/rider.util';
import { packageCodAmount } from '../accounting/cod/cod.util';
import { classifyCharge, postBalanceTxn } from '../accounting/stripe/stripe.rules';
import { postSellerTx } from '../accounting/posting/posting.rules';
import { SOURCE_TYPES, SEED_ACCOUNTS } from '../accounting/accounting.constants';

describe('Advance: amounts and settings', () => {
  it('is a share of the order, at least the minimum, never more than half', () => {
    expect(advanceAmountPKR(10000)).toBe(2000); // 20%
    expect(advanceAmountPKR(1000)).toBe(300); // minimum
    expect(advanceAmountPKR(400)).toBe(200); // capped at half
    expect(advanceAmountPKR(0)).toBe(0);
  });

  it('splits over packages by cash due, whole units, the last takes the rounding', () => {
    expect(allocateAdvance(1000, [{ key: 'a', due: 3000 }, { key: 'b', due: 1000 }])).toEqual([{ key: 'a', amount: 750 }, { key: 'b', amount: 250 }]);
    expect(allocateAdvance(1001, [{ key: 'a', due: 1 }, { key: 'b', due: 1 }, { key: 'c', due: 1 }]).reduce((s, x) => s + x.amount, 0)).toBe(1001);
    expect(allocateAdvance(500, [{ key: 'a', due: 0 }])).toEqual([{ key: 'a', amount: 0 }]);
  });

  it('only the configured levels pay an advance', () => {
    expect(needsAdvance('high')).toBe(true);
    expect(needsAdvance('medium')).toBe(false);
    const cfg = normaliseSettings({ advance: { levels: ['medium', 'high', 'low'], percent: 30, payWithinHours: 12 } }, DEFAULT_TRUST_SETTINGS);
    expect(cfg.advance.levels).toEqual(['medium', 'high']);
    expect(cfg.advance.payWithinHours).toBe(12);
    expect(() => normaliseSettings({ advance: { percent: 80 } })).toThrow(BadRequestException);
    expect(needsAdvance('high', normaliseSettings({ advance: { enabled: false } }))).toBe(false);
  });
});

describe('Advance: the cash collected at the door', () => {
  const single = { paymentType: 'cash_on_delivery', isPaid: false, totalAmount: 5250, sellerOrders: [{}] };
  const multi = { paymentType: 'cash_on_delivery', isPaid: false, totalAmount: 9000, sellerOrders: [{}, {}] };
  it('rider, courier statement and helpers all subtract the advance', () => {
    expect(cashAfterAdvance(5250, 1050)).toBe(4200);
    expect(codDueFor(single, { isPaid: false, advancePaid: 1050 })).toBe(4200);
    expect(codDueFor(multi, { isPaid: false, codAmount: 6000, advancePaid: 1200 })).toBe(4800);
    expect(codDueFor(single, { isPaid: false })).toBe(5250);
    expect(packageCodAmount(single, { advancePaid: 1050 })).toBe(4200);
    expect(packageCodAmount(multi, { codAmount: 3000, advancePaid: 0 })).toBe(3000);
  });
});

describe('Advance: books', () => {
  it('has a Customer advances account and source types', () => {
    expect(SEED_ACCOUNTS.find((a) => a.code === '2050')).toMatchObject({ type: 'liability' });
    expect(SOURCE_TYPES).toEqual(expect.arrayContaining(['cod_advance', 'cod_advance_applied', 'cod_advance_refund', 'cod_advance_kept']));
  });
  it('card advances are recognised by Stripe metadata and booked to Customer advances (refunds back out)', () => {
    const cls = classifyCharge({ chargeId: 'ch_1', paymentIntentId: 'pi_1', destination: null, metadata: { purpose: 'cod_advance' } }, { planCharges: new Set(), addonCharges: new Set(), marketplacePIs: new Map() });
    expect(cls).toBe('cod_advance');
    const paid: any = postBalanceTxn({ btxId: 'txn_1', type: 'charge', amount: 1050, currency: 'pkr', created: new Date(), classification: cls }, { payoutBank: '1010' });
    expect(paid.post.lines).toEqual([expect.objectContaining({ accountCode: '1100', debit: 1050 }), expect.objectContaining({ accountCode: '2050', credit: 1050 })]);
    const back: any = postBalanceTxn({ btxId: 'txn_2', type: 'refund', amount: -1050, currency: 'pkr', created: new Date(), classification: cls }, { payoutBank: '1010' });
    expect(back.post.lines).toEqual([expect.objectContaining({ accountCode: '2050', debit: 1050 }), expect.objectContaining({ accountCode: '1100', credit: 1050 })]);
  });
  it('an advance credited to a seller clears Customer advances, not an expense', () => {
    const r: any = postSellerTx({ _id: 't', storeId: 's1', type: 'adjustment', amount: 1050, currency: 'PKR', status: 'completed', referenceId: 'o1', referenceType: 'order', metadata: { codAdvance: true }, createdAt: new Date() });
    expect(r.post.lines).toEqual([expect.objectContaining({ accountCode: '2050', debit: 1050 }), expect.objectContaining({ accountCode: '2000', credit: 1050 })]);
  });
});

// ── service ────────────────────────────────────────────────────────────────

function make(o: { advance?: any; order?: any; gateway?: any; cfg?: any } = {}) {
  let adv: any = o.advance ? { ...o.advance } : null;
  const orderUpdates: any[] = [];
  const journals: any[] = [];
  const credits: any[] = [];
  const released: any[] = [];
  const cancels: any[] = [];
  const cases: any[] = [];
  const notified: any[] = [];
  const order = o.order ?? {
    _id: 'o1', orderNumber: '1001', userId: 'u1', paymentType: 'cash_on_delivery', isPaid: false, currency: 'PKR', totalAmount: 10000,
    adminHold: { onHold: true, heldBy: 'system:trust-advance' }, orderStatus: 'pending',
    sellerOrders: [{ _id: 'so1', storeId: 's1', sellerId: 'x1', codAmount: 6000, codCollector: 'platform', status: 'pending' }, { _id: 'so2', storeId: 's2', sellerId: 'x2', codAmount: 4000, codCollector: 'seller', status: 'pending' }],
  };
  const doc = () => adv && Object.assign(adv, { save: async () => adv, markModified: () => undefined, history: adv.history ?? [] });
  const advanceModel: any = {
    create: jest.fn(async (d: any) => { adv = { _id: 'a1', ...d }; return adv; }),
    findOne: jest.fn((q: any) => {
      const hit = adv && (!q.status || q.status === adv.status) ? doc() : null;
      return Object.assign(Promise.resolve(hit), { lean: async () => hit, select: () => ({ lean: async () => hit }) });
    }),
    findById: jest.fn(() => Object.assign(Promise.resolve(doc()), { lean: async () => adv })),
    findOneAndUpdate: jest.fn((q: any, u: any) => {
      const ok = adv && (!q.status || (q.status.$in ? q.status.$in.includes(adv.status) : q.status === adv.status));
      if (ok) Object.assign(adv, u.$set);
      return { lean: async () => (ok ? adv : null) };
    }),
    updateOne: jest.fn(async (q: any, u: any) => {
      const em = q.packages?.$elemMatch;
      if (em) {
        const p = adv.packages.find((x: any) => x.sellerOrderId === em.sellerOrderId && x.outcome === em.outcome);
        if (!p) return { modifiedCount: 0 };
        p.outcome = u.$set['packages.$.outcome'];
        return { modifiedCount: 1 };
      }
      if (q.status && !(q.status.$in ? q.status.$in.includes(adv.status) : adv.status === q.status)) return { modifiedCount: 0 };
      if (u.$set) Object.assign(adv, u.$set);
      return { modifiedCount: 1 };
    }),
    find: jest.fn(() => ({ limit: () => ({ lean: async () => [] }), select: () => ({ limit: () => ({ lean: async () => [] }) }) })),
    db: { models: {} },
  };
  const caseModel: any = { create: jest.fn(async (d: any) => { cases.push(d); return d; }), updateMany: jest.fn(async () => ({})), findOne: () => ({ sort: () => ({ select: () => ({ lean: async () => ({ _id: 'c1' }) }) }) }) };
  const trust: any = { getSettings: async () => o.cfg ?? DEFAULT_TRUST_SETTINGS, notifyTeam: jest.fn(async () => undefined) };
  const repositories: any = {
    orderModel: {
      findById: () => Object.assign(Promise.resolve(order), { lean: async () => order, select: () => ({ lean: async () => order }) }),
      updateOne: jest.fn(async (...a: any[]) => { orderUpdates.push(a); return { modifiedCount: 1 }; }),
    },
    userModel: { findById: () => ({ select: () => ({ lean: async () => ({ name: 'Bilal', email: 'b@example.com' }) }) }) },
  };
  const fx = { convert: async (n: number) => n };
  const notifications = { notify: jest.fn(async (n: any) => { notified.push(n); }) };
  const gateway = o.gateway ?? { stripeClient: { refunds: { create: jest.fn(async () => ({ id: 're_1' })) } } };
  const moduleRef: any = {
    get: (cls: any) => ({
      AccountingService: { postJournal: jest.fn(async (j: any) => { journals.push(j); return { entry: { _id: 'j' }, duplicate: false }; }) },
      FinanceService: { creditCodAdvance: jest.fn(async (c: any) => { credits.push(c); return { txId: 't', already: false }; }) },
      AdminOrderActionsService: { release: jest.fn(async (...a: any[]) => { released.push(a); }) },
      OrdersService: { cancelOrder: jest.fn(async (...a: any[]) => { cancels.push(a); }) },
    })[cls.name],
  };
  const svc = new TrustAdvanceService(advanceModel, caseModel, trust, { repositories } as any, fx as any, notifications as any, { log: jest.fn(async () => true) } as any, moduleRef, gateway, { getPlatformTransferDetails: async () => ({ accountNumber: '123' }) } as any, undefined, undefined);
  return { svc, get adv() { return adv; }, order, orderUpdates, journals, credits, released, cancels, cases, notified, trust, gateway };
}

const t: any = { assessment: { score: 60, level: 'high', reasons: [] }, phone: '+923001234567', city: 'Lahore', advance: { amountPKR: 2000 } };

describe('TrustAdvanceService.create', () => {
  it('requests an advance split by cash due, holds the order and tells the buyer', async () => {
    const m = make();
    const adv = await m.svc.create({ ...m.order, adminHold: null }, t);
    expect(adv.amount).toBe(2000);
    expect(adv.packages.map((p: any) => p.amount)).toEqual([1200, 800]);
    expect(m.orderUpdates[1][1].$set.adminHold).toMatchObject({ onHold: true, heldBy: 'system:trust-advance' });
    expect(m.cases[0]).toMatchObject({ waitingFor: 'advance', orderId: 'o1' });
    expect(m.notified[0]).toMatchObject({ recipientId: 'u1', data: { link: '/pay-advance/o1' } });
  });
});

const paidAdvance = (status = 'requested', method: string | null = null) => ({
  _id: 'a1', orderId: 'o1', orderNumber: '1001', userId: 'u1', currency: 'PKR', amount: 2000, amountPKR: 2000, orderTotal: 10000, status, method,
  dueBy: new Date(Date.now() + 3600_000), history: [], stripePaymentIntentId: method === 'card' ? 'pi_1' : null,
  packages: [
    { sellerOrderId: 'so1', storeId: 's1', sellerId: 'x1', amount: 1200, codCollector: 'platform', outcome: null },
    { sellerOrderId: 'so2', storeId: 's2', sellerId: 'x2', amount: 800, codCollector: 'seller', outcome: null },
  ],
});

describe('TrustAdvanceService.markPaid', () => {
  it('records the advance on each package, books a bank receipt, releases the order — once', async () => {
    const m = make({ advance: paidAdvance() });
    expect(await m.svc.markPaid('a1', { method: 'jazzcash', by: 'jazzcash', providerRef: 'JC1' })).toBe(true);
    const set = m.orderUpdates[0][1].$set;
    expect(set).toMatchObject({ 'codAdvance.status': 'paid', 'sellerOrders.0.advancePaid': 1200, 'sellerOrders.1.advancePaid': 800 });
    expect(m.journals[0]).toMatchObject({ source: { type: 'cod_advance', id: 'a1' } });
    expect(m.journals[0].lines).toEqual([expect.objectContaining({ accountCode: '1010', debit: 2000 }), expect.objectContaining({ accountCode: '2050', credit: 2000 })]);
    expect(m.released).toHaveLength(1);
    expect(await m.svc.markPaid('a1', { method: 'jazzcash', by: 'jazzcash' })).toBe(false);
  });

  it('card: no journal here (the Stripe settlement books it)', async () => {
    const m = make({ advance: paidAdvance() });
    await m.svc.markPaid('a1', { method: 'card', by: 'stripe', stripePaymentIntentId: 'pi_9' });
    expect(m.journals).toHaveLength(0);
  });

  it('a hosted callback for the wrong amount is not accepted', async () => {
    const m = make({ advance: { ...paidAdvance(), providerTxnRef: 'ADV1', method: 'jazzcash' } });
    m.adv.lean = undefined;
    const r = await m.svc.handleHostedCallback('jazzcash', { valid: true, success: true, txnRef: 'ADV1', amountMinor: 100, providerRef: 'x' });
    expect(r.outcome).toBe('failed');
    expect(m.adv.status).toBe('requested');
  });
});

describe('TrustAdvanceService.settle', () => {
  it('Edudeen-collected package clears COD receivable; seller-collected package credits the seller; never twice', async () => {
    const m = make({ advance: paidAdvance('paid', 'bank') });
    await m.svc.settle('o1');
    await m.svc.settle('o1');
    expect(m.journals).toHaveLength(1);
    expect(m.journals[0]).toMatchObject({ source: { type: 'cod_advance_applied', id: 'a1:so1' } });
    expect(m.journals[0].lines).toEqual([expect.objectContaining({ accountCode: '2050', debit: 1200 }), expect.objectContaining({ accountCode: '1110', credit: 1200 })]);
    expect(m.credits).toEqual([expect.objectContaining({ storeId: 's2', amount: 800, sellerOrderId: 'so2' })]);
    expect(m.adv.packages.map((p: any) => p.outcome)).toEqual(['applied', 'applied']);
  });

  it('nothing to settle before the advance is paid', async () => {
    const m = make({ advance: paidAdvance('requested') });
    await m.svc.settle('o1');
    expect(m.journals).toHaveLength(0);
    expect(m.credits).toHaveLength(0);
  });
});

describe('TrustAdvanceService cancellations and refusals', () => {
  it('unpaid advance on a cancelled order is closed', async () => {
    const m = make({ advance: paidAdvance('requested'), order: { _id: 'o1', orderStatus: 'cancelled', sellerOrders: [] } });
    await m.svc.onCancelled('o1', ['so1', 'so2']);
    expect(m.adv.status).toBe('cancelled');
  });

  it('paid by card: a fully cancelled package is refunded to the card', async () => {
    const order = { _id: 'o1', userId: 'u1', orderNumber: '1001', orderStatus: 'pending', sellerOrders: [{ _id: 'so1', status: 'cancelled' }, { _id: 'so2', status: 'pending' }] };
    const m = make({ advance: paidAdvance('paid', 'card'), order });
    await m.svc.onCancelled('o1', ['so1', 'so2']);
    expect(m.gateway.stripeClient.refunds.create).toHaveBeenCalledWith(expect.objectContaining({ payment_intent: 'pi_1', amount: 120000 }), expect.anything());
    expect(m.adv.packages.map((p: any) => p.outcome)).toEqual(['refunded', null]);
  });

  it('paid by bank: flagged for the team to refund by hand', async () => {
    const order = { _id: 'o1', userId: 'u1', orderNumber: '1001', orderStatus: 'cancelled', sellerOrders: [{ _id: 'so1', status: 'cancelled' }, { _id: 'so2', status: 'cancelled' }] };
    const m = make({ advance: paidAdvance('paid', 'bank'), order });
    await m.svc.onCancelled('o1', ['so1', 'so2']);
    expect(m.adv.packages.map((p: any) => p.outcome)).toEqual(['refund_due', 'refund_due']);
    expect(m.trust.notifyTeam).toHaveBeenCalled();
  });

  it('refused parcel: the advance is kept (Edudeen ships: shipping income; seller ships: credited to the seller)', async () => {
    const m = make({ advance: paidAdvance('paid', 'bank') });
    await m.svc.onReturned('o1', 'so1');
    await m.svc.onReturned('o1', 'so2');
    expect(m.journals[0]).toMatchObject({ source: { type: 'cod_advance_kept' } });
    expect(m.journals[0].lines[1]).toMatchObject({ accountCode: '4300', credit: 1200 });
    expect(m.credits[0]).toMatchObject({ storeId: 's2', amount: 800, kept: true });
  });
});

describe('COD advance: card option follows STRIPE_CHECKOUT_ENABLED', () => {
  const saved = { f: process.env.STRIPE_CHECKOUT_ENABLED, j: process.env.JAZZCASH_MERCHANT_ID, jp: process.env.JAZZCASH_PASSWORD, js: process.env.JAZZCASH_INTEGRITY_SALT };
  const restore = (k: string, v: string | undefined) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; };
  afterEach(() => {
    restore('STRIPE_CHECKOUT_ENABLED', saved.f); restore('JAZZCASH_MERCHANT_ID', saved.j);
    restore('JAZZCASH_PASSWORD', saved.jp); restore('JAZZCASH_INTEGRITY_SALT', saved.js);
  });
  const withJazzCash = () => { process.env.JAZZCASH_MERCHANT_ID = 'm'; process.env.JAZZCASH_PASSWORD = 'p'; process.env.JAZZCASH_INTEGRITY_SALT = 's'; };

  it('flag off (default): no card, even with a Stripe client; hosted rails unchanged', async () => {
    delete process.env.STRIPE_CHECKOUT_ENABLED;
    withJazzCash();
    const m = make();
    const r = await m.svc.methods('PKR');
    expect(r.card).toBe(false);
    expect(r.hosted).toContain('jazzcash');
    expect(await m.svc.anyMethod('PKR')).toBe(true);
  });
  it('flag off and nothing else configured: no method at all', async () => {
    delete process.env.STRIPE_CHECKOUT_ENABLED;
    const m = make();
    expect((await m.svc.methods('PKR')).card).toBe(false);
  });
  it('flag off: payByCard is refused with 400 before reaching Stripe', async () => {
    delete process.env.STRIPE_CHECKOUT_ENABLED;
    const m = make();
    await expect(m.svc.payByCard('u1', 'o1')).rejects.toMatchObject({ status: 400, message: 'Card payments are not available' });
  });
  it('flag on: card is offered when a Stripe client exists', async () => {
    process.env.STRIPE_CHECKOUT_ENABLED = 'true';
    const m = make();
    expect((await m.svc.methods('PKR')).card).toBe(true);
  });
  it('flag on but no Stripe client: no card', async () => {
    process.env.STRIPE_CHECKOUT_ENABLED = 'true';
    const m = make({ gateway: { stripeClient: undefined } });
    expect((await m.svc.methods('PKR')).card).toBe(false);
  });
});
