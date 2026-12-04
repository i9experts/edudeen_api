/* eslint-disable prettier/prettier */
import { BadRequestException, ConflictException } from '@nestjs/common';
import {
  DEFAULT_TRUST_SETTINGS, applyStoreRules, blockKey, isWeakAddress, needsApproval, normaliseSettings, normaliseStoreRules, payoutFlags, scoreBuyer,
  trustSellerView, withDefaults, BuyerSignals,
} from './trust.util';
import { TrustService, maskPhone, phoneVariants } from './trust.service';
import { hashPhoneOtp } from '../phone-verification/phone-otp.util';
import { permissionForRequest } from '../staff/permissions';
import { approvalRouteFor } from '../staff/approvals';

const base: BuyerSignals = {
  blocked: null, trusted: false, refusals: 0, phoneVerified: true, accountAgeDays: 400, deliveredOrders: 5, orderValuePKR: 3000,
  biggestDeliveredPKR: 4000, phoneAccounts: 1, codOrders24h: 0, addressWeak: false,
};

describe('Trust: buyer score', () => {
  it('a known good buyer is low risk with nothing to do', () => {
    const a = scoreBuyer(base);
    expect(a).toMatchObject({ score: 0, level: 'low', otp: false, hold: false });
  });

  it('a new account with an unverified phone and a large first order asks for a code and is held', () => {
    const a = scoreBuyer({ ...base, phoneVerified: false, accountAgeDays: 0.2, deliveredOrders: 0, orderValuePKR: 25000, biggestDeliveredPKR: 0 });
    // unverified 20 + new 10 + first 10 + large 15 = 55
    expect(a.score).toBe(55);
    expect(a.level).toBe('high');
    expect(a).toMatchObject({ otp: true, hold: true });
    expect(a.reasons[0].text).toMatch(/Phone number not verified/);
    expect(a.reasons.map((r) => r.text).join(' ')).toMatch(/created today/);
  });

  it('confirming the phone can bring the same order down to medium (code only, no hold)', () => {
    const a = scoreBuyer({ ...base, phoneVerified: true, accountAgeDays: 0.2, deliveredOrders: 0, orderValuePKR: 25000, biggestDeliveredPKR: 0 });
    expect(a).toMatchObject({ score: 35, level: 'medium', otp: true, hold: false });
  });

  it('refusals count per parcel up to two, and 2 refusals alone make a buyer high risk', () => {
    expect(scoreBuyer({ ...base, refusals: 1 }).score).toBe(30);
    expect(scoreBuyer({ ...base, refusals: 2 })).toMatchObject({ score: 60, level: 'high' });
    expect(scoreBuyer({ ...base, refusals: 9 }).score).toBe(60);
  });

  it('a big order against a buyer\'s history, shared phones, bursts and weak addresses add up', () => {
    const a = scoreBuyer({ ...base, orderValuePKR: 13000, biggestDeliveredPKR: 4000, phoneAccounts: 3, codOrders24h: 2, addressWeak: true });
    expect(a.reasons.map((r) => r.code).sort()).toEqual(['large_order', 'shared_phone', 'velocity', 'weak_address']);
    expect(a.score).toBe(65);
  });

  it('blocked buyers never see COD; trusted buyers keep their history but stay low', () => {
    expect(scoreBuyer({ ...base, blocked: 'Phone number is on the blocklist' })).toMatchObject({ level: 'blocked', score: 100 });
    expect(scoreBuyer({ ...base, refusals: 2, trusted: true })).toMatchObject({ level: 'low', score: 24, otp: false, hold: false });
  });

  it('settings change what each level asks for', () => {
    const cfg = normaliseSettings({ actions: { medium: { otp: false }, high: { hold: false } } });
    expect(scoreBuyer({ ...base, refusals: 1 }, cfg)).toMatchObject({ level: 'medium', otp: false, hold: false });
    expect(scoreBuyer({ ...base, refusals: 2 }, cfg)).toMatchObject({ level: 'high', otp: true, hold: false });
  });
});

describe('Trust: store rules, blocklist keys, addresses', () => {
  const low = scoreBuyer(base);
  const high = scoreBuyer({ ...base, refusals: 2 });
  it('applies the store limit, minimum level and always-code rule', () => {
    expect(applyStoreRules(low, { maxCodPKR: 5000, blockFrom: null, alwaysOtp: false }, 6000)).toMatchObject({ allowed: false });
    expect(applyStoreRules(high, { maxCodPKR: null, blockFrom: 'high', alwaysOtp: false }, 100).allowed).toBe(false);
    expect(applyStoreRules(low, { maxCodPKR: null, blockFrom: 'medium', alwaysOtp: true }, 100)).toEqual({ allowed: true, reason: null, otp: true });
    expect(applyStoreRules(low, null, 100)).toEqual({ allowed: true, reason: null, otp: false });
  });
  it('normalises store rules from the seller form', () => {
    expect(normaliseStoreRules({ maxCodPKR: '15000', blockFrom: 'high', alwaysOtp: true })).toEqual({ maxCodPKR: 15000, blockFrom: 'high', alwaysOtp: true });
    expect(normaliseStoreRules({ maxCodPKR: '', blockFrom: 'low' })).toEqual({ maxCodPKR: null, blockFrom: null, alwaysOtp: false });
    expect(() => normaliseStoreRules({ maxCodPKR: -5 })).toThrow(BadRequestException);
  });
  it('matches the same phone, email or address however it was written', () => {
    expect(blockKey('phone', '0300-1234567')).toBe('+923001234567');
    expect(blockKey('phone', '+92 300 1234567')).toBe('+923001234567');
    expect(blockKey('email', ' Ali@Example.com ')).toBe('ali@example.com');
    expect(blockKey('address', 'House 12, Street 4, Gulberg, Lahore')).toBe(blockKey('address', 'house 12 street 4 gulberg lahore'));
    expect(blockKey('phone', 'abc')).toBeNull();
    expect(blockKey('address', 'Lahore')).toBeNull();
  });
  it('flags addresses too short to find', () => {
    expect(isWeakAddress('near masjid')).toBe(true);
    expect(isWeakAddress('House 12, Street 4, Gulberg III')).toBe(false);
  });
  it('phone helpers', () => {
    expect(phoneVariants('+923001234567')).toEqual(expect.arrayContaining(['+923001234567', '923001234567', '03001234567', '3001234567']));
    expect(maskPhone('+923001234567')).toBe('+92300•••4567');
  });
});

describe('Trust: settings', () => {
  it('fills defaults for stored documents missing newer fields', () => {
    const s = withDefaults({ thresholds: { medium: 30 } });
    expect(s.thresholds).toEqual({ medium: 30, high: 50 });
    expect(s.approvals).toEqual(DEFAULT_TRUST_SETTINGS.approvals);
  });
  it('checks numbers, reads percentages typed as whole numbers, and keeps high above medium', () => {
    const s = normaliseSettings({ payout: { refundRate: 25 }, approvals: { refundMinPKR: '10000', ownersToo: false } });
    expect(s.payout.refundRate).toBe(0.25);
    expect(s.approvals).toEqual({ payoutAll: true, refundMinPKR: 10000, ownersToo: false });
    expect(() => normaliseSettings({ thresholds: { medium: 60, high: 50 } })).toThrow(/above the medium/);
    expect(() => normaliseSettings({ weights: { refusal: 500 } })).toThrow(BadRequestException);
  });
  it('decides which money actions need a second person', () => {
    expect(needsApproval('payout', 10)).toBe(true);
    expect(needsApproval('refund', 19999)).toBe(false);
    expect(needsApproval('refund', 20000)).toBe(true);
  });
});

describe('Trust: payout flags and seller view', () => {
  it('flags a fresh bank change, refund and cancel spikes, shared accounts and self-orders', () => {
    const f = payoutFlags({ bankChangedDaysAgo: 2, orders30: 10, refunded30: 3, cancelled30: 4, bankSharedWithStores: 1, selfOrders30: 2 });
    expect(f.map((x) => x.code)).toEqual(['bank_changed', 'refund_rate', 'cancel_rate', 'shared_bank', 'self_orders']);
    expect(payoutFlags({ bankChangedDaysAgo: 40, orders30: 3, refunded30: 3, cancelled30: 0, bankSharedWithStores: 0, selfOrders30: 0 })).toEqual([]);
  });
  it('sellers see the level and plain reasons only', () => {
    expect(trustSellerView({ trustRisk: { level: 'high', score: 60, reasons: [{ code: 'refusals', points: 60, text: '2 parcels refused' }], phoneVerified: true } }))
      .toEqual({ level: 'high', score: 60, label: 'High risk', reasons: ['2 parcels refused'], phoneVerified: true });
    expect(trustSellerView({})).toBeNull();
  });
});

describe('Trust: permissions and approvals routes', () => {
  it('maps the admin routes to trust.view / trust.manage', () => {
    expect(permissionForRequest('GET', '/api/admin/trust/cases')).toBe('trust.view');
    expect(permissionForRequest('POST', '/api/admin/trust/cases/64b000000000000000000001/approve')).toBe('trust.manage');
    expect(permissionForRequest('PUT', '/api/admin/trust/settings')).toBe('trust.manage');
  });
  it('payout approval and refund routes are known approval routes', () => {
    expect(approvalRouteFor('PATCH', '/api/admin/finance/payouts/64b000000000000000000001/approve')?.key).toBe('payout');
    expect(approvalRouteFor('PATCH', '/api/refund-request/64b000000000000000000001/approve')?.key).toBe('refund');
  });
});

// ── service ────────────────────────────────────────────────────────────────

const lean = (v: any) => ({ lean: async () => v, select: () => ({ lean: async () => v, sort: () => ({ limit: () => ({ lean: async () => v }) }) }), sort: () => ({ limit: () => ({ lean: async () => v }) }) });

function makeService(o: {
  user?: any; address?: any; buyer?: any; block?: any; incidents?: any[]; delivered?: any[]; recent?: number; stores?: any[]; otp?: any; channels?: boolean; settings?: any;
} = {}) {
  const incidents: any[] = o.incidents ?? [];
  const buyerUpdates: any[] = [];
  const cases: any[] = [];
  const orderUpdates: any[] = [];
  const otpState: any = { doc: o.otp ?? null };
  const models = {
    settings: { findOne: () => lean(o.settings ? { value: o.settings } : null), updateOne: jest.fn(async () => ({})) },
    block: { findOne: () => lean(o.block ?? null) },
    buyer: { findOne: () => lean(o.buyer ?? null), updateOne: jest.fn(async (...a: any[]) => { buyerUpdates.push(a); return { modifiedCount: 0, upsertedCount: 1 }; }) },
    incident: {
      find: () => ({ select: () => ({ sort: () => ({ limit: () => ({ lean: async () => incidents }) }) }) }),
      findOne: (q: any) => ({ select: () => ({ lean: async () => incidents.find((i) => i.key === q.key) ?? null }) }),
      create: jest.fn(async (d: any) => { incidents.push(d); return d; }),
      updateOne: jest.fn(async () => ({})),
      countDocuments: jest.fn(async (q: any) => incidents.filter((i) => q.kind.$in.includes(i.kind)).length),
    },
    otp: {
      findOne: jest.fn((q: any) => (q.checkoutId && !q.verifiedAt ? otpState.doc : lean(otpState.doc?.verifiedAt ? otpState.doc : null))),
      updateOne: jest.fn(async (_f: any, u: any) => { otpState.doc = { ...(otpState.doc ?? {}), ...(u.$set ?? {}) }; if (u.$inc) otpState.doc.attempts = (otpState.doc.attempts ?? 0) + 1; return {}; }),
    },
    case: { create: jest.fn(async (d: any) => { const c = { _id: 'case1', ...d }; cases.push(c); return c; }), db: { models: {} } },
    roles: { find: () => lean([]) },
  };
  const repositories: any = {
    userModel: { findById: () => lean(o.user ?? { createdAt: new Date(Date.now() - 400 * 86400000), email: 'b@example.com', phoneVerified: false, phoneE164: null, name: 'Buyer' }), distinct: async () => [] },
    addressModel: { findById: () => lean(o.address ?? { phoneNumber: '03001234567', addressLine1: 'House 12, Street 4', addressLine2: 'Gulberg', city: 'Lahore' }), distinct: async () => [] },
    orderModel: {
      find: () => lean(o.delivered ?? []),
      countDocuments: async () => o.recent ?? 0,
      updateOne: jest.fn(async (...a: any[]) => { orderUpdates.push(a); return { modifiedCount: 1 }; }),
      findById: () => lean({ _id: 'o1', userId: 'u1', paymentType: 'cash_on_delivery', orderNumber: '1001', currency: 'PKR', shippingAddress: { phoneNumber: '03001234567', city: 'Lahore' }, sellerOrders: [{ _id: 'so1', storeId: 's1', codAmount: 5000, subtotal: 30000, shippingFee: 250 }], totalAmount: 30250 }),
    },
    storeModel: { find: () => lean(o.stores ?? [{ _id: 's1', name: 'Paper Co', codRules: null }]) },
    adminModel: { find: () => lean([]) },
    checkoutModel: { findOne: () => lean({ _id: 'c1', addressId: '64b000000000000000000002', status: 'pending' }) },
  };
  const fx = { convert: async (n: number) => n * 280, convertWithSnapshots: (n: number) => n };
  const channels = { isAnyChannelConfigured: () => o.channels !== false, sendDirect: jest.fn(async () => ({ ok: true })) };
  const notifications = { notify: jest.fn(async () => undefined) };
  const svc = new TrustService(
    models.settings as any, models.block as any, models.buyer as any, models.incident as any, models.otp as any, models.case as any, models.roles as any,
    { repositories } as any, fx as any, notifications as any, channels as any, { log: jest.fn(async () => true) } as any, { get: jest.fn() } as any, undefined,
  );
  return { svc, incidents, buyerUpdates, cases, orderUpdates, channels, otpState, models };
}

const checkout = (total = 5000, storeId = 's1') => ({
  _id: 'c1', addressId: '64b000000000000000000002', currency: 'PKR', fxSnapshots: [],
  items: [{ type: 'physical', storeId, totalPrice: total, currency: 'PKR' }], shippingByStore: [{ storeId, fee: 250 }], shippingFee: 250,
});

describe('TrustService.assessCheckout / enforceCod', () => {
  it('a new buyer with an unverified phone must confirm it before a large COD order', async () => {
    const { svc } = makeService({ user: { createdAt: new Date(), email: 'n@example.com', phoneVerified: false } });
    const t = await svc.assessCheckout('u1', checkout(20000));
    expect(t).toMatchObject({ codAllowed: true, otpRequired: true, phoneMasked: '+92300•••4567', hold: true });
    await expect(svc.enforceCod('u1', checkout(20000))).rejects.toBeInstanceOf(ConflictException);
  });

  it('a phone confirmed by code in the last day counts as verified', async () => {
    const { svc } = makeService({ user: { createdAt: new Date(), phoneVerified: false }, otp: { userId: 'u1', phone: '+923001234567', verifiedAt: new Date() } });
    const t = await svc.assessCheckout('u1', checkout(2000));
    expect(t).toMatchObject({ phoneVerified: true, otpRequired: false });
  });

  it('blocked buyers get COD hidden with a reason and placement refused', async () => {
    const { svc } = makeService({ block: { kind: 'phone', key: '+923001234567', reason: 'Fake orders' } });
    const t = await svc.assessCheckout('u1', checkout());
    expect(t).toMatchObject({ codAllowed: false });
    expect(t?.reason).toMatch(/not available for this account/);
    await expect(svc.enforceCod('u1', checkout())).rejects.toBeInstanceOf(BadRequestException);
  });

  it('a store\'s own limit hides COD and names the store', async () => {
    const { svc } = makeService({ user: { createdAt: new Date(0), phoneVerified: true, phoneE164: '+923001234567' }, stores: [{ _id: 's1', name: 'Paper Co', codRules: { maxCodPKR: 3000 } }] });
    const t = await svc.assessCheckout('u1', checkout(5000));
    expect(t?.codAllowed).toBe(false);
    expect(t?.reason).toMatch(/^Paper Co: This store accepts cash on delivery up to PKR 3,000/);
  });

  it('without a WhatsApp/SMS channel: medium risk goes through flagged, high risk is held for a call', async () => {
    const medium = makeService({ channels: false, user: { createdAt: new Date(), phoneVerified: false } });
    expect(await medium.svc.assessCheckout('u1', checkout(2000))).toMatchObject({ otpRequired: false, hold: false, assessment: { level: 'medium' } });
    const cfg = { actions: { medium: { otp: true, hold: false }, high: { otp: true, hold: false } } };
    const high = makeService({ channels: false, settings: cfg, user: { createdAt: new Date(), phoneVerified: false } });
    expect(await high.svc.assessCheckout('u1', checkout(20000))).toMatchObject({ otpRequired: false, hold: true, assessment: { level: 'high' } });
  });

  it('admin-placed orders are scored but never asked for a code or held', async () => {
    const { svc } = makeService({ user: { createdAt: new Date(), phoneVerified: false } });
    const t = await svc.enforceCod('u1', checkout(20000), { byAdmin: true });
    expect(t).toMatchObject({ otpRequired: false, hold: false });
  });

  it('phase 2: a high-risk buyer pays an advance instead of a hold or a phone code (when a way to pay exists)', async () => {
    const { svc } = makeService({ user: { createdAt: new Date(), phoneVerified: false } });
    (svc as any).moduleRef.get = () => ({ anyMethod: async () => true });
    const t = await svc.assessCheckout('u1', checkout(20000));
    expect(t).toMatchObject({ otpRequired: false, hold: false, advance: { amountPKR: 4050 } });
    (svc as any).moduleRef.get = () => ({ anyMethod: async () => false });
    expect(await svc.assessCheckout('u1', checkout(20000))).toMatchObject({ advance: null, hold: true });
  });

  it('switched off: nothing is checked', async () => {
    const { svc } = makeService({ settings: { enabled: false } });
    expect(await svc.assessCheckout('u1', checkout())).toBeNull();
  });
});

describe('TrustService.recordOrders', () => {
  it('stores the score and holds a risky order with a review case', async () => {
    const { svc, orderUpdates, cases } = makeService();
    const t: any = { assessment: { score: 60, level: 'high', reasons: [{ code: 'refusals', points: 60, text: '2 parcels refused' }], otp: true, hold: true }, hold: true, holdReason: 'High risk (score 60)', phoneVerified: true, phone: '+923001234567', city: 'Lahore' };
    await svc.recordOrders([{ _id: 'o1', userId: 'u1', orderNumber: '1001', paymentType: 'cash_on_delivery', totalAmount: 5000, currency: 'PKR', sellerOrders: [{ storeId: 's1' }] }], t);
    expect(orderUpdates[0][1].$set.trustRisk).toMatchObject({ score: 60, level: 'high' });
    expect(orderUpdates[1][1].$set.adminHold).toMatchObject({ onHold: true, heldBy: 'system:trust' });
    expect(cases[0]).toMatchObject({ kind: 'order', orderId: 'o1', level: 'high', storeIds: ['s1'] });
  });

  it('prepaid orders are left alone', async () => {
    const { svc, orderUpdates } = makeService();
    await svc.recordOrders([{ _id: 'o2', paymentType: 'stripe', sellerOrders: [{ codAmount: 0 }] }], { assessment: { score: 0, level: 'low', reasons: [] }, hold: false } as any);
    expect(orderUpdates).toHaveLength(0);
  });
});

describe('TrustService.recordDeliveryOutcome', () => {
  it('counts a package once and blocks the buyer after the third refusal', async () => {
    const { svc, incidents, buyerUpdates } = makeService({ incidents: [{ key: 'x:1', kind: 'refused' }, { key: 'x:2', kind: 'returned' }] });
    await svc.recordDeliveryOutcome('o1', 'so1', 'refused', 'courier');
    await svc.recordDeliveryOutcome('o1', 'so1', 'refused', 'courier');
    expect(incidents.filter((i) => i.key === 'o1:so1')).toHaveLength(1);
    expect(incidents.find((i) => i.key === 'o1:so1')).toMatchObject({ userId: 'u1', phone: '+923001234567', amountPKR: 5000, kind: 'refused' });
    expect(buyerUpdates[0][1].$set).toMatchObject({ status: 'blocked', auto: true });
  });

  it('a failed attempt is not a refusal and does not block', async () => {
    const { svc, buyerUpdates } = makeService({ incidents: [{ key: 'x:1', kind: 'refused' }, { key: 'x:2', kind: 'returned' }] });
    await svc.recordDeliveryOutcome('o1', 'so1', 'failed', 'rider');
    expect(buyerUpdates).toHaveLength(0);
  });
});

describe('TrustService phone code', () => {
  it('verifies the right code once and counts wrong ones', async () => {
    const { svc, otpState } = makeService();
    const phone = '+923001234567';
    otpState.doc = { _id: 'r1', checkoutId: 'c1', userId: 'u1', phone, codeHash: hashPhoneOtp(phone, '123456'), expiresAt: new Date(Date.now() + 60_000), attempts: 0 };
    await expect(svc.verifyCodOtp('u1', '64b000000000000000000003', '111111')).rejects.toThrow(/not right/);
    expect(otpState.doc.attempts).toBe(1);
    await expect(svc.verifyCodOtp('u1', '64b000000000000000000003', '123456')).resolves.toMatchObject({ data: { verified: true } });
    expect(otpState.doc.codeHash).toBeNull();
  });

  it('sends a code to the delivery phone', async () => {
    const { svc, channels } = makeService();
    const res = await svc.sendCodOtp('u1', '64b000000000000000000003');
    expect(res.data.sentTo).toBe('+92300•••4567');
    expect(channels.sendDirect).toHaveBeenCalledWith(expect.objectContaining({ to: '+923001234567', event: 'phone_otp' }));
  });
});

describe('TrustService.approvalRule', () => {
  it('every payout needs a second person; refunds only when they can reach the limit', async () => {
    const { svc } = makeService();
    expect(await svc.approvalRule('payout', '/api/admin/finance/payouts/64b000000000000000000001/approve')).toMatchObject({ enforce: true, ownersToo: true });
    // console refund on a PKR 30,250 order: can reach PKR 20,000
    expect((await svc.approvalRule('admin_order_refund', '/api/admin/orders/64b000000000000000000001/refund')).enforce).toBe(true);
    expect((await svc.approvalRule('payment_proof', '/x')).enforce).toBe(false);
  });

  it('a refund request with an unknown amount is held', async () => {
    const { svc } = makeService();
    expect((await svc.approvalRule('refund', '/api/refund-request/64b000000000000000000001/approve')).enforce).toBe(true);
  });
});

// ── owners and the two-person rule ─────────────────────────────────────────
import { StaffExtrasService } from '../staff/staff-extras.service';

describe('Two-person rule for owners (StaffExtrasService.ownerApprovalGate)', () => {
  const PAYOUT = '/api/admin/finance/payouts/64b000000000000000000001/approve';
  function make(others: any[], rule = { enforce: true, ownersToo: true, reason: '' }, approved = false) {
    const created: any[] = [];
    const approvalModel: any = {
      findOneAndUpdate: jest.fn(async () => (approved ? { _id: 'a1' } : null)),
      findOne: jest.fn(async () => null),
      create: jest.fn(async (d: any) => { created.push(d); return { _id: 'req1', ...d }; }),
    };
    const adminModel: any = { find: () => ({ select: () => ({ lean: async () => others }) }), db: { models: { StaffRole: { find: () => ({ select: () => ({ lean: async () => [{ _id: 'r1', permissions: ['approvals.decide'] }] }) }) } } } };
    const trust: any = { approvalRule: jest.fn(async () => rule) };
    const svc = new StaffExtrasService(adminModel, {} as any, approvalModel, { findOne: () => ({ lean: async () => null }) } as any, {} as any, {} as any, trust);
    return { svc, created };
  }

  it('an owner\'s payout waits for a second owner', async () => {
    const { svc, created } = make([{ isStaff: false }]);
    const gate = await svc.ownerApprovalGate('owner1', 'Atiq', 'PATCH', PAYOUT);
    expect(gate).toMatchObject({ requestId: 'req1', created: true });
    expect(created[0]).toMatchObject({ requestedById: 'owner1', kind: 'payout' });
  });

  it('a staff member who can decide approvals counts as the second person', async () => {
    const { svc } = make([{ isStaff: true, staffStatus: 'active', staffRoleId: 'r1' }]);
    expect(await svc.ownerApprovalGate('owner1', 'Atiq', 'PATCH', PAYOUT)).not.toBe('proceed');
  });

  it('a lone owner is never locked out', async () => {
    const { svc } = make([{ isStaff: true, staffStatus: 'active', staffRoleId: 'none' }]);
    expect(await svc.ownerApprovalGate('owner1', 'Atiq', 'PATCH', PAYOUT)).toBe('proceed');
  });

  it('once approved, the owner repeats the action and it goes through', async () => {
    const { svc } = make([{ isStaff: false }], undefined, true);
    expect(await svc.ownerApprovalGate('owner1', 'Atiq', 'PATCH', PAYOUT)).toBe('proceed');
  });

  it('switched off for owners, or a small refund: no wait', async () => {
    expect(await make([{ isStaff: false }], { enforce: true, ownersToo: false, reason: '' }).svc.ownerApprovalGate('o', 'A', 'PATCH', PAYOUT)).toBe('proceed');
    expect(await make([{ isStaff: false }], { enforce: false, ownersToo: true, reason: '' }).svc.ownerApprovalGate('o', 'A', 'PATCH', '/api/refund-request/64b000000000000000000001/approve')).toBe('proceed');
  });

  it('staff: Trust & Safety holds every payout even when the team switched approvals off', async () => {
    const approvalModel: any = { findOneAndUpdate: jest.fn(async () => null), findOne: jest.fn(async () => null), create: jest.fn(async (d: any) => ({ _id: 'req2', ...d })) };
    const settingsModel: any = { findOne: () => ({ lean: async () => ({ approvalsEnabled: false, approvalKinds: [] }) }) };
    const trust: any = { approvalRule: jest.fn(async () => ({ enforce: true, ownersToo: true, reason: '' })) };
    const svc = new StaffExtrasService({} as any, {} as any, approvalModel, settingsModel, {} as any, {} as any, trust);
    expect(await svc.approvalGate('staff1', 'Ayesha', 'PATCH', PAYOUT)).toMatchObject({ requestId: 'req2' });
  });
});

describe('TrustService.backfillIncidents', () => {
  it('imports past refusals from console issues, courier events and rider jobs, strongest outcome per package, with their dates', async () => {
    const { svc } = makeService();
    const orders = [
      { _id: 'o1', sellerOrders: [
        { _id: 'a', status: 'cancelled', deliveryIssues: [{ kind: 'failed_attempt', reason: 'Buyer not home', at: '2026-10-01' }, { kind: 'returned_to_sender', reason: 'Buyer refused the parcel', at: '2026-10-03' }], trackingEvents: [] },
        { _id: 'b', status: 'delivered', deliveryIssues: [{ kind: 'failed_attempt', reason: 'Phone off', at: '2026-10-02' }], trackingEvents: [] },
      ] },
      { _id: 'o2', sellerOrders: [{ _id: 'c', status: 'shipped', deliveryIssues: [], trackingEvents: [{ status: 'returned', description: 'RTO', at: '2026-11-05' }] }] },
    ];
    (svc as any).db.repositories.orderModel.find = () => ({ select: () => ({ lean: () => ({ cursor: () => (async function* () { yield* orders; })() }) }) });
    (svc as any).caseModel.db.models = { DispatchJob: { find: () => ({ select: () => ({ lean: async () => [{ orderId: 'o3', sellerOrderId: 'd', updatedAt: '2026-11-20' }] }) }) } };
    (svc as any).incidentModel.estimatedDocumentCount = jest.fn().mockResolvedValueOnce(0).mockResolvedValueOnce(3);
    (svc as any).buyerModel.countDocuments = jest.fn(async () => 0);
    const spy = jest.spyOn(svc, 'recordDeliveryOutcome').mockResolvedValue(undefined);
    const res = await svc.backfillIncidents({ id: 'admin1' });
    expect(res).toMatchObject({ packagesFound: 3, added: 3 });
    const calls = spy.mock.calls.map((c) => [c[0], c[1], c[2], (c[5] as Date).toISOString().slice(0, 10)]);
    // the delivered package's failed attempt is not a refusal; the cancelled one is "refused" (strongest), dated when it came back
    expect(calls).toEqual(expect.arrayContaining([['o1', 'a', 'refused', '2026-10-03'], ['o2', 'c', 'returned', '2026-11-05'], ['o3', 'd', 'returned', '2026-11-20']]));
    expect(calls.find((c) => c[1] === 'b')).toBeUndefined();
  });
});
