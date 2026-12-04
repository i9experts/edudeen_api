/* eslint-disable prettier/prettier, @typescript-eslint/require-await, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call -- mock-heavy test */
import { POSTING_ACCOUNTS as A, SEED_ACCOUNTS } from '../accounting.constants';
import { round2 } from '../accounting.util';
import { maskGiftCardCode, postGiftCardBreakage, postGiftCardTx, type GiftCardInput, type GiftCardTxInput, type PostingDraft } from '../posting/posting.rules';
import { PostingService } from '../posting/posting.service';
import { classifyCharge, postBalanceTxn, type BtxInput, type KnownPayments } from '../stripe/stripe.rules';
import { StripeSettlementService } from '../stripe/stripe-settlement.service';
import { ageBucket, giftCardAging, giftCardMismatches, reconcileGiftCards, valuePerPoint, type CardRow } from './gift-card-ledger.util';

const D = (s: string) => new Date(`${s}T10:00:00Z`);
const sum = (lines: any[], k: 'debit' | 'credit') => round2(lines.reduce((s, l) => s + (l[k] ?? 0), 0));
const post = (r: any): PostingDraft => { if (!('post' in r)) throw new Error(`expected a journal, got skip: ${r.skip}`); return r.post; };
const balanced = (d: PostingDraft) => expect(sum(d.lines, 'debit')).toBe(sum(d.lines, 'credit'));
const line = (d: PostingDraft, code: string, side: 'debit' | 'credit') => round2(d.lines.filter((l) => l.accountCode === code).reduce((s, l) => s + ((l as any)[side] ?? 0), 0));

const card = (over: Partial<GiftCardInput> = {}): GiftCardInput => ({
  _id: 'gc1', storeId: 's1', code: 'GC4F2A-9KRT', currency: 'PKR', initialValue: 5000, balance: 5000, issuedBy: 'purchase',
  purchaserUserId: 'u1', expiresAt: D('2027-08-01'), createdAt: D('2026-08-01'), ...over,
});
const tx = (over: Partial<GiftCardTxInput> = {}): GiftCardTxInput => ({
  _id: 't1', storeId: 's1', giftCardId: 'gc1', type: 'issue', amount: 5000, checkoutId: 'pi_1', orderId: null, createdAt: D('2026-08-01'), ...over,
});
const gctx = (c: GiftCardInput | null = card()) => ({ card: c, storeName: 'Kitab Ghar', holder: { id: 'u1', name: 'Ayesha' }, orderNumber: null as string | null });

describe('gift card posting rules', () => {
  it('new accounts are seeded', () => {
    const codes = new Set(SEED_ACCOUNTS.map((a) => a.code));
    for (const c of [A.giftCardLiability, A.giftCardOwedSellers, A.giftCardBreakage]) expect(codes.has(c)).toBe(true);
  });

  it('bought card: Stripe clearing / Gift cards outstanding, buyer party, masked code', () => {
    const d = post(postGiftCardTx(tx(), gctx()));
    expect(d.currency).toBe('PKR');
    expect(line(d, A.stripeClearing, 'debit')).toBe(5000);
    expect(line(d, A.giftCardLiability, 'credit')).toBe(5000);
    expect(d.lines.every((l) => l.party?.type === 'customer' && l.party.id === 'u1')).toBe(true);
    expect(d.memo).toContain('GC…9KRT');
    expect(d.memo).not.toContain('GC4F2A-9KRT');
    balanced(d);
  });

  it('spent at checkout: liability -> owed to the seller; balance restored: the reverse', () => {
    const spent = post(postGiftCardTx(tx({ _id: 't2', type: 'redeem', amount: -1200, orderId: 'o1' }), { ...gctx(), orderNumber: 'ED-1001' }));
    expect(line(spent, A.giftCardLiability, 'debit')).toBe(1200);
    expect(line(spent, A.giftCardOwedSellers, 'credit')).toBe(1200);
    expect(spent.lines.find((l) => l.accountCode === A.giftCardOwedSellers)?.party).toEqual({ type: 'seller', id: 's1', name: 'Kitab Ghar' });
    expect(spent.ref).toBe('Order #ED-1001');
    const back = post(postGiftCardTx(tx({ _id: 't3', type: 'refund', amount: 400, orderId: 'o1' }), gctx()));
    expect(line(back, A.giftCardOwedSellers, 'debit')).toBe(400);
    expect(line(back, A.giftCardLiability, 'credit')).toBe(400);
    balanced(spent); balanced(back);
  });

  it('seller-issued cards, missing cards and zero amounts post nothing', () => {
    expect('skip' in postGiftCardTx(tx(), gctx(card({ issuedBy: 'manual' })))).toBe(true);
    expect('skip' in postGiftCardTx(tx({ type: 'redeem', amount: -100 }), gctx(card({ issuedBy: 'manual' })))).toBe(true);
    expect('skip' in postGiftCardTx(tx(), gctx(null))).toBe(true);
    expect('skip' in postGiftCardTx(tx({ amount: 0 }), gctx())).toBe(true);
  });

  it('breakage: expired bought card with money left, dated the expiry day', () => {
    const now = D('2027-09-01');
    const b = post(postGiftCardBreakage(card({ balance: 750, expiresAt: D('2027-08-01') }), { storeName: 'Kitab Ghar', now }));
    expect(b.date.toISOString().slice(0, 10)).toBe('2027-08-01');
    expect(line(b, A.giftCardLiability, 'debit')).toBe(750);
    expect(line(b, A.giftCardBreakage, 'credit')).toBe(750);
    balanced(b);
    expect('skip' in postGiftCardBreakage(card({ balance: 750, expiresAt: D('2027-10-01') }), { now })).toBe(true);
    expect('skip' in postGiftCardBreakage(card({ balance: 0, expiresAt: D('2027-08-01') }), { now })).toBe(true);
    expect('skip' in postGiftCardBreakage(card({ expiresAt: null }), { now })).toBe(true);
    expect('skip' in postGiftCardBreakage(card({ issuedBy: 'manual', expiresAt: D('2027-08-01') }), { now })).toBe(true);
  });

  it('masks codes', () => {
    expect(maskGiftCardCode('GC4F2A-9KRT')).toBe('GC…9KRT');
    expect(maskGiftCardCode('')).toBe('');
  });
});

describe('Stripe sync and gift cards', () => {
  const btx = (over: Partial<BtxInput>): BtxInput => ({ btxId: 'txn_1', type: 'charge', amount: 30, currency: 'USD', created: D('2026-08-05'), ...over });
  const ctx = { payoutBank: A.bank };
  const known: KnownPayments = { planCharges: new Set(), addonCharges: new Set(), marketplacePIs: new Map(), giftCardPIs: new Set(['pi_gc']) };

  it('a gift card purchase with a card is booked from the card, not Suspense', () => {
    expect(classifyCharge({ chargeId: 'ch', paymentIntentId: 'pi_gc', destination: null, metadata: { purpose: 'gift_card_purchase' } }, known)).toBe('gift_card');
    expect('skip' in postBalanceTxn(btx({ classification: 'gift_card' }), ctx)).toBe(true);
  });

  it('paid but no card issued, and card refunds, go to Suspense for review (never silently skipped)', () => {
    expect(classifyCharge({ chargeId: 'ch', paymentIntentId: 'pi_x', destination: null, metadata: { purpose: 'gift_card_purchase' } }, known)).toBe('gift_card_unissued');
    const unissued = post(postBalanceTxn(btx({ classification: 'gift_card_unissued' }), ctx));
    expect(line(unissued, A.suspense, 'credit')).toBe(30);
    const refund = post(postBalanceTxn(btx({ type: 'refund', amount: -30, classification: 'gift_card' }), ctx));
    expect(line(refund, A.suspense, 'debit')).toBe(30);
    expect(line(refund, A.stripeClearing, 'credit')).toBe(30);
    balanced(unissued); balanced(refund);
  });
});

describe('gift card reconciliation', () => {
  const start = D('2026-07-01');
  const row = (over: Partial<CardRow>): CardRow => ({ id: 'c', currency: 'PKR', balance: 0, createdAt: D('2026-08-01'), broken: false, movesSinceStart: 0, ...over });

  it('books match cards: bought after the start, before the start (opening balance), and broken cards', () => {
    const cards = [
      row({ id: 'a', balance: 3800 }), // bought 5000, spent 1200 -> books 3800
      row({ id: 'b', balance: 4000, createdAt: D('2026-05-01'), movesSinceStart: -1000 }), // 5000 at start, spent 1000 since
      row({ id: 'c', balance: 750, broken: true }), // bought 1000, spent 250, breakage 750 -> books 0
      row({ id: 'u', currency: 'USD', balance: 25 }),
    ];
    const ledger = new Map([['PKR', round2(3800 - 1000 + 0)], ['USD', 25]]);
    const rec = reconcileGiftCards(cards, ledger, start);
    const pkr = rec.find((r) => r.currency === 'PKR')!;
    expect(pkr.outstanding).toBe(7800);
    expect(pkr.expected).toBe(2800);
    expect(pkr.ledger).toBe(2800);
    expect(pkr.difference).toBe(0);
    expect(pkr.suggestedOpening).toBe(5000);
    expect(pkr.cards).toBe(2);
    expect(giftCardMismatches(rec)).toEqual([]);
  });

  it('flags a currency where the books and the cards disagree', () => {
    const rec = reconcileGiftCards([row({ balance: 500 })], new Map([['PKR', 450]]), start);
    expect(giftCardMismatches(rec)).toEqual([{ currency: 'PKR', difference: -50 }]);
    const missing = reconcileGiftCards([], new Map([['USD', 10]]), start);
    expect(giftCardMismatches(missing)).toEqual([{ currency: 'USD', difference: 10 }]);
  });

  it('ages unspent cards by purchase date and ignores broken or empty cards', () => {
    const now = D('2027-07-01');
    expect(ageBucket(D('2027-05-01'), now)).toBe('0-90');
    expect(ageBucket(D('2027-02-01'), now)).toBe('91-180');
    expect(ageBucket(D('2026-09-01'), now)).toBe('181-365');
    expect(ageBucket(D('2026-01-01'), now)).toBe('365+');
    const a = giftCardAging([
      { currency: 'PKR', balance: 100, createdAt: D('2027-05-01'), broken: false },
      { currency: 'PKR', balance: 50, createdAt: D('2026-01-01'), broken: false },
      { currency: 'PKR', balance: 70, createdAt: D('2026-01-01'), broken: true },
      { currency: 'PKR', balance: 0, createdAt: D('2026-01-01'), broken: false },
    ], now);
    expect(a).toEqual([{ currency: 'PKR', '0-90': 100, '91-180': 0, '181-365': 0, '365+': 50, total: 150 }]);
  });

  it('loyalty: value per point from the best active fixed-discount reward', () => {
    expect(valuePerPoint([
      { type: 'fixed_discount', pointsCost: 500, discountValue: 100, isActive: true },
      { type: 'fixed_discount', pointsCost: 1000, discountValue: 300, isActive: true },
      { type: 'fixed_discount', pointsCost: 100, discountValue: 100, isActive: false },
      { type: 'free_product', pointsCost: 50, discountValue: null, isActive: true },
    ])).toBe(0.3);
    expect(valuePerPoint([])).toBeNull();
  });
});

// ── Runner + repair with mocked models ───────────────────────────────────────
const q = (result: any) => {
  const chain: any = { select: () => chain, sort: () => chain, limit: () => chain, skip: () => chain, lean: async () => result };
  return chain;
};

describe('posting runner: gift card movements', () => {
  it('posts each movement once (already-posted sources are skipped)', async () => {
    const cards = [{ _id: 'gc1', storeId: 's1', code: 'GC4F2A-9KRT', currency: 'PKR', initialValue: 5000, balance: 3800, issuedBy: 'purchase', purchaserUserId: 'aaaaaaaaaaaaaaaaaaaaaaaa', expiresAt: null, createdAt: D('2026-08-01') }];
    const db: any = {
      repositories: {
        storeModel: { find: () => q([{ _id: 's1', name: 'Kitab Ghar', managementType: 'self' }]) },
        giftCardModel: { find: () => q(cards) },
        orderModel: { find: () => q([]) },
        userModel: { find: () => q([{ _id: 'aaaaaaaaaaaaaaaaaaaaaaaa', name: 'Ayesha' }]) },
      },
    };
    const ledger: any = { postJournal: jest.fn(async () => ({ entry: {}, duplicate: false })) };
    const journals: any = { find: () => q([{ source: { id: 't1' } }]) };
    const marks: any = { find: () => q([]), deleteOne: jest.fn(async () => ({})), updateOne: jest.fn(async () => ({})) };
    const svc = new PostingService(db, ledger, journals, marks, {} as any, {} as any);
    const stats = { posted: 0, skipped: 0, errors: 0, ms: 0 };
    const fx: any = { rate: async () => ({ fxRate: 1, flag: null }) };
    const docs = [
      { _id: 't1', storeId: 's1', giftCardId: 'gc1', type: 'issue', amount: 5000, checkoutId: 'pi_1', orderId: null, createdAt: D('2026-08-01') },
      { _id: 't2', storeId: 's1', giftCardId: 'gc1', type: 'redeem', amount: -1200, checkoutId: 'ck', orderId: null, createdAt: D('2026-08-03') },
    ];
    await (svc as any).processBatch('gift_card_tx', docs, fx, stats);
    expect(ledger.postJournal).toHaveBeenCalledTimes(1);
    const arg = ledger.postJournal.mock.calls[0][0];
    expect(arg.source).toEqual({ type: 'gift_card_tx', id: 't2', ref: 'Gift card GC…9KRT' });
    expect(arg.lines.find((l: any) => l.accountCode === A.giftCardLiability).party).toEqual({ type: 'customer', id: 'aaaaaaaaaaaaaaaaaaaaaaaa', name: 'Ayesha' });
    expect(stats.posted).toBe(1);
  });
});

describe('repair: gift card receipts already in Suspense', () => {
  const build = () => {
    const rowsData = [
      { btxId: 'b1', type: 'charge', classification: 'gift_card', status: 'posted', journalId: 'j1', paymentIntentId: 'pi_a', amount: 30, currency: 'USD' },
      { btxId: 'b2', type: 'charge', classification: 'gift_card', status: 'posted', journalId: 'j2', paymentIntentId: 'pi_b', amount: 20, currency: 'USD' },
      { btxId: 'b3', type: 'payment', classification: 'gift_card', status: 'error', journalId: null, paymentIntentId: 'pi_a', amount: 5, currency: 'USD' },
    ];
    const rows: any = { find: () => q(rowsData), updateOne: jest.fn(async () => ({})), updateMany: jest.fn(async () => ({})) };
    const journals: any = { findById: () => q({ _id: 'j1', date: D('2026-08-05'), number: 'JV-2026-27-000010', reversedBy: null }) };
    const ledger: any = { reverse: jest.fn(async () => ({ _id: 'r1' })) };
    const db: any = { repositories: { giftCardTransactionModel: { find: () => q([{ checkoutId: 'pi_a' }]) } } };
    const svc = new StripeSettlementService(db, ledger, rows, journals, {} as any, {} as any, null);
    return { svc, rows, ledger };
  };
  const actor = { id: 'owner', isOwner: true, permissions: null };

  it('dry run changes nothing and counts what it would do', async () => {
    const { svc, rows, ledger } = build();
    const r = await svc.repairGiftCardReceipts(actor, false);
    expect(r).toMatchObject({ apply: false, toReverse: 1, unissued: 1, relabelOnly: 1, reversed: 0, byCurrency: [{ currency: 'USD', amount: 30 }] });
    expect(ledger.reverse).not.toHaveBeenCalled();
    expect(rows.updateOne).not.toHaveBeenCalled();
    expect(rows.updateMany).not.toHaveBeenCalled();
  });

  it('apply reverses the Suspense entry on its own date and relabels the rest', async () => {
    const { svc, rows, ledger } = build();
    const r = await svc.repairGiftCardReceipts(actor, true);
    expect(r.reversed).toBe(1);
    expect(ledger.reverse).toHaveBeenCalledWith(actor, 'j1', '2026-08-05', expect.stringContaining('JV-2026-27-000010'));
    expect(rows.updateOne).toHaveBeenCalledWith({ btxId: 'b1' }, { $set: expect.objectContaining({ status: 'skipped' }) });
    expect(rows.updateMany).toHaveBeenCalledWith({ btxId: { $in: ['b2'] } }, { $set: { classification: 'gift_card_unissued' } });
  });
});
