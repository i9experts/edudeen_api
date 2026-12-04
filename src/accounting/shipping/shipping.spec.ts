/* eslint-disable prettier/prettier, @typescript-eslint/require-await, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call -- mock-heavy test */
import { ConflictException, ForbiddenException } from '@nestjs/common';
import { POSTING_ACCOUNTS as A } from '../accounting.constants';
import { normaliseLines, round2 } from '../accounting.util';
import { postSellerTx, type PostingDraft } from '../posting/posting.rules';
import {
  detectInvoiceColumns, extractInvoiceLines, invoiceJournalLines, invoicePaymentLines, invoiceTotals, matchInvoiceLines, platformShippingSkip,
  postPlatformShipping, postPlatformShippingReversal, shippingPnl, shippingRecognitionDate, type InvoiceParcel, type ShipOrder, type ShipPackage,
} from './shipping.util';
import { ShippingIncomeService } from './shipping-income.service';
import { CourierInvoiceService } from './courier-invoice.service';

const D = (s: string) => new Date(`${s}T10:00:00Z`);
const sum = (lines: any[], k: 'debit' | 'credit') => round2(lines.reduce((s, l) => s + (l[k] ?? 0), 0));
const post = (r: any): PostingDraft => { if (!('post' in r)) throw new Error(`expected a journal, got skip: ${r.skip}`); return r.post; };
const line = (d: { lines: any[] }, code: string, side: 'debit' | 'credit') => round2(d.lines.filter((l) => l.accountCode === code).reduce((s, l) => s + (l[side] ?? 0), 0));

const order = (over: Partial<ShipOrder> = {}): ShipOrder => ({ _id: 'o1', orderNumber: '1001', userId: 'u1', currency: 'PKR', paymentType: 'stripe', updatedAt: D('2026-08-12'), ...over });
const pkg = (over: Partial<ShipPackage> = {}): ShipPackage => ({
  _id: 'so1', storeId: 's1', fulfillmentType: 'physical', fulfillmentMode: 'platform', codCollector: null, shippingFee: 250, status: 'delivered', deliveredAt: D('2026-08-10'), ...over,
});

describe('who keeps the buyer\'s shipping', () => {
  it('Edudeen keeps it when it ships, or when its courier collects COD', () => {
    expect(platformShippingSkip(order(), pkg())).toBeNull();
    expect(platformShippingSkip(order({ paymentType: 'cash_on_delivery' }), pkg({ fulfillmentMode: 'seller', codCollector: 'platform' }))).toBeNull();
  });
  it('the seller keeps it when they ship it themselves', () => {
    expect(platformShippingSkip(order(), pkg({ fulfillmentMode: 'seller' }))).toMatch(/seller ships/);
    expect(platformShippingSkip(order({ paymentType: 'cash_on_delivery' }), pkg({ fulfillmentMode: 'seller', codCollector: 'seller' }))).toMatch(/seller ships/);
    // codCollector 'platform' only matters on COD orders
    expect(platformShippingSkip(order({ paymentType: 'stripe' }), pkg({ fulfillmentMode: 'seller', codCollector: 'platform' }))).toMatch(/seller ships/);
  });
  it('free shipping, digital packages, free orders and Connect payments post nothing', () => {
    expect(platformShippingSkip(order(), pkg({ shippingFee: 0 }))).toMatch(/no shipping/);
    expect(platformShippingSkip(order(), pkg({ fulfillmentType: 'digital' }))).toMatch(/digital/);
    expect(platformShippingSkip(order({ paymentType: 'free' }), pkg())).toMatch(/free order/);
    expect(platformShippingSkip(order(), pkg({ settledViaConnect: true }))).toMatch(/Connect/);
  });
});

describe('shipping income journal', () => {
  it('is booked when the package is delivered, on the delivery date', () => {
    expect(shippingRecognitionDate(order(), pkg({ status: 'shipped' }))).toBeNull();
    expect(shippingRecognitionDate(order(), pkg({ status: 'processing' }))).toBeNull();
    expect(shippingRecognitionDate(order(), pkg())?.toISOString()).toBe(D('2026-08-10').toISOString());
    expect(shippingRecognitionDate(order(), pkg({ status: 'completed', deliveredAt: null, paidAt: D('2026-08-11') }))?.toISOString()).toBe(D('2026-08-11').toISOString());
    expect(shippingRecognitionDate(order(), pkg({ status: 'completed', deliveredAt: null }))?.toISOString()).toBe(D('2026-08-12').toISOString());
  });

  it('card: Dr Stripe clearing / Cr Shipping income, in the order currency, buyer as party', () => {
    const d = post(postPlatformShipping(order({ currency: 'usd' }), pkg({ shippingFee: 3.5 })));
    expect(d.currency).toBe('USD');
    expect(line(d, A.stripeClearing, 'debit')).toBe(3.5);
    expect(line(d, A.shippingIncome, 'credit')).toBe(3.5);
    expect(d.lines[0].party).toEqual({ type: 'customer', id: 'u1', name: null });
    expect(d.lines.every((l) => l.storeId === 's1')).toBe(true);
  });

  it('COD by Edudeen\'s courier goes to COD receivable (the remittance clears the full parcel amount incl. shipping)', () => {
    const d = post(postPlatformShipping(order({ paymentType: 'cash_on_delivery' }), pkg({ fulfillmentMode: 'seller', codCollector: 'platform' })));
    expect(line(d, A.codReceivable, 'debit')).toBe(250);
    expect(line(d, A.shippingIncome, 'credit')).toBe(250);
  });

  it('never double counts with the sale entry: a platform-shipped sale carries no shippingCredit', () => {
    // FinanceService.shippingCreditFor returns 0 for platform-shipped packages, so the sale journal covers the items only.
    const sale = post(postSellerTx({ _id: 't1', storeId: 's1', type: 'sale', amount: 1000, currency: 'PKR', status: 'pending', referenceId: 'o1', referenceType: 'order', metadata: { platformFee: 100 }, createdAt: D('2026-08-15') }, { paymentMethodType: 'stripe' }));
    const ship = post(postPlatformShipping(order(), pkg()));
    expect(line(sale, A.stripeClearing, 'debit') + line(ship, A.stripeClearing, 'debit')).toBe(1250); // items + shipping, each once
    expect(line(sale, A.shippingIncome, 'credit')).toBe(0);
  });

  it('a cancelled package reverses what was booked; anything else does not', () => {
    const booked = { amount: 250, currency: 'PKR' };
    expect(postPlatformShippingReversal(order(), pkg(), booked)).toEqual({ skip: 'not cancelled' });
    const d = post(postPlatformShippingReversal(order(), pkg({ status: 'cancelled', cancelledAt: D('2026-08-20') }), booked));
    expect(line(d, A.shippingIncome, 'debit')).toBe(250);
    expect(line(d, A.stripeClearing, 'credit')).toBe(250);
    expect(d.date.toISOString()).toBe(D('2026-08-20').toISOString());
  });

  it('every journal is balanced and passes the ledger validation', () => {
    for (const d of [post(postPlatformShipping(order(), pkg({ shippingFee: 199.99 }))), post(postPlatformShippingReversal(order(), pkg({ status: 'cancelled' }), { amount: 199.99, currency: 'PKR' }))]) {
      expect(sum(d.lines, 'debit')).toBe(sum(d.lines, 'credit'));
      expect(() => normaliseLines(d.lines.map((l) => ({ ...l, currency: 'PKR' })))).not.toThrow();
    }
  });
});

describe('ShippingIncomeService run', () => {
  const chain = (rows: any[]) => ({ select: () => ({ sort: () => ({ limit: () => ({ lean: async () => rows }) }), lean: async () => rows }) });
  const make = (orders: any[], existing: any[] = []) => {
    const posted: any[] = [];
    const journals: any = { find: () => ({ select: () => ({ lean: async () => [...existing, ...posted.map((p) => ({ source: p.source, lines: p.lines }))] }) }) };
    const marks: any = { find: () => ({ limit: () => ({ lean: async () => [] }) }), deleteOne: jest.fn(async () => ({})), updateOne: jest.fn(async () => ({})) };
    const stateDoc: any = { watermark: null };
    const states: any = { findOne: () => ({ lean: async () => stateDoc }), updateOne: jest.fn(async (_f: any, u: any) => { if (u.$set?.watermark) stateDoc.watermark = u.$set.watermark; return {}; }) };
    const db: any = { repositories: { orderModel: { find: () => chain(orders) }, userModel: { find: () => ({ select: () => ({ lean: async () => [{ _id: '64b0c0ffee0000000000aa01', name: 'Ayesha' }] }) }) } } };
    const ledger: any = {
      postJournal: jest.fn(async (j: any) => {
        if (posted.some((p) => p.source.type === j.source.type && p.source.id === j.source.id)) return { entry: {}, duplicate: true };
        posted.push(j);
        return { entry: { _id: `j${posted.length}` }, duplicate: false };
      }),
    };
    const fx: any = { rate: async (cur: string) => ({ fxRate: cur === 'PKR' ? 1 : 280, flag: null }) };
    const svc = new ShippingIncomeService(db, ledger, journals, marks, states);
    return { svc, ledger, posted, fx, states, stateDoc };
  };
  const ord = (pkgs: any[], over: any = {}) => ({ _id: 'o1', orderNumber: '1001', userId: '64b0c0ffee0000000000aa01', currency: 'PKR', paymentType: 'stripe', updatedAt: D('2026-08-12'), sellerOrders: pkgs, ...over });

  it('posts once per delivered package and is idempotent across runs', async () => {
    const { svc, posted, fx } = make([ord([pkg(), pkg({ _id: 'so2', status: 'shipped' }), pkg({ _id: 'so3', fulfillmentMode: 'seller' })])]);
    const stats = { posted: 0, skipped: 0, errors: 0, ms: 0 };
    await svc.run(fx, stats, null);
    expect(stats.posted).toBe(1);
    expect(posted[0].source).toEqual({ type: 'platform_shipping', id: 'o1:so1', ref: 'Order #1001' });
    expect(posted[0].lines[0].party.name).toBe('Ayesha');
    const again = { posted: 0, skipped: 0, errors: 0, ms: 0 };
    await svc.run(fx, again, null);
    expect(again.posted).toBe(0);
    expect(posted).toHaveLength(1);
  });

  it('converts a USD order at that day\'s rate and keeps the original amount', async () => {
    const { svc, posted, fx } = make([ord([pkg({ shippingFee: 2 })], { currency: 'USD' })]);
    await svc.run(fx, { posted: 0, skipped: 0, errors: 0, ms: 0 }, null);
    const inc = posted[0].lines.find((l: any) => l.accountCode === A.shippingIncome);
    expect(inc.credit).toBe(560);
    expect(inc.amountOriginal).toBe(2);
    expect(inc.currency).toBe('USD');
  });

  it('reverses a booked package that was later cancelled, only once', async () => {
    const booked = [{ source: { type: 'platform_shipping', id: 'o1:so1' }, lines: [{ accountCode: A.shippingIncome, credit: 250, amountOriginal: 250, currency: 'PKR' }] }];
    const { svc, posted, fx } = make([ord([pkg({ status: 'cancelled', cancelledAt: D('2026-08-20') })])], booked);
    await svc.run(fx, { posted: 0, skipped: 0, errors: 0, ms: 0 }, null);
    await svc.run(fx, { posted: 0, skipped: 0, errors: 0, ms: 0 }, null);
    expect(posted).toHaveLength(1);
    expect(posted[0].source.type).toBe('platform_shipping_reversal');
  });

  it('a package cancelled before delivery posts nothing; one delivered before the books start is left to opening balances', async () => {
    const { svc, posted, fx } = make([ord([pkg({ status: 'cancelled' }), pkg({ _id: 'so2', deliveredAt: D('2026-06-20') })])]);
    const stats = { posted: 0, skipped: 0, errors: 0, ms: 0 };
    await svc.run(fx, stats, null);
    expect(posted).toHaveLength(0);
    expect(stats.skipped).toBe(1);
  });

  it('a backfill does not move the regular watermark backwards', async () => {
    const { svc, fx, stateDoc } = make([ord([pkg()], { updatedAt: D('2026-07-05') })]);
    stateDoc.watermark = D('2026-11-01');
    await svc.run(fx, { posted: 0, skipped: 0, errors: 0, ms: 0 }, D('2026-07-01'));
    expect(stateDoc.watermark.toISOString()).toBe(D('2026-11-01').toISOString());
  });

  it('records an error (retried later) instead of failing the run', async () => {
    const { svc, fx } = make([ord([pkg()], { currency: 'EUR' })]);
    const badFx: any = { rate: async () => { throw new Error('No EUR/PKR exchange rate on record'); } };
    void fx;
    const stats = { posted: 0, skipped: 0, errors: 0, ms: 0 };
    await svc.run(badFx, stats, null);
    expect(stats.errors).toBe(1);
  });
});

describe('courier invoice reading and matching', () => {
  const rows = [
    ['TCS invoice INV-77'],
    ['CN #', 'Consignee', 'Total Charges'],
    ['tc 100', 'A', 'Rs. 250'],
    ['TC200', 'B', '310.50'],
    ['TC300', 'C', '(40)'],
    ['Total', '', '520.50'],
  ];
  it('finds the columns with the courier preset and reads amounts', () => {
    const { headerRow, headers, mapping } = detectInvoiceColumns(rows, 'tcs');
    expect(headerRow).toBe(1);
    expect(mapping).toEqual({ tracking: 'CN #', charge: 'Total Charges' });
    expect(extractInvoiceLines(rows, headerRow, headers, mapping!)).toEqual([
      { trackingNumber: 'TC100', charge: 250 }, { trackingNumber: 'TC200', charge: 310.5 }, { trackingNumber: 'TC300', charge: -40 },
    ]);
  });

  it('matched, unknown and duplicate (already invoiced, or twice on this invoice)', () => {
    const parcels = new Map<string, InvoiceParcel>([
      ['TC100', { orderId: 'o1', orderNumber: '1001', sellerOrderId: 'so1', storeId: 's1', platformShipping: true }],
      ['TC200', { orderId: 'o2', orderNumber: '1002', sellerOrderId: 'so2', storeId: 's2', platformShipping: false }],
    ]);
    const out = matchInvoiceLines(
      [{ trackingNumber: 'TC100', charge: 250 }, { trackingNumber: 'TC200', charge: 300 }, { trackingNumber: 'TC100', charge: 250 }, { trackingNumber: 'ZZ9', charge: 90 }, { trackingNumber: 'TC500', charge: 10 }],
      new Map([...parcels, ['TC500', { orderId: 'o5', orderNumber: null, sellerOrderId: 'so5', storeId: null, platformShipping: true }]]),
      new Map([['TC500', 'inv-old']]),
      'inv-new',
    );
    expect(out.map((l) => l.status)).toEqual(['matched', 'matched', 'duplicate', 'unknown', 'duplicate']);
    expect(out[4].duplicateOf).toBe('inv-old');
    expect(out[1].platformShipping).toBe(false);
  });

  it('invoice journal: expense per parcel, unknown to suspense, gap to suspense, total to courier payables', () => {
    const lines = [
      { trackingNumber: 'TC100', charge: 250, status: 'matched', storeId: 's1' },
      { trackingNumber: 'TC300', charge: -40, status: 'matched', storeId: 's1' },
      { trackingNumber: 'ZZ9', charge: 90, status: 'unknown' },
      { trackingNumber: 'TC100', charge: 250, status: 'duplicate' },
    ];
    const t = invoiceTotals(lines, 30, 335);
    expect(t).toEqual({ parcels: 300, otherCharges: 30, expected: 330, difference: 5 });
    const j = invoiceJournalLines({ courier: 'tcs', invoiceRef: 'INV-77', invoiceTotal: 335, otherCharges: 30, lines });
    expect(sum(j, 'debit')).toBe(sum(j, 'credit'));
    expect(line({ lines: j }, A.courierExpense, 'debit')).toBe(280); // 250 parcel + 30 other
    expect(line({ lines: j }, A.courierExpense, 'credit')).toBe(40); // credit note line
    expect(line({ lines: j }, A.suspense, 'debit')).toBe(95); // unknown 90 + gap 5
    expect(line({ lines: j }, A.courierPayable, 'credit')).toBe(335);
    expect(j.find((l) => l.accountCode === A.courierPayable)?.party).toEqual({ type: 'vendor', id: 'courier:tcs', name: 'TCS' });
    expect(() => normaliseLines(j.map((l) => ({ ...l, currency: 'PKR' })))).not.toThrow();
  });

  it('payment journal clears the payable from the bank', () => {
    const j = invoicePaymentLines({ courier: 'leopards' }, 1200, '1010');
    expect(line({ lines: j }, A.courierPayable, 'debit')).toBe(1200);
    expect(line({ lines: j }, '1010', 'credit')).toBe(1200);
  });
});

describe('CourierInvoiceService approval and payment rules', () => {
  const actor = (id: string, perms: string[] | null) => ({ id, isOwner: perms === null, permissions: perms ? new Set(perms) : null });
  const make = (inv: any, claimed: any[] = []) => {
    const state = { ...inv };
    const invoices: any = {
      findById: () => ({ lean: async () => state }),
      updateOne: jest.fn(async (_f: any, u: any) => { Object.assign(state, u.$set ?? {}); if (u.$push) for (const [k, v] of Object.entries(u.$push)) state[k] = [...(state[k] ?? []), v]; return { modifiedCount: 1 }; }),
    };
    const items: any = { find: () => ({ select: () => ({ lean: async () => claimed }) }), insertMany: jest.fn(async () => []), deleteMany: jest.fn(async () => ({})) };
    const ledger: any = {
      isClosed: async () => false,
      accountMap: async () => new Map([['1010', { code: '1010', subtype: 'bank', isActive: true }], ['5010', { code: '5010', subtype: 'cogs', isActive: true }]]),
      postJournal: jest.fn(async () => ({ entry: { _id: 'j1' } })),
    };
    const parcels = [{ _id: 'o1', orderNumber: '1001', paymentType: 'stripe', sellerOrders: [{ _id: 'so1', storeId: 's1', fulfillmentType: 'physical', fulfillmentMode: 'platform', shipment: { trackingNumber: 'TC100' } }] }];
    const db: any = { repositories: { orderModel: { find: () => ({ select: () => ({ lean: async () => parcels }) }) } } };
    const svc = new CourierInvoiceService(db, ledger, { log: async () => true } as any, invoices, items, {} as any, {} as any);
    return { svc, ledger, items, state };
  };
  const base = { _id: 'i1', courier: 'tcs', status: 'submitted', preparedBy: 'p1', submittedBy: 'p1', invoiceDate: D('2026-09-01'), invoiceRef: 'INV-77', invoiceTotal: 250, otherCharges: 0, otherChargesAccount: '5010', lines: [{ trackingNumber: 'TC100', charge: 250 }], payments: [], paymentStatus: 'unpaid', pendingPayment: null };

  it('needs an approver who did not prepare it', async () => {
    await expect(make(base).svc.approve(actor('p2', ['accounting.prepare']), 'i1')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(make(base).svc.approve(actor('p1', ['accounting.approve']), 'i1')).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('blocks approval when a parcel is already on another approved invoice', async () => {
    const { svc, ledger } = make(base, [{ trackingNumber: 'TC100', invoiceId: 'other' }]);
    await expect(svc.approve(actor('a1', ['accounting.approve']), 'i1')).rejects.toBeInstanceOf(ConflictException);
    expect(ledger.postJournal).not.toHaveBeenCalled();
  });

  it('approval claims the parcel and posts one balanced journal with an idempotent source', async () => {
    const { svc, ledger, items } = make(base);
    await svc.approve(actor('a1', ['accounting.approve']), 'i1');
    expect(items.insertMany).toHaveBeenCalledWith([expect.objectContaining({ trackingNumber: 'TC100', invoiceId: 'i1', sellerOrderId: 'so1' })], { ordered: true });
    const j = ledger.postJournal.mock.calls[0][0];
    expect(j.source).toEqual({ type: 'courier_invoice', id: 'i1', ref: 'INV-77' });
    expect(sum(j.lines, 'debit')).toBe(sum(j.lines, 'credit'));
  });

  it('payment: recorded by a preparer, approved by someone else, posted once with a numbered source', async () => {
    const { svc, ledger, state } = make({ ...base, status: 'approved' });
    await svc.recordPayment(actor('p1', ['accounting.prepare']), 'i1', { date: '2026-09-10', bankAccount: '1010', reference: 'CHQ 5' });
    expect(state.paymentStatus).toBe('pending');
    await expect(svc.recordPayment(actor('p1', ['accounting.prepare']), 'i1', { date: '2026-09-10', bankAccount: '1010' })).rejects.toBeInstanceOf(ConflictException);
    await expect(svc.approvePayment(actor('p1', ['accounting.approve']), 'i1')).rejects.toBeInstanceOf(ForbiddenException);
    await svc.approvePayment(actor('a1', ['accounting.approve']), 'i1');
    const j = ledger.postJournal.mock.calls[0][0];
    expect(j.source).toEqual({ type: 'courier_invoice_payment', id: 'i1:1', ref: 'INV-77' });
    expect(line(j, A.courierPayable, 'debit')).toBe(250);
    expect(state.paymentStatus).toBe('paid');
  });

  it('a payment can\'t be more than what is left', async () => {
    const { svc } = make({ ...base, status: 'approved' });
    await expect(svc.recordPayment(actor('p1', ['accounting.prepare']), 'i1', { date: '2026-09-10', bankAccount: '1010', amount: 300 })).rejects.toThrow(/between 0 and 250/);
  });
});

describe('shipping P&L', () => {
  const row = (over: any) => ({ orderId: 'o', orderNumber: null, sellerOrderId: 'so', storeId: 's1', storeName: null, courier: 'tcs', trackingNumber: 'T', deliveredAt: D('2026-08-10'), income: 250, cost: 180, ...over });
  it('income vs cost by month and courier, margin on costed parcels only, uncosted aged', () => {
    const now = D('2026-10-01');
    const r = shippingPnl([
      row({}),
      row({ sellerOrderId: 'b', income: 300, cost: null, deliveredAt: D('2026-08-20') }),
      row({ sellerOrderId: 'c', income: 0, cost: 200, courier: 'leopards' }), // free shipping: cost only
      row({ sellerOrderId: 'd', deliveredAt: D('2026-09-25'), cost: null }),
    ], now);
    const augTcs = r.byMonth.find((g) => g.month === '2026-08' && g.courier === 'tcs')!;
    expect(augTcs).toMatchObject({ parcels: 2, income: 550, cost: 180, margin: 70, uncosted: 1 });
    expect(r.byMonth.find((g) => g.courier === 'leopards')).toMatchObject({ income: 0, cost: 200, margin: -200 });
    expect(r.totals).toEqual({ parcels: 4, income: 800, cost: 380, margin: -130, uncosted: 2 });
    expect(r.uncosted.map((u) => u.days)).toEqual([42, 6]);
    expect(r.uncostedOver30).toBe(1);
    expect(r.perPackage.map((p) => p.margin)).toEqual([70, -200]);
  });
});

describe('clearingAccountFor', () => {
  it('maps manual bank transfers to the main bank account', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { clearingAccountFor } = require('../posting/posting.rules');
    expect(clearingAccountFor('manual_bank_transfer')).toBe(clearingAccountFor('bank_transfer'));
  });
});
