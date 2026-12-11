process.env.STRIPE_CHECKOUT_ENABLED = 'true';
/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/require-await -- mock-heavy tests */
import { BadRequestException } from '@nestjs/common';
import { CheckoutService } from './checkout.service';
import { PaymentService } from '../payment/payment.service';
import { ExchangeRateService } from '../exchange-rate/exchange-rate.service';

const hex = (n: number) => String(n).padStart(24, '0');
const chain = (v: any) => {
  const c: any = { select: () => c, sort: () => c, limit: () => c, lean: () => Promise.resolve(v), then: (r: any, j: any) => Promise.resolve(v).then(r, j) };
  return c;
};

const POINT = { _id: hex(500), name: 'Gulberg Pickup Station', address: '12 Main Blvd, Gulberg III', city: 'Lahore', province: 'Punjab', phone: '0300 1112223', hours: 'Mon-Sat 10am-8pm', fee: 140, status: 'active', isDelete: false };

function world(type: 'physical' | 'digital', opts: { points?: Record<string, any> } = {}) {
  const sid = hex(1);
  const pid = hex(1001);
  const vid = hex(2001);
  const stores = [{ _id: sid, status: 'active', codEnabled: true, name: 'Store 1', slug: 's1', isDelete: false, shipFrom: { city: 'Lahore' } }];
  const products = [{ _id: pid, storeId: sid, sellerId: hex(9), name: 'P1', type, deliveryFormat: 'download', status: 'active', isDelete: false, images: [] }];
  const variants = [{ _id: vid, productId: pid, status: 'active', isDelete: false, price: 10, currency: 'USD', unlimitedStock: true, stock: 0, options: [] }];
  const cart = { userId: 'u1', storeId: sid, status: 'active', isDelete: false, items: [{ productId: pid, productVariantId: vid, name: 'P1', quantity: 1, price: 10, currency: 'USD', images: [], options: [] }] };
  const created: any[] = [];
  const repos: any = {
    orderModel: { findOne: jest.fn(() => chain(null)) },
    cartModel: { find: jest.fn(() => chain([cart])), findOne: jest.fn(async () => cart) },
    productModel: { find: jest.fn(() => chain(products)) },
    productVariantModel: { find: jest.fn(() => chain(variants)) },
    storeModel: { find: jest.fn(() => chain(stores)) },
    sellerModel: { find: jest.fn(() => chain([])) },
    shippingZoneModel: {
      exists: jest.fn().mockResolvedValue({ _id: hex(300) }),
      findOne: jest.fn().mockResolvedValue({ _id: hex(300), shippingPrice: 560, estimatedDeliveryTime: '2-3 days', city: 'Lahore' }),
    },
    addressModel: { findOne: jest.fn(() => ({ sort: () => Promise.resolve({ _id: 'a', isDefault: true, save: jest.fn() }), then: (r: any) => Promise.resolve({ _id: hex(77), isDefault: true }).then(r) })) },
    userModel: { findById: jest.fn(() => chain({ currencyPreference: 'USD' })) },
    checkoutModel: {
      create: jest.fn(async (doc: any) => {
        const c: any = { _id: 'co1', ...doc, set(o: any) { Object.assign(this, o); } };
        created.push(c);
        return c;
      }),
      updateOne: jest.fn().mockResolvedValue({}),
      findByIdAndUpdate: jest.fn().mockResolvedValue({}),
    },
  };
  const fx = new ExchangeRateService({} as any, {} as any, {} as any);
  jest.spyOn(fx, 'buildSnapshots').mockImplementation(async (cs: string[]) => [...new Set(cs), 'PKR'].map((currency) => ({ currency, ratePerUSD: currency === 'USD' ? 1 : 280, effectiveFrom: new Date(), source: 'admin', exchangeRateId: null })) as any);
  const points = opts.points ?? { [POINT._id]: POINT };
  const pickupPoints: any = { findActive: jest.fn(async (id: any) => points[String(id)] ?? null) };
  const svc = new CheckoutService(
    { repositories: repos } as any,
    { getActiveCampaignsForStores: jest.fn().mockResolvedValue(new Map()) } as any,
    { isManualPaymentEnabled: jest.fn().mockResolvedValue(false), isManualTransferAvailable: jest.fn().mockResolvedValue(true) } as any,
    fx,
    {} as any,
    { getActiveDiscountsForStores: jest.fn().mockResolvedValue(new Map()) } as any,
    undefined, undefined, undefined, undefined, undefined, undefined,
    pickupPoints,
  );
  return { svc, repos, created, pickupPoints };
}

describe('createCheckout with a pickup point', () => {
  it('the point fee (PKR, converted) replaces the zone fee', async () => {
    const w = world('physical');
    const { data } = await w.svc.createCheckout('u1', { currencyPreference: 'USD', pickupPointId: POINT._id, shippingZoneId: hex(300) });
    // PKR 140 / 280 = $0.50 per package; the zone's PKR 560 ($2) must not be charged.
    expect(data.summary.shippingFee).toBe(0.5);
    expect(data.summary.totalAmount).toBe(10.5);
    expect(data.checkout.shippingByStore).toEqual([expect.objectContaining({ storeId: hex(1), fee: 0.5, baseFee: 0.5, source: 'pickup' })]);
    expect(data.checkout.deliveryType).toBe('pickup');
    expect(data.checkout.pickupPoint).toEqual({ id: POINT._id, name: POINT.name, address: POINT.address, city: 'Lahore', province: 'Punjab', phone: POINT.phone, hours: POINT.hours });
    expect(w.repos.shippingZoneModel.findOne).not.toHaveBeenCalled();
  });

  it('a free point (fee 0) charges no shipping and does not need a delivery zone', async () => {
    const w = world('physical', { points: { [POINT._id]: { ...POINT, fee: 0 } } });
    const { data } = await w.svc.createCheckout('u1', { currencyPreference: 'USD', pickupPointId: POINT._id });
    expect(data.summary.shippingFee).toBe(0);
    expect(data.summary.totalAmount).toBe(10);
  });

  it('COD and split are not offered, the server says why', async () => {
    const w = world('physical');
    const { data } = await w.svc.createCheckout('u1', { currencyPreference: 'USD', pickupPointId: POINT._id });
    expect(data.allowedPaymentMethods).not.toContain('cash_on_delivery');
    expect(data.allowedPaymentMethods).not.toContain('split');
    expect(data.allowedPaymentMethods).toContain('stripe');
    expect((data as any).cod?.available ?? false).toBe(false);
  });

  it('an unknown or inactive point is rejected and nothing is created', async () => {
    const w = world('physical', { points: {} });
    const err: any = await w.svc.createCheckout('u1', { currencyPreference: 'USD', pickupPointId: hex(999) }).catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(String(err.message)).toMatch(/pickup point/i);
    expect(w.created).toHaveLength(0);
  });

  it('a digital-only cart ignores pickupPointId completely', async () => {
    const w = world('digital', { points: {} });
    const { data } = await w.svc.createCheckout('u1', { currencyPreference: 'USD', pickupPointId: hex(999) });
    expect(w.pickupPoints.findActive).not.toHaveBeenCalled();
    expect(data.summary.shippingFee).toBe(0);
    expect(data.checkout.deliveryType ?? null).toBeNull();
  });

  it('no pickupPointId = unchanged: zone fee, COD offered, no pickup fields', async () => {
    const w = world('physical');
    const { data } = await w.svc.createCheckout('u1', { currencyPreference: 'USD', shippingZoneId: hex(300) });
    expect(data.summary.shippingFee).toBe(2); // PKR 560 / 280
    expect(data.checkout.deliveryType ?? null).toBeNull();
    expect(data.checkout.pickupPoint ?? null).toBeNull();
    expect(data.allowedPaymentMethods).toContain('cash_on_delivery');
    expect(w.pickupPoints.findActive).not.toHaveBeenCalled();
  });
});

describe('server refuses COD / split for a pickup checkout', () => {
  const pickupCheckout = { _id: 'c1', userId: 'u1', status: 'pending', expiredAt: null, currency: 'USD', deliveryType: 'pickup', items: [{ type: 'physical', storeId: hex(1), variantId: hex(2001), quantity: 1, name: 'Book' }] };

  it('codPayment', async () => {
    const svc: any = Object.create(PaymentService.prototype);
    svc.databaseService = { repositories: { checkoutModel: { findOne: jest.fn().mockResolvedValue({ ...pickupCheckout }) } } };
    const err: any = await svc.codPayment('u1', { checkoutId: 'c1' }).catch((e: any) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(String(err.message)).toMatch(/pickup point/i);
  });

  it('initiatePayment in split mode (mixed cart)', async () => {
    const svc: any = Object.create(PaymentService.prototype);
    const checkout = { ...pickupCheckout, items: [...pickupCheckout.items, { type: 'digital', storeId: hex(1), variantId: hex(2002), quantity: 1, name: 'PDF' }] };
    svc.databaseService = {
      repositories: {
        checkoutModel: { findOne: jest.fn().mockResolvedValue(checkout) },
        productVariantModel: { findOne: jest.fn().mockResolvedValue({ stock: 5, unlimitedStock: false }) },
        paymentTransactionModel: {},
      },
    };
    svc.assertStripeConfigured = jest.fn().mockReturnValue({});
    svc.assertStoresStillActive = jest.fn();
    svc.assertAppliedCouponStillValid = jest.fn();
    svc.deliveryOffer = undefined;
    const err: any = await svc.initiatePayment('u1', { checkoutId: 'c1', paymentMode: 'split' }).catch((e: any) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(String(err.message)).toMatch(/pickup/i);
  });
});
