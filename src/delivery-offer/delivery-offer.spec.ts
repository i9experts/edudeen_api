/* eslint-disable prettier/prettier */
/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/require-await -- mock-heavy tests */
import {
  advanceAmount, cityIn, eligibility, lineTotals, methodAllowed, normaliseSettings, restoreLines, waiveLines, DEFAULT_DELIVERY_OFFER,
} from './delivery-offer.util';
import { DeliveryOfferService } from './delivery-offer.service';
import { TrustAdvanceService } from '../trust/trust-advance.service';
import { withCodFee } from '../payment/cod-rules.util';
import { postSellerTx } from '../accounting/posting/posting.rules';

const ON = normaliseSettings({ ...DEFAULT_DELIVERY_OFFER, enabled: true });
const q = (v: any): any => Object.assign(Promise.resolve(v), { lean: async () => v, select: () => q(v), sort: () => q(v), limit: () => q(v) });

describe('free delivery rules', () => {
  it('matches Karachi however it is typed', () => {
    expect(cityIn('Karachi', ON.cities)).toBe(true);
    expect(cityIn('  karachi ', ON.cities)).toBe(true);
    expect(cityIn('KHI', ON.cities)).toBe(true);
    expect(cityIn('Lahore', ON.cities)).toBe(false);
    expect(cityIn(null, ON.cities)).toBe(false);
  });

  it('needs the offer on, a delivery, the city and PKR 1,000 of items', () => {
    expect(eligibility(ON, { city: 'Karachi', subtotalPKR: 1000, hasPhysical: true })).toEqual({ eligible: true, reason: null, shortByPKR: 0 });
    expect(eligibility(ON, { city: 'Karachi', subtotalPKR: 850, hasPhysical: true })).toEqual({ eligible: false, reason: 'minimum', shortByPKR: 150 });
    expect(eligibility(ON, { city: 'Lahore', subtotalPKR: 5000, hasPhysical: true }).reason).toBe('city');
    expect(eligibility(ON, { city: 'Karachi', subtotalPKR: 5000, hasPhysical: false }).reason).toBe('no_delivery');
    expect(eligibility(DEFAULT_DELIVERY_OFFER, { city: 'Karachi', subtotalPKR: 5000, hasPhysical: true }).reason).toBe('off');
  });

  it('settings are kept in sane bounds', () => {
    const s = normaliseSettings({ enabled: true, cities: ['Karachi', 'karachi', '', 'Hyderabad'], minOrderPKR: -5, advancePercent: 400, payWithinHours: 0 });
    expect(s.cities).toEqual(['Karachi', 'karachi', 'Hyderabad']);
    expect(s.minOrderPKR).toBe(0);
    expect(s.advancePercent).toBe(100);
    expect(s.payWithinHours).toBe(1);
  });

  it('waives the delivery (never gift wrapping), and puts it back exactly', () => {
    const lines = [{ storeId: 'a', fee: 250, giftWrapFee: 50 }, { storeId: 'b', fee: 200 }];
    const w = waiveLines(lines);
    expect(w).toEqual([{ storeId: 'a', fee: 50, giftWrapFee: 50, offerWaived: 200 }, { storeId: 'b', fee: 0, offerWaived: 200 }]);
    expect(waiveLines(w)).toEqual(w);
    expect(lineTotals(w, 1500)).toEqual({ shippingFee: 50, waived: 400, totalAmount: 1550 });
    expect(restoreLines(w)).toEqual(lines);
  });

  it('the COD fee keeps the waived amount on the lines', () => {
    const patch = withCodFee({ items: [{ type: 'physical', storeId: 'a' }], shippingByStore: [{ storeId: 'a', fee: 0, baseFee: 200, discountPercent: 0, offerWaived: 200 }], shippingFee: 0, totalAmount: 1200 }, 50);
    expect(patch?.shippingByStore[0]).toMatchObject({ fee: 50, offerWaived: 200 });
  });

  it('which payments keep it: any full online payment; cash on delivery only with the advance', () => {
    expect(methodAllowed('online', 'stripe')).toBe(true);
    expect(methodAllowed('online', 'manual_bank_transfer')).toBe(true);
    expect(methodAllowed('online', 'cash_on_delivery')).toBe(false);
    expect(methodAllowed('advance', 'cash_on_delivery')).toBe(true);
    expect(methodAllowed('advance', 'jazzcash')).toBe(true);
    expect(methodAllowed('advance', 'split')).toBe(false);
    expect(advanceAmount(1450, 40, 'PKR')).toBe(580);
    expect(advanceAmount(10.55, 40, 'USD')).toBe(4.22);
  });

  it('books Edudeen paying the seller the delivery as a marketing cost', () => {
    const r: any = postSellerTx({ _id: 't1', storeId: 's1', type: 'adjustment', amount: 200, currency: 'PKR', createdAt: new Date(), metadata: { deliveryOffer: true } } as any);
    expect(r.post.lines).toEqual(expect.arrayContaining([
      expect.objectContaining({ accountCode: '6100', debit: 200 }),
      expect.objectContaining({ accountCode: '2000', credit: 200 }),
    ]));
  });
});

// ── service ───────────────────────────────────────────────────────────────────

function svcWith(opts: { checkout?: any; order?: any; zoneCity?: string | null; settings?: any; advance?: any } = {}) {
  const checkout = opts.checkout;
  const orderModel: any = {
    findOneAndUpdate: jest.fn(() => q(opts.order ?? null)),
    findById: jest.fn(() => q(opts.order ?? null)),
    updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
    find: jest.fn(() => q(opts.order ? [opts.order] : [])),
  };
  const checkoutModel: any = { findOne: jest.fn(async () => checkout), updateOne: jest.fn().mockResolvedValue({}) };
  const finance = { creditDeliveryOffer: jest.fn().mockResolvedValue({ txId: 'tx', already: false }) };
  const advances = { anyMethod: jest.fn().mockResolvedValue(true), createOfferAdvance: jest.fn().mockResolvedValue(opts.advance ?? { _id: 'adv' }) };
  const notify = jest.fn().mockResolvedValue(undefined);
  const svc: any = Object.create(DeliveryOfferService.prototype);
  Object.assign(svc, {
    logger: { warn: jest.fn(), error: jest.fn() },
    settingsModel: { findOne: () => q({ settings: opts.settings ?? { ...ON } }), updateOne: jest.fn() },
    db: { repositories: {
      orderModel, checkoutModel,
      shippingZoneModel: { findById: () => q({ city: opts.zoneCity === undefined ? 'Karachi' : opts.zoneCity }) },
      addressModel: { findById: () => q(null) },
    } },
    fx: { convertWithSnapshots: (n: number) => n },
    notifications: { notify }, activity: { log: jest.fn().mockResolvedValue(undefined) },
    moduleRef: { get: () => finance }, advances, cache: null,
  });
  return { svc: svc as DeliveryOfferService & Record<string, any>, orderModel, checkoutModel, finance, advances, notify };
}

function checkoutDoc(over: any = {}) {
  const c: any = {
    _id: '507f1f77bcf86cd799439011', status: 'pending', currency: 'PKR', subtotal: 1200, shippingZoneId: '507f1f77bcf86cd799439012',
    items: [{ type: 'physical', storeId: 'a' }], shippingByStore: [{ storeId: 'a', fee: 200, baseFee: 200, discountPercent: 0 }],
    shippingFee: 200, totalAmount: 1400, deliveryOffer: null, fxSnapshots: [],
    save: jest.fn(async () => undefined), markModified: jest.fn(), ...over,
  };
  return c;
}

describe('checkout popup choice', () => {
  it('taking the offer makes delivery free and lowers the total; declining puts the fee back', async () => {
    const c = checkoutDoc();
    const { svc } = svcWith({ checkout: c });
    const r: any = await svc.setChoice('u1', c._id, 'advance');
    expect(c.shippingFee).toBe(0);
    expect(c.totalAmount).toBe(1200);
    expect(c.deliveryOffer).toEqual({ choice: 'advance', city: 'Karachi' });
    expect(r.data.deliveryOffer).toMatchObject({ eligible: true, choice: 'advance', saving: 200, advanceAmount: 480 });
    await svc.setChoice('u1', c._id, null);
    expect(c.shippingFee).toBe(200);
    expect(c.totalAmount).toBe(1400);
    expect(c.deliveryOffer).toBeNull();
  });

  it('no popup and no choice when delivery already costs nothing', async () => {
    const c = checkoutDoc({ shippingByStore: [{ storeId: 'a', fee: 0, baseFee: 0, discountPercent: 0 }], shippingFee: 0, totalAmount: 1200 });
    const t = svcWith({ checkout: c });
    expect(await t.svc.checkoutView(c)).toMatchObject({ eligible: false, reason: 'already_free', saving: 0 });
    await expect(t.svc.setChoice('u1', c._id, 'online')).rejects.toThrow(/already free/);
  });

  it('under the minimum: never says "add more" when delivery is already free, still does when a fee applies', async () => {
    const free = checkoutDoc({ subtotal: 720, shippingByStore: [{ storeId: 'a', fee: 0, baseFee: 0, discountPercent: 0 }], shippingFee: 0, totalAmount: 720 });
    expect(await svcWith({ checkout: free }).svc.checkoutView(free)).toMatchObject({ eligible: false, reason: 'already_free', shortByPKR: 0 });
    const paid = checkoutDoc({ subtotal: 720 });
    expect(await svcWith({ checkout: paid }).svc.checkoutView(paid)).toMatchObject({ eligible: false, reason: 'minimum', shortByPKR: 280 });
    const unquoted = checkoutDoc({ subtotal: 720, shippingByStore: [], shippingFee: 0 });
    expect(await svcWith({ checkout: unquoted }).svc.checkoutView(unquoted)).toMatchObject({ reason: 'minimum', shortByPKR: 280 });
  });

  it('refuses outside the city or below the minimum, with how much to add', async () => {
    await expect(svcWith({ checkout: checkoutDoc({ subtotal: 900 }) }).svc.setChoice('u1', '507f1f77bcf86cd799439011', 'online')).rejects.toThrow(/Add PKR 100 more/);
    await expect(svcWith({ checkout: checkoutDoc(), zoneCity: 'Lahore' }).svc.setChoice('u1', '507f1f77bcf86cd799439011', 'online')).rejects.toThrow(/not available/);
  });

  it('at payment: a coupon that brought it under the minimum drops the offer; COD needs the advance choice', async () => {
    const under = svcWith({ checkout: null });
    const c = checkoutDoc({ subtotal: 900, deliveryOffer: { choice: 'online' }, shippingByStore: [{ storeId: 'a', fee: 0, offerWaived: 200 }], shippingFee: 0, totalAmount: 900 });
    await expect(under.svc.validateForPayment(c, 'stripe')).rejects.toThrow(/no longer applies/);
    expect(under.checkoutModel.updateOne.mock.calls[0][1].$set).toMatchObject({ shippingFee: 200, totalAmount: 1100, deliveryOffer: null });

    const ok = svcWith({});
    const online = checkoutDoc({ deliveryOffer: { choice: 'online' } });
    await expect(ok.svc.validateForPayment(online, 'cash_on_delivery')).rejects.toThrow(/40% paid online/);
    await expect(ok.svc.validateForPayment(online, 'stripe')).resolves.toBeUndefined();
    await expect(ok.svc.validateForPayment(checkoutDoc({ deliveryOffer: { choice: 'advance' } }), 'cash_on_delivery')).resolves.toBeUndefined();
    await expect(ok.svc.validateForPayment(checkoutDoc(), 'cash_on_delivery')).resolves.toBeUndefined();
  });
});

describe('after the order', () => {
  it('records what was waived: advance on COD is due, online is free', () => {
    const { svc } = svcWith({});
    const sos = [{ deliveryOfferWaived: 200 }, { deliveryOfferWaived: 150 }];
    expect(svc.orderRecord({ deliveryOffer: { choice: 'advance', city: 'Karachi' } }, sos, 'cash_on_delivery', (n) => n)).toMatchObject({ waived: 350, waivedPKR: 350, status: 'advance_due' });
    expect(svc.orderRecord({ deliveryOffer: { choice: 'advance' } }, sos, 'stripe', (n) => n)?.status).toBe('free');
    expect(svc.orderRecord({ deliveryOffer: null }, sos, 'stripe', (n) => n)).toBeNull();
  });

  it('asks for the advance on COD orders that took it that way', async () => {
    const t = svcWith({ order: { _id: 'o1', sellerOrders: [] } });
    await t.svc.afterCodOrders([{ _id: 'o1', deliveryOffer: { status: 'advance_due' } }, { _id: 'o2', deliveryOffer: { status: 'free' } }]);
    expect(t.advances.createOfferAdvance).toHaveBeenCalledTimes(1);
    expect(t.advances.createOfferAdvance).toHaveBeenCalledWith(expect.objectContaining({ _id: 'o1' }), 40, 24);
  });

  it('advance not paid: each package gets its delivery fee back and the buyer is told', async () => {
    const order = { _id: 'o1', userId: 'u1', orderNumber: 'ORD-1', currency: 'PKR', shippingFee: 0, totalAmount: 1200,
      sellerOrders: [{ deliveryOfferWaived: 200, settlementDeliveryOfferWaived: 200, shippingFee: 0, settlementShippingFee: 0, codAmount: 700 }, { deliveryOfferWaived: 0, shippingFee: 0, codAmount: 500 }] };
    const t = svcWith({ order });
    expect(await t.svc.onAdvanceExpired('o1')).toBe(true);
    const $set = t.orderModel.updateOne.mock.calls[0][1].$set;
    expect($set).toMatchObject({ 'sellerOrders.0.shippingFee': 200, 'sellerOrders.0.codAmount': 900, shippingFee: 200, totalAmount: 1400 });
    expect($set['sellerOrders.1.codAmount']).toBeUndefined();
    expect(t.notify).toHaveBeenCalledWith(expect.objectContaining({ title: expect.stringContaining('delivery charge added') }));
  });

  it('Edudeen pays the seller the waived fee once delivered — once, and never on packages Edudeen ships itself', async () => {
    const order = { _id: 'o1', orderNumber: 'ORD-1', sellerOrders: [
      { _id: 's1', storeId: 'st1', sellerId: 'se1', status: 'delivered', deliveryOfferWaived: 200, settlementDeliveryOfferWaived: 200, settlementCurrency: 'PKR', deliveryOfferCreditedAt: null, fulfillmentMode: 'seller' },
      { _id: 's2', storeId: 'st2', sellerId: 'se2', status: 'delivered', deliveryOfferWaived: 200, settlementDeliveryOfferWaived: 200, deliveryOfferCreditedAt: null, fulfillmentMode: 'platform' },
      { _id: 's3', storeId: 'st3', sellerId: 'se3', status: 'shipped', deliveryOfferWaived: 200, settlementDeliveryOfferWaived: 200, deliveryOfferCreditedAt: null },
    ] };
    const t = svcWith({ order });
    expect(await t.svc.creditDelivered()).toBe(1);
    expect(t.finance.creditDeliveryOffer).toHaveBeenCalledWith(expect.objectContaining({ storeId: 'st1', amount: 200, currency: 'PKR', sellerOrderId: 's1' }));
    t.orderModel.updateOne.mockResolvedValue({ modifiedCount: 0 });
    t.finance.creditDeliveryOffer.mockClear();
    expect(await t.svc.creditDelivered()).toBe(0);
    expect(t.finance.creditDeliveryOffer).not.toHaveBeenCalled();
  });
});

describe('the 40% advance (Trust advance, free delivery purpose)', () => {
  function advWith(existing: any = null) {
    const svc: any = Object.create(TrustAdvanceService.prototype);
    const advanceModel: any = {
      findOne: jest.fn(() => q(existing)),
      create: jest.fn(async (d: any) => ({ _id: 'adv1', ...d })),
      findOneAndUpdate: jest.fn(() => q({ ...existing, amount: 480 })),
    };
    const orderModel: any = { updateOne: jest.fn().mockResolvedValue({}) };
    const caseModel: any = { create: jest.fn().mockResolvedValue({}) };
    Object.assign(svc, { advanceModel, caseModel, db: { repositories: { orderModel, userModel: { findById: () => q({ name: 'Buyer' }) } } }, fx: { convert: async (n: number) => n }, logger: { warn: jest.fn() }, notifications: { notify: jest.fn().mockResolvedValue(undefined) } });
    return { svc: svc as TrustAdvanceService, advanceModel, orderModel, caseModel };
  }
  const order = { _id: 'o1', orderNumber: 'ORD-1', userId: 'u1', currency: 'PKR', paymentType: 'cash_on_delivery', totalAmount: 1200, sellerOrders: [{ _id: 's1', storeId: 'st', sellerId: 'se', codAmount: 1200, subtotal: 1200 }] };

  it('asks 40% of the cash due, holds the order and marks it free-delivery', async () => {
    const t = advWith();
    await t.svc.createOfferAdvance(order, 40, 24);
    expect(t.advanceModel.create).toHaveBeenCalledWith(expect.objectContaining({ amount: 480, purpose: 'delivery_offer' }));
    expect(t.orderModel.updateOne.mock.calls[1][1].$set.adminHold.reason).toMatch(/Free delivery/);
    expect(t.caseModel.create).toHaveBeenCalledWith(expect.objectContaining({ waitingFor: 'advance', level: 'low', orderId: 'o1' }));
  });

  it('raises a smaller open risk advance instead of asking twice', async () => {
    const t = advWith({ _id: 'risk', status: 'requested', amount: 240 });
    await t.svc.createOfferAdvance(order, 40, 24);
    expect(t.advanceModel.create).not.toHaveBeenCalled();
    expect(t.advanceModel.findOneAndUpdate.mock.calls[0][1].$set.amount).toBe(480);
  });
});
