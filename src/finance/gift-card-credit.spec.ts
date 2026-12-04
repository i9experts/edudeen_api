/* eslint-disable prettier/prettier */
/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return -- in-memory model fakes */
import { FinanceService } from './finance.service';
import {
  creditableOnCard, feeItemsWithGiftCard, giftCardCreditKey, giftCardFee, giftCardShareOfPackage, packagePayoutBasis, reversalPortion,
} from './gift-card-credit.util';
import { postSellerTx } from '../accounting/posting/posting.rules';
import { postGiftCardTx } from '../accounting/posting/posting.rules';
import { POSTING_ACCOUNTS as A } from '../accounting/accounting.constants';

// ── Tiny in-memory Mongo stand-in (equality, $ne, $in, $gt, $gte on dotted paths) ──────────────────────────────
const get = (o: any, path: string) => path.split('.').reduce((v, k) => (v == null ? undefined : v[k]), o);
function matches(doc: any, filter: Record<string, any>): boolean {
  return Object.entries(filter).every(([k, cond]) => {
    const v = get(doc, k);
    if (cond && typeof cond === 'object' && !Array.isArray(cond) && !(cond instanceof Date)) {
      if ('$ne' in cond && v === cond.$ne) return false;
      if ('$in' in cond && !cond.$in.includes(v)) return false;
      if ('$gt' in cond && !(v > cond.$gt)) return false;
      if ('$gte' in cond && !(v >= cond.$gte)) return false;
      return true;
    }
    return v === cond;
  });
}
const chain = (rows: () => any[]) => {
  const c: any = { select: () => c, sort: () => c, limit: () => c, session: () => c, lean: async () => rows(), then: (r: any, j: any) => Promise.resolve(rows()).then(r, j) };
  return c;
};
function fakeModel(seed: any[] = [], opts: { uniqueKeys?: string[] } = {}) {
  const docs: any[] = [...seed];
  let n = 0;
  const Model: any = function (this: any, doc: any) {
    Object.assign(this, { _id: `id-${++n}`, createdAt: new Date(), ...doc });
    this.save = async () => {
      for (const key of opts.uniqueKeys ?? []) {
        const val = get(this, key);
        if (typeof val === 'string' && docs.some((d) => d !== this && get(d, key) === val)) throw Object.assign(new Error('dup'), { code: 11000 });
      }
      if (!docs.includes(this)) docs.push(this);
      return this;
    };
  };
  Model.docs = docs;
  Model.find = (f: any = {}) => chain(() => docs.filter((d) => matches(d, f)));
  Model.findOne = (f: any = {}) => {
    const c = chain(() => docs.find((d) => matches(d, f)) ?? null);
    c.lean = async () => docs.find((d) => matches(d, f)) ?? null;
    c.then = (r: any, j: any) => Promise.resolve(docs.find((d) => matches(d, f)) ?? null).then(r, j);
    return c;
  };
  Model.exists = (f: any) => {
    const p: any = Promise.resolve(docs.some((d) => matches(d, f)) ? { _id: 'x' } : null);
    p.session = () => p;
    return p;
  };
  return Model;
}

const STORE = 'store-1';
const SELLER = 'seller-1';

function setup(o: { rate?: number; source?: string; managedRate?: number | null; card?: any; cardMoves?: any[] } = {}) {
  const balance: any = { storeId: STORE, sellerId: SELLER, currency: 'PKR', availableBalance: 0, pendingBalance: 0, totalRevenue: 0, totalFees: 0, totalRefunds: 0, isFlaggedForReview: false, save: async () => balance };
  const balanceModel: any = { findOne: async () => balance };
  const txModel = fakeModel([], { uniqueKeys: ['metadata.giftCardCreditKey', 'metadata.giftCardReversalKey'] });
  const giftCardModel = fakeModel(o.card === null ? [] : [o.card ?? { _id: 'card-1', storeId: STORE, code: 'GIFT1', issuedBy: 'purchase', currency: 'PKR' }]);
  const giftCardTransactionModel = fakeModel(o.cardMoves ?? [{ storeId: STORE, giftCardId: 'card-1', checkoutId: 'co-1', type: 'redeem', amount: -500 }]);
  const storeModel: any = { findById: () => ({ select: () => ({ lean: async () => (o.managedRate != null ? { managementType: 'managed', mou: { commissionRate: o.managedRate } } : null) }) }), find: () => chain(() => [{ _id: STORE, name: 'Book Shop' }]) };
  const orderModel = fakeModel([]);
  const db: any = { repositories: { sellerBalanceModel: balanceModel, transactionModel: txModel, giftCardModel, giftCardTransactionModel, storeModel, orderModel } };
  const commission: any = { resolveRate: jest.fn().mockResolvedValue({ rate: o.rate ?? 0.1, source: o.source ?? 'default' }) };
  const activity: any = { log: jest.fn().mockResolvedValue(undefined) };
  const connection: any = { transaction: (fn: any) => fn({}) };
  const fx: any = { convertWithSnapshots: (amt: number) => amt };
  const service = new FinanceService(db, activity, commission, {} as any, { notify: jest.fn() } as any, connection, fx);
  jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined);
  return { service, balance, txModel, activity, orderModel, giftCardTransactionModel };
}

const order = (over: any = {}) => ({
  _id: 'order-1', checkoutId: 'co-1', currency: 'PKR', paymentType: 'stripe', giftCardCode: 'GIFT1', fxSnapshots: [],
  sellerOrders: [], ...over,
});
const pkg = (over: any = {}) => ({
  storeId: STORE, sellerId: SELLER, status: 'completed', settlementCurrency: 'PKR', settlementAmount: 1000, subtotal: 1000,
  items: [{ type: 'physical', totalPrice: 1000, quantity: 1, giftCardDiscountUSD: 500 }], ...over,
});

describe('gift card credit — pure helpers', () => {
  it('sums the gift card part of a package and adds it back to the fee lines', () => {
    const so = pkg({ items: [{ totalPrice: 300, quantity: 1, giftCardDiscountUSD: 200 }, { totalPrice: 100, quantity: 2, giftCardDiscountUSD: 0 }] });
    expect(giftCardShareOfPackage(so)).toBe(200);
    expect(feeItemsWithGiftCard([{ totalPrice: 300 }, { totalPrice: 100 }], so.items).map((f) => f.totalPrice)).toEqual([500, 100]);
    expect(packagePayoutBasis({ settlementAmount: null, subtotal: 90, platformSponsoredDiscountUSD: 10 })).toBe(100);
  });

  it('fee is the extra commission only (fixed per-item fees are not charged twice) and never above the gift amount', () => {
    expect(giftCardFee(150, 100, 500)).toBe(50);
    expect(giftCardFee(90, 100, 500)).toBe(0);
    expect(giftCardFee(900, 0, 500)).toBe(500);
  });

  it('caps the creditable amount by what is still taken from the card', () => {
    expect(creditableOnCard({ redeemed: 500, restored: 100, creditedElsewhere: 150 })).toBe(250);
    expect(creditableOnCard({ redeemed: 100, restored: 200, creditedElsewhere: 0 })).toBe(0);
  });

  it('reversal returns the same share of the fee and never more than is still credited', () => {
    expect(reversalPortion({ gross: 500, fee: 50 }, 0, 250)).toEqual({ gross: 250, fee: 25, net: 225 });
    expect(reversalPortion({ gross: 500, fee: 50 }, 400, 250)).toEqual({ gross: 100, fee: 10, net: 90 });
    expect(reversalPortion({ gross: 500, fee: 50 }, 500, 10)).toEqual({ gross: 0, fee: 0, net: 0 });
  });
});

describe('FinanceService.creditGiftCardForPackage', () => {
  it('credits the paid gift card part net of the store commission, pending like the sale (card rail = 14 days)', async () => {
    const { service, balance, txModel } = setup({ rate: 0.1 });
    const r = await service.creditGiftCardForPackage(order(), pkg());
    expect(r).toMatchObject({ status: 'credited', gross: 500, fee: 50, net: 450, currency: 'PKR' });
    expect(balance.pendingBalance).toBe(450);
    expect(balance.totalRevenue).toBe(500);
    const sale = txModel.docs.find((t: any) => t.type === 'sale');
    expect(sale).toMatchObject({ referenceType: 'gift_card', referenceId: 'order-1', status: 'pending', amount: 500 });
    expect(sale.metadata).toMatchObject({ giftCard: true, giftCardCreditKey: giftCardCreditKey('order-1', STORE), netAmount: 450, platformFee: 50, processingFee: 0, clearingDays: 14, feeRateSource: 'default' });
    expect(txModel.docs.find((t: any) => t.type === 'fee')).toMatchObject({ amount: -50, metadata: { giftCard: true, platformFee: 50, processingFee: 0 } });
  });

  it('uses the MOU rate for a managed store', async () => {
    const { service } = setup({ managedRate: 0.3 });
    const r = await service.creditGiftCardForPackage(order(), pkg());
    expect(r).toMatchObject({ status: 'credited', fee: 150, net: 350 });
  });

  it('COD and bank-transfer orders clear on the 3-day rail; a fully gift-card-paid (free) package is still credited', async () => {
    const cod = setup();
    await cod.service.creditGiftCardForPackage(order({ paymentType: 'cash_on_delivery' }), pkg());
    expect(cod.txModel.docs.find((t: any) => t.type === 'sale').metadata.clearingDays).toBe(3);
    const free = setup();
    const r = await free.service.creditGiftCardForPackage(order({ paymentType: 'free' }), pkg({ settlementAmount: 0, subtotal: 0, items: [{ type: 'physical', totalPrice: 0, quantity: 1, giftCardDiscountUSD: 500 }] }));
    expect(r).toMatchObject({ status: 'credited', gross: 500, fee: 50 });
  });

  it('never credits a seller-issued (free) card', async () => {
    const { service, txModel } = setup({ card: { _id: 'card-1', storeId: STORE, code: 'GIFT1', issuedBy: 'manual', currency: 'PKR' } });
    expect(await service.creditGiftCardForPackage(order(), pkg())).toMatchObject({ status: 'skipped' });
    expect(txModel.docs).toHaveLength(0);
  });

  it('skips packages of other stores in a multi-store order (no gift card value on their lines)', async () => {
    const { service, txModel } = setup();
    const other = pkg({ storeId: 'store-2', items: [{ type: 'physical', totalPrice: 700, quantity: 1, giftCardDiscountUSD: 0 }] });
    expect(await service.creditGiftCardForPackage(order(), other)).toMatchObject({ status: 'skipped' });
    expect(txModel.docs).toHaveLength(0);
  });

  it('is idempotent: a retry never credits twice', async () => {
    const { service, balance, txModel } = setup();
    expect(await service.creditGiftCardForPackage(order(), pkg())).toMatchObject({ status: 'credited' });
    expect(await service.creditGiftCardForPackage(order(), pkg())).toMatchObject({ status: 'already' });
    expect(txModel.docs.filter((t: any) => t.type === 'sale')).toHaveLength(1);
    expect(balance.pendingBalance).toBe(450);
  });

  it('a concurrent second call loses on the unique key and reports already (balance safety: see finance.concurrency)', async () => {
    const { service, txModel } = setup();
    const [a, b] = await Promise.all([service.creditGiftCardForPackage(order(), pkg()), service.creditGiftCardForPackage(order(), pkg())]);
    expect([a.status, b.status].sort()).toEqual(['already', 'credited']);
    expect(txModel.docs.filter((t: any) => t.type === 'sale')).toHaveLength(1);
  });

  it('credits only what is still on the card (part restored before completion; second order of the same checkout)', async () => {
    const moves = [
      { storeId: STORE, giftCardId: 'card-1', checkoutId: 'co-1', type: 'redeem', amount: -500 },
      { storeId: STORE, giftCardId: 'card-1', checkoutId: 'co-1', type: 'refund', amount: 100 },
    ];
    const { service } = setup({ cardMoves: moves });
    expect(await service.creditGiftCardForPackage(order(), pkg())).toMatchObject({ gross: 400 });
    // The same checkout's digital order asks for 200 more: only nothing is left.
    expect(await service.creditGiftCardForPackage(order({ _id: 'order-2' }), pkg({ items: [{ type: 'digital', totalPrice: 0, quantity: 1, giftCardDiscountUSD: 200 }] })))
      .toMatchObject({ status: 'skipped' });
  });

  it('does not throw on failure: logs an alert and reports failed', async () => {
    const { service, activity } = setup();
    (service as any).withTransaction = () => { throw new Error('mongo down'); };
    expect(await service.creditGiftCardForPackage(order(), pkg())).toMatchObject({ status: 'failed' });
    expect(activity.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'gift_card_credit_failed' }));
  });
});

describe('FinanceService.reverseGiftCardCredit', () => {
  it('takes back the same share (fee returned), once per refKey, partial then full', async () => {
    const { service, balance, txModel } = setup({ rate: 0.1 });
    await service.creditGiftCardForPackage(order(), pkg());
    balance.availableBalance = 1000; balance.pendingBalance = 450;
    expect(await service.reverseGiftCardCredit({ storeId: STORE, orderId: 'order-1', restored: 200, currency: 'PKR', refKey: 'ret-1' })).toEqual({ reversed: 180 });
    expect(await service.reverseGiftCardCredit({ storeId: STORE, orderId: 'order-1', restored: 200, currency: 'PKR', refKey: 'ret-1' })).toEqual({ reversed: 0 });
    expect(balance.availableBalance).toBe(820);
    expect(await service.reverseGiftCardCredit({ storeId: STORE, orderId: 'order-1', restored: 900, currency: 'PKR', refKey: 'cancel-2' })).toEqual({ reversed: 270 });
    const refunds = txModel.docs.filter((t: any) => t.type === 'refund');
    expect(refunds.map((t: any) => [t.amount, t.metadata.grossReversed, t.metadata.feeReturned])).toEqual([[-180, 200, 20], [-270, 300, 30]]);
    expect(balance.totalFees).toBe(0);
  });

  it('does nothing when the gift card part was never credited', async () => {
    const { service, txModel } = setup();
    expect(await service.reverseGiftCardCredit({ storeId: STORE, orderId: 'order-1', restored: 100, currency: 'PKR', refKey: 'x' })).toEqual({ reversed: 0 });
    expect(txModel.docs).toHaveLength(0);
  });
});

describe('Gift card settlements (past orders)', () => {
  it('lists uncredited completed packages per store, then credits them idempotently', async () => {
    const { service, orderModel } = setup();
    orderModel.docs.push(
      { ...order(), createdAt: new Date('2026-08-01'), giftCardDiscountTotal: 500, sellerOrders: [pkg()] },
      { ...order({ _id: 'order-9' }), createdAt: new Date('2026-08-02'), giftCardDiscountTotal: 500, sellerOrders: [pkg({ status: 'processing' })] },
    );
    const since = new Date('2026-07-01');
    const list = await service.giftCardSettlementCandidates({ since });
    expect(list.packages).toHaveLength(1); // the processing package is credited when it completes
    expect(list.stores).toEqual([expect.objectContaining({ storeId: STORE, packages: 1, gross: 500, fee: 50, net: 450, currency: 'PKR' })]);
    expect(await service.applyGiftCardSettlements({ since, actorId: 'admin-1' })).toMatchObject({ credited: 1, failed: 0 });
    expect(await service.applyGiftCardSettlements({ since, actorId: 'admin-1' })).toMatchObject({ credited: 0 });
    expect((await service.giftCardSettlementCandidates({ since })).packages).toHaveLength(0);
  });
});

describe('Accounting: gift card credit and reversal entries', () => {
  const base = { storeId: STORE, currency: 'PKR', status: 'completed', referenceId: 'order-1', referenceType: 'gift_card', createdAt: new Date('2026-08-01') };
  const lines = (r: any) => r.post.lines.map((l: any) => [l.accountCode, l.debit ?? 0, l.credit ?? 0]);

  it('credit: 2420 -> seller payables (no clearing account); fee: seller payables -> commission (MOU account when managed)', () => {
    expect(lines(postSellerTx({ ...base, _id: 's', type: 'sale', amount: 500, status: 'pending', metadata: { giftCard: true } }))).toEqual([[A.giftCardOwedSellers, 500, 0], [A.sellerPayable, 0, 500]]);
    expect(lines(postSellerTx({ ...base, _id: 'f', type: 'fee', amount: -150, metadata: { giftCard: true, platformFee: 150, processingFee: 0, feeRateSource: 'managed_mou' } })))
      .toEqual([[A.sellerPayable, 150, 0], [A.commissionManaged, 0, 150]]);
  });

  it('reversal: seller net + commission back, whole part back to 2420; together with redeem + restore 2420 nets to zero', () => {
    const rev = postSellerTx({ ...base, _id: 'r', type: 'refund', amount: -180, metadata: { giftCard: true, grossReversed: 200, feeReturned: 20, feeRateSource: 'default' } });
    expect(lines(rev)).toEqual([[A.sellerPayable, 180, 0], [A.commissionSelf, 20, 0], [A.giftCardOwedSellers, 0, 200]]);
    // 2420 over the life of a 500 redemption, credited, then 200 restored to the card and reversed:
    const card = { id: 'card-1', storeId: STORE, issuedBy: 'purchase', currency: 'PKR', purchaserUserId: 'u1' } as any;
    const redeem = postGiftCardTx({ _id: 'g1', storeId: STORE, giftCardId: 'card-1', type: 'redeem', amount: -500, checkoutId: 'co-1', orderId: 'order-1', createdAt: new Date() } as any, { card } as any) as any;
    const restore = postGiftCardTx({ _id: 'g2', storeId: STORE, giftCardId: 'card-1', type: 'refund', amount: 200, checkoutId: 'co-1', orderId: 'order-1', createdAt: new Date() } as any, { card } as any) as any;
    const credit = postSellerTx({ ...base, _id: 's', type: 'sale', amount: 500, status: 'pending', metadata: { giftCard: true } }) as any;
    const net2420 = [redeem, restore, credit, rev].flatMap((r: any) => r.post.lines).filter((l: any) => l.accountCode === A.giftCardOwedSellers)
      .reduce((s: number, l: any) => s + (l.credit ?? 0) - (l.debit ?? 0), 0);
    expect(net2420).toBe(0);
    for (const r of [credit, rev]) {
      const d = r.post.lines.reduce((s: number, l: any) => s + (l.debit ?? 0), 0);
      const c = r.post.lines.reduce((s: number, l: any) => s + (l.credit ?? 0), 0);
      expect(d).toBe(c);
    }
  });

  it('skips a reversal whose amounts do not add up', () => {
    expect(postSellerTx({ ...base, _id: 'r', type: 'refund', amount: -100, metadata: { giftCard: true, grossReversed: 200, feeReturned: 20 } })).toHaveProperty('skip');
  });
});
