/* eslint-disable prettier/prettier */
/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/require-await -- mock-heavy tests */
import {
  accountHints, graceEndsAt, instantDecision, payeeFits, pkrAmount, proofWindowOpen, quoteExpiresAt, renewalStageDue,
} from './bank-payments.util';
import { receiptUsedElsewhere } from './receipt-reuse';
import { BankPaymentsService } from './bank-payments.service';
import { SellerPlatformSubscriptionsService } from '../platform-plans/seller-platform-subscriptions.service';
import { PlatformAddonsService } from '../platform-plans/platform-addons.service';
import { PremiumService } from '../premium/premium.service';

const DAY = 86_400_000;
const NOW = new Date('2026-12-04T10:00:00Z');
const today = NOW.toISOString().slice(0, 10);
/** A query result that can be awaited, .lean()ed, .select()ed or .sort()ed. */
const q = (v: any): any => Object.assign(Promise.resolve(v), { lean: async () => v, select: () => q(v), sort: () => q(v), limit: () => q(v), skip: () => q(v) });

const HINTS = accountHints({ bankName: 'BankIslami', accountTitle: 'EDUDEEN', accountNumber: '2010 5338', iban: 'PK12BKIP0000002010005338' } as any);
const MATCH = { status: 'match' as const, payeeRead: 'EDUDEEN ****5338', dateRead: today, flags: [], note: 'ok' };

describe('bank transfer rules', () => {
  it('PKR amount is whole rupees at the given rate; nothing without a rate', () => {
    expect(pkrAmount(29, 280.5)).toBe(8135);
    expect(pkrAmount(29, null)).toBeNull();
    expect(pkrAmount(0, 280)).toBeNull();
  });

  it('quote holds 48 hours and receipts are accepted a day after', () => {
    const exp = quoteExpiresAt(NOW);
    expect(exp.getTime() - NOW.getTime()).toBe(48 * 3_600_000);
    expect(proofWindowOpen(exp, new Date(exp.getTime() + 23 * 3_600_000))).toBe(true);
    expect(proofWindowOpen(exp, new Date(exp.getTime() + 25 * 3_600_000))).toBe(false);
  });

  it('payee fits by last 4 digits (masked receipts) or by account title', () => {
    expect(payeeFits('A/C ****5338', HINTS)).toBe(true);
    expect(payeeFits('Edudeen Marketplace', HINTS)).toBe(true);
    expect(payeeFits('Ali Khan ****1234', HINTS)).toBe(false);
    expect(payeeFits('Ali Khan', HINTS)).toBe(false);
    expect(payeeFits(null, HINTS)).toBe(false);
  });

  it('gives access at once only for a clean, recent, Edudeen-addressed, never-used receipt', () => {
    expect(instantDecision(MATCH, false, HINTS, NOW)).toMatchObject({ activate: true, code: 'ok' });
    expect(instantDecision(MATCH, true, HINTS, NOW)).toMatchObject({ activate: false, code: 'duplicate' });
    expect(instantDecision({ ...MATCH, status: 'skipped' }, false, HINTS, NOW)).toMatchObject({ activate: false, code: 'check_off' });
    expect(instantDecision({ ...MATCH, status: 'unreadable' }, false, HINTS, NOW)).toMatchObject({ activate: false, code: 'unreadable' });
    expect(instantDecision({ ...MATCH, status: 'mismatch', note: 'Short by PKR 500.' }, false, HINTS, NOW).reason).toContain('Short by PKR 500.');
    expect(instantDecision({ ...MATCH, flags: ['edited_looking'] }, false, HINTS, NOW).activate).toBe(false);
    expect(instantDecision({ ...MATCH, payeeRead: 'Someone else 1111' }, false, HINTS, NOW)).toMatchObject({ activate: false, code: 'payee' });
    expect(instantDecision({ ...MATCH, dateRead: null }, false, HINTS, NOW)).toMatchObject({ activate: false, code: 'date' });
    expect(instantDecision({ ...MATCH, dateRead: '2026-11-20' }, false, HINTS, NOW)).toMatchObject({ activate: false, code: 'date' });
    expect(instantDecision(null, false, HINTS, NOW).activate).toBe(false);
  });

  it('renewal messages: 7 days, 2 days, then during the 5 grace days; each once per period', () => {
    const end = new Date(NOW.getTime() + 6 * DAY);
    expect(renewalStageDue(end, NOW)).toMatchObject({ stage: 'd7', daysLeft: 6 });
    expect(renewalStageDue(new Date(NOW.getTime() + 8 * DAY), NOW)).toBeNull();
    expect(renewalStageDue(new Date(NOW.getTime() + 1.5 * DAY), NOW)?.stage).toBe('d2');
    const ended = new Date(NOW.getTime() - 2 * DAY);
    const due = renewalStageDue(ended, NOW)!;
    expect(due.stage).toBe('ended');
    expect(renewalStageDue(ended, NOW, [due.key])).toBeNull();
    expect(renewalStageDue(new Date(NOW.getTime() - 6 * DAY), NOW)).toBeNull();
    expect(graceEndsAt(ended).getTime() - ended.getTime()).toBe(5 * DAY);
  });

  it('a receipt reused anywhere (same image or same reference) is caught', async () => {
    const a: any = { exists: jest.fn().mockResolvedValue(null) };
    const b: any = { exists: jest.fn().mockResolvedValue({ _id: 'x' }) };
    expect(await receiptUsedElsewhere([{ model: a, refField: 'referenceKey', excludeId: 'p1' }, { model: b, refField: 'transactionReferenceKey' }], 'hash', 'REF123')).toBe(true);
    expect(a.exists.mock.calls[0][0]).toEqual({ $or: [{ proofHash: 'hash' }, { referenceKey: 'REF123' }], _id: { $ne: 'p1' } });
    expect(b.exists.mock.calls[0][0]).toEqual({ $or: [{ proofHash: 'hash' }, { transactionReferenceKey: 'REF123' }] });
    expect(await receiptUsedElsewhere([{ model: b, refField: 'r' }], null, null)).toBe(false);
  });
});

// ── plans ────────────────────────────────────────────────────────────────────

const BUSINESS = { _id: 'plan-biz', name: 'Business', isFree: false, monthlyPriceUSD: 29, yearlyPriceUSD: 290 };
const FREE = { _id: 'plan-free', name: 'Free', isFree: true };

function subsWith(subOver: any = {}, opts: any = {}) {
  const sub: any = {
    _id: 'sub1', storeId: 'store1', sellerId: 'seller1', platformPlanId: 'plan-biz', billingInterval: 'monthly', amountUSD: 29, status: 'active',
    paymentProvider: 'bank', providerSubscriptionId: null, currentPeriodStart: new Date(Date.now() - 20 * DAY), currentPeriodEnd: new Date(Date.now() + 10 * DAY),
    planHistory: [], totalPaidUSD: 29, creditBalanceUSD: 0, save: jest.fn().mockResolvedValue(undefined), ...subOver,
  };
  const invoiceModel: any = {
    findOne: jest.fn(() => q(opts.existingInvoice ?? null)),
    create: jest.fn(async (d: any) => ({ _id: 'inv1', ...d })),
    findOneAndUpdate: jest.fn(() => q(opts.updatedInvoice ?? null)),
    countDocuments: jest.fn().mockResolvedValue(0),
  };
  const planModel: any = {
    findOne: jest.fn((f: any) => q(f?.isFree ? FREE : BUSINESS)),
    findById: jest.fn((id: string) => q(id === 'plan-free' ? FREE : BUSINESS)),
  };
  const subModel: any = { findOne: jest.fn(() => q(sub)), find: jest.fn(() => q([sub])), updateOne: jest.fn().mockResolvedValue({}) };
  const svc: any = Object.create(SellerPlatformSubscriptionsService.prototype);
  const gateway: any = { cancelProviderSubscription: jest.fn().mockResolvedValue(undefined) };
  const notifications: any = { sendPlanUpgraded: jest.fn().mockResolvedValue(undefined), sendPlanEnded: jest.fn().mockResolvedValue(undefined) };
  Object.assign(svc, {
    logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
    db: { repositories: {
      platformPlanModel: planModel, sellerPlatformSubscriptionModel: subModel, platformPlanInvoiceModel: invoiceModel,
      subscriptionCounterModel: { findOneAndUpdate: jest.fn().mockResolvedValue({ seq: 7 }) },
      sellerModel: { findById: () => q({ name: 'S', email: 's@x.co' }) }, storeModel: { findById: () => q({ name: 'Store', badges: [] }), updateOne: jest.fn() },
    } },
    gateway, notifications, activityLogService: { log: jest.fn() },
  });
  svc.syncFeaturedBadge = jest.fn().mockResolvedValue(undefined);
  return { svc: svc as SellerPlatformSubscriptionsService & Record<string, any>, sub, invoiceModel, gateway, notifications };
}

describe('bank-paid plans', () => {
  it('a renewal of the same plan extends from the current period end', async () => {
    const { svc, sub, invoiceModel } = subsWith();
    const before = new Date(sub.currentPeriodEnd);
    const r = await svc.activateBankPaidPlan({ storeId: 'store1', sellerId: 'seller1', planId: 'plan-biz', interval: 'monthly', amountUSD: 29, amountPKR: 8135, bankPaymentId: 'bp1' });
    expect(r.renewal).toBe(true);
    expect(sub.currentPeriodEnd.getTime()).toBeGreaterThan(before.getTime() + 27 * DAY);
    expect(sub.paymentProvider).toBe('bank');
    expect(invoiceModel.create).toHaveBeenCalledWith(expect.objectContaining({ status: 'paid', paymentMethodType: 'bank_transfer', providerChargeId: 'bank:bp1', type: 'recurring', amountUSD: 29 }));
  });

  it('a new plan starts now, cancels the Stripe subscription and books the prorated amount', async () => {
    const { svc, sub, gateway, invoiceModel, notifications } = subsWith({ platformPlanId: 'plan-free', amountUSD: 0, paymentProvider: 'stripe', providerSubscriptionId: 'sub_stripe', status: 'expired' });
    await svc.activateBankPaidPlan({ storeId: 'store1', sellerId: 'seller1', planId: 'plan-biz', interval: 'yearly', amountUSD: 290, amountPKR: 81345, bankPaymentId: 'bp2' });
    expect(gateway.cancelProviderSubscription).toHaveBeenCalledWith('sub_stripe');
    expect((svc as any).db.repositories.sellerPlatformSubscriptionModel.updateOne).toHaveBeenCalledWith({ _id: 'sub1' }, { $set: { providerSubscriptionId: null } });
    expect(sub.providerSubscriptionId).toBeNull();
    expect(sub.status).toBe('active');
    expect(sub.amountUSD).toBe(290);
    expect(sub.currentPeriodEnd.getTime()).toBeGreaterThan(Date.now() + 360 * DAY);
    expect(invoiceModel.create.mock.calls[0][0].type).toBe('initial');
    expect(notifications.sendPlanUpgraded).toHaveBeenCalled();
  });

  it('activating the same payment twice changes nothing', async () => {
    const { svc, sub, invoiceModel } = subsWith({}, { existingInvoice: { _id: 'inv0', invoiceNumber: 'PINV-1' } });
    await svc.activateBankPaidPlan({ storeId: 'store1', sellerId: 'seller1', planId: 'plan-biz', interval: 'monthly', amountUSD: 29, amountPKR: 8135, bankPaymentId: 'bp1' });
    expect(invoiceModel.create).not.toHaveBeenCalled();
    expect(sub.save).not.toHaveBeenCalled();
  });

  it('reversing a stacked renewal shortens the period; reversing a first payment returns the store to the free plan', async () => {
    const stacked = subsWith({ currentPeriodEnd: new Date(Date.now() + 40 * DAY) }, { updatedInvoice: { _id: 'inv1', storeId: 'store1', platformPlanId: 'plan-biz', amountUSD: 29, type: 'recurring' } });
    stacked.invoiceModel.findOne.mockReturnValueOnce(q({ _id: 'inv1', amountUSD: 29 }));
    expect(await stacked.svc.reverseBankPaidPlan('inv1')).toEqual({ downgraded: false });
    expect(stacked.sub.currentPeriodEnd.getTime()).toBeLessThan(Date.now() + 15 * DAY);
    expect(stacked.invoiceModel.findOneAndUpdate.mock.calls[0][1].$set).toMatchObject({ status: 'refunded', refundedAmountUSD: 29 });

    const first = subsWith({}, { updatedInvoice: { _id: 'inv1', storeId: 'store1', platformPlanId: 'plan-biz', amountUSD: 29, type: 'initial' } });
    first.invoiceModel.findOne.mockReturnValueOnce(q({ _id: 'inv1', amountUSD: 29 }));
    expect(await first.svc.reverseBankPaidPlan('inv1')).toEqual({ downgraded: true });
    expect(first.sub.platformPlanId).toBe('plan-free');
    expect(first.sub.status).toBe('expired');
  });

  it('a bank-paid plan not renewed within the grace days moves to the free plan', async () => {
    const { svc, sub, notifications } = subsWith({ currentPeriodEnd: new Date(Date.now() - 6 * DAY) });
    const r = await svc.expireLapsedBankPlans(5);
    expect(r.expired).toBe(1);
    expect(sub.platformPlanId).toBe('plan-free');
    expect(notifications.sendPlanEnded).toHaveBeenCalled();
  });

  it('an admin grant cannot overwrite a running bank-paid plan', async () => {
    const { svc } = subsWith();
    svc.ensureDefaultSubscription = jest.fn();
    (svc as any).db.repositories.planModel = undefined;
    (svc as any).db.repositories.storeModel.findById = () => q({ _id: 'store1', sellerId: 'seller1' });
    await expect(svc.adminGrantPlan('admin1', 'store1', 'plan-biz', 30)).rejects.toThrow(/bank transfer/);
  });
});

// ── AI credit packs ─────────────────────────────────────────────────────────

describe('bank-paid AI credits', () => {
  function addonsWith(balance: number, addon: any) {
    const svc: any = Object.create(PlatformAddonsService.prototype);
    const ai = { grant: jest.fn().mockResolvedValue(undefined), deduct: jest.fn().mockResolvedValue(undefined), getBalance: jest.fn().mockResolvedValue(balance) };
    const addonModel: any = { findOne: jest.fn(() => q(null)), create: jest.fn(async (d: any) => ({ _id: 'ad1', ...d })), findOneAndUpdate: jest.fn(() => q(addon)) };
    Object.assign(svc, { logger: { warn: jest.fn() }, aiCreditsService: ai, activityLogService: { log: jest.fn() }, db: { repositories: { platformAddonPurchaseModel: addonModel } } });
    return { svc: svc as PlatformAddonsService, ai, addonModel };
  }
  it('grants 500 credits per pack and records the bank purchase', async () => {
    const { svc, ai, addonModel } = addonsWith(0, null);
    const r = await svc.grantBankAddon({ storeId: 's1', sellerId: 'u1', addonType: 'extra_ai_credits', quantity: 2, amountUSD: 20, bankPaymentId: 'bp1' });
    expect(r.credits).toBe(1000);
    expect(ai.grant).toHaveBeenCalledWith('s1', 'u1', 1000, expect.any(String), 'purchase');
    expect(addonModel.create).toHaveBeenCalledWith(expect.objectContaining({ paymentMethodType: 'bank_transfer', bankPaymentId: 'bp1', providerChargeId: null }));
  });
  it('reversal takes back only the credits still unspent', async () => {
    const { svc, ai } = addonsWith(300, { _id: 'ad1', storeId: 's1', sellerId: 'u1', quantity: 1 });
    expect(await svc.reverseBankAddon('ad1')).toEqual({ creditsTaken: 300, creditsAlreadySpent: 200 });
    expect(ai.deduct).toHaveBeenCalledWith('s1', 'u1', 300, expect.any(String));
  });
});

// ── receipt upload → instant access or the team ─────────────────────────────

function bankSvc(check: any, opts: { duplicate?: boolean } = {}) {
  const payment: any = { _id: 'bp1', storeId: 'store1', sellerId: 'seller1', kind: 'plan', planId: 'plan-biz', planName: 'Business', billingInterval: 'monthly', amountUSD: 29, amountPKR: 8135, status: 'awaiting_proof', quoteExpiresAt: new Date(Date.now() + DAY) };
  let state = { ...payment };
  const model: any = {
    findOne: jest.fn(() => q(state)),
    findById: jest.fn(() => q(state)),
    findOneAndUpdate: jest.fn((f: any, u: any) => {
      const allowed = f.status?.$in ?? [f.status];
      if (!allowed.includes(state.status)) return q(null);
      state = { ...state, ...u.$set };
      return q(state);
    }),
    updateOne: jest.fn(async (_f: any, u: any) => { state = { ...state, ...u.$set }; return { modifiedCount: 1 }; }),
    exists: jest.fn().mockResolvedValue(opts.duplicate ? { _id: 'other' } : null),
  };
  const subs: any = { verifyStoreOwnership: jest.fn(), activateBankPaidPlan: jest.fn().mockResolvedValue({ invoiceId: 'inv1', invoiceNumber: 'PINV-1', periodEnd: new Date(Date.now() + 30 * DAY), renewal: false }) };
  const addons: any = { grantBankAddon: jest.fn(), reverseBankAddon: jest.fn().mockResolvedValue({ creditsTaken: 500, creditsAlreadySpent: 0 }) };
  const notify = jest.fn().mockResolvedValue(undefined);
  const postJournal = jest.fn().mockResolvedValue({});
  const svc: any = Object.create(BankPaymentsService.prototype);
  Object.assign(svc, {
    logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
    model, premiumPayments: { exists: jest.fn().mockResolvedValue(null) }, roles: { find: () => q([]) },
    db: { repositories: { storeModel: { findById: () => q({ _id: 'store1', name: 'Kids Books', sellerId: 'seller1' }) }, manualPaymentProofModel: { exists: jest.fn().mockResolvedValue(null) }, adminModel: { find: () => q([{ _id: 'admin1' }]) } } },
    uploads: { uploadPrivateFile: jest.fn().mockResolvedValue({ publicId: 'pid', resourceType: 'image' }), generateSignedUrl: jest.fn(() => 'https://signed') },
    adminConfig: { getPlatformTransferDetails: jest.fn().mockResolvedValue({ accountTitle: 'EDUDEEN', accountNumber: '20105338' }) },
    subs, addons, receipts: { check: jest.fn().mockResolvedValue(check) },
    notifications: { notify }, activity: { log: jest.fn() },
    moduleRef: { get: () => ({ postJournal, journals: { exists: jest.fn().mockResolvedValue({ _id: 'j1' }) } }) },
  });
  return { svc: svc as BankPaymentsService, subs, addons, model, notify, postJournal, state: () => state };
}
const FILE: any = { originalname: 'receipt.png', mimetype: 'image/png', buffer: Buffer.from('png-bytes'), size: 9 };

describe('seller uploads the receipt', () => {
  it('a matching receipt gives the plan at once and asks the team to confirm', async () => {
    const t = bankSvc({ ...MATCH, dateRead: new Date().toISOString().slice(0, 10), payeeRead: 'EDUDEEN 5338' });
    const r: any = await t.svc.sellerSubmitProof('seller1', 'store1', 'bp1', { transactionReference: 'TXN 998877' }, FILE);
    expect(r.data.activated).toBe(true);
    expect(t.state().status).toBe('active');
    expect(t.state().autoApproved).toBe(true);
    expect(t.subs.activateBankPaidPlan).toHaveBeenCalledWith(expect.objectContaining({ planId: 'plan-biz', bankPaymentId: 'bp1', amountPKR: 8135 }));
    expect(t.state().invoiceId).toBe('inv1');
  });

  it('a short or unclear receipt waits for the team', async () => {
    const t = bankSvc({ status: 'mismatch', note: 'Receipt shows PKR 5,000 but the order is PKR 8,135.', flags: ['amount_mismatch'] });
    const r: any = await t.svc.sellerSubmitProof('seller1', 'store1', 'bp1', {}, FILE);
    expect(r.data.activated).toBe(false);
    expect(t.state().status).toBe('pending_review');
    expect(t.state().holdReason).toBe('mismatch');
    expect(t.subs.activateBankPaidPlan).not.toHaveBeenCalled();
  });

  it('a receipt already used for another payment waits for the team', async () => {
    const t = bankSvc({ ...MATCH, dateRead: new Date().toISOString().slice(0, 10) }, { duplicate: true });
    await t.svc.sellerSubmitProof('seller1', 'store1', 'bp1', {}, FILE);
    expect(t.state().status).toBe('pending_review');
    expect(t.state().holdReason).toBe('duplicate');
  });

  it('if giving access fails the payment goes back to the team, not lost', async () => {
    const t = bankSvc({ ...MATCH, dateRead: new Date().toISOString().slice(0, 10) });
    t.subs.activateBankPaidPlan.mockRejectedValue(new Error('db down'));
    const r: any = await t.svc.sellerSubmitProof('seller1', 'store1', 'bp1', {}, FILE);
    expect(r.data.activated).toBe(false);
    expect(t.state().status).toBe('pending_review');
    expect(t.state().holdReason).toBe('activation_failed');
  });

  it('team approves a waiting receipt (access given) and reverses an AI credit pack (credits + books undone)', async () => {
    const t = bankSvc({ status: 'skipped' });
    await t.svc.sellerSubmitProof('seller1', 'store1', 'bp1', {}, FILE);
    await t.svc.adminConfirm('admin1', 'bp1');
    expect(t.state().status).toBe('confirmed');
    expect(t.subs.activateBankPaidPlan).toHaveBeenCalledTimes(1);

    const a = bankSvc({ status: 'skipped' });
    Object.assign(a.state(), {});
    (a.svc as any).model.findOneAndUpdate = jest.fn(() => q({ _id: 'bp9', storeId: 'store1', sellerId: 'seller1', kind: 'addon', quantity: 1, amountPKR: 2805, addonPurchaseId: 'ad1', status: 'reversed' }));
    await a.svc.adminReverse('admin1', 'bp9', 'Not in the bank statement');
    expect(a.addons.reverseBankAddon).toHaveBeenCalledWith('ad1');
    expect(a.postJournal).toHaveBeenCalledWith(expect.objectContaining({ source: expect.objectContaining({ type: 'bank_addon_reversal', id: 'bp9' }) }));
  });
});

// ── Premium: same check, instant on a match ─────────────────────────────────

describe('Premium bank transfer is checked automatically', () => {
  function premiumWith(check: any) {
    let state: any = { _id: 'pp1', userId: 'u1', planId: 'plan1', interval: 'monthly', amountUSD: 5, amountPKR: 1403, status: 'awaiting_proof', save: jest.fn(async function (this: any) { state = { ...state, ...this }; }) };
    const doc = state;
    const paymentModel: any = {
      findOne: jest.fn(async () => doc),
      findById: jest.fn(() => q(state)),
      updateOne: jest.fn(async (_f: any, u: any) => { Object.assign(state, u.$set); return {}; }),
      findOneAndUpdate: jest.fn((f: any, u: any) => { if (state.status !== f.status) return q(null); Object.assign(state, u.$set); return q({ ...state }); }),
      exists: jest.fn().mockResolvedValue(null),
    };
    const svc: any = Object.create(PremiumService.prototype);
    const activate = jest.fn().mockResolvedValue({ currentPeriodEnd: new Date(Date.now() + 30 * DAY) });
    Object.assign(svc, {
      logger: { warn: jest.fn(), error: jest.fn() }, paymentModel, planModel: { findById: () => q({ _id: 'plan1', name: 'Premium' }) },
      uploadService: { uploadPrivateFile: jest.fn().mockResolvedValue({ publicId: 'pid', resourceType: 'image' }), generateSignedUrl: () => 'u' },
      adminConfig: { getPlatformTransferDetails: jest.fn().mockResolvedValue({ accountTitle: 'EDUDEEN', accountNumber: '20105338' }) },
      receipts: { check: jest.fn().mockResolvedValue(check) },
      db: { repositories: { manualPaymentProofModel: { exists: jest.fn().mockResolvedValue(null) }, userModel: { findById: () => q({ email: 'a@b.c' }) } } },
      notifications: { notify: jest.fn().mockResolvedValue(undefined) }, activityLog: { log: jest.fn() },
    });
    svc.activate = activate;
    return { svc, state: () => state, activate };
  }
  it('a matching receipt makes the buyer a member at once (auto-approved, team confirms later)', async () => {
    const t = premiumWith({ ...MATCH, dateRead: new Date().toISOString().slice(0, 10) });
    const r: any = await t.svc.submitProof('u1', '507f1f77bcf86cd799439011', { transactionReference: 'TXN12345' }, FILE);
    expect(t.activate).toHaveBeenCalledWith('u1', expect.anything(), 'monthly', 'bank_transfer');
    expect(t.state().status).toBe('approved');
    expect(t.state().autoApproved).toBe(true);
    expect(r.data.activated).toBe(true);
  });
  it('anything unclear stays pending for the team', async () => {
    const t = premiumWith({ status: 'unreadable', flags: [] });
    await t.svc.submitProof('u1', '507f1f77bcf86cd799439011', {}, FILE);
    expect(t.activate).not.toHaveBeenCalled();
    expect(t.state().status).toBe('pending');
    expect(t.state().holdReason).toBe('unreadable');
  });
});
