/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/require-await -- mock-heavy tests */
import { BadRequestException, HttpException } from '@nestjs/common';
import { GuestCheckoutService } from './guest-checkout.service';

const P = 'a'.repeat(24);
const P2 = 'd'.repeat(24);
const V = 'b'.repeat(24);
const Z = 'c'.repeat(24);
const GUEST_ID = 'e'.repeat(24);
const ORDER_ID = 'f'.repeat(24);

const body = (over: any = {}) => ({
  items: [{ productId: P, variantId: V, quantity: 1 }],
  contact: {
    name: 'Ayesha Khan',
    phone: '03001234567',
    email: 'ayesha@example.com',
  },
  address: { addressLine1: 'House 12, Street 4, Gulberg', city: 'Lahore' },
  shippingZoneId: Z,
  ...over,
});

function setup(
  opts: {
    existingGuest?: any;
    recentOrders?: number;
    createCheckout?: any;
    whatsapp?: string | null;
  } = {},
) {
  const repos: any = {
    userModel: {
      findOne: jest.fn().mockResolvedValue(opts.existingGuest ?? null),
      create: jest
        .fn()
        .mockImplementation(async (doc: any) => ({ _id: GUEST_ID, ...doc })),
      updateOne: jest.fn().mockResolvedValue({}),
    },
    addressModel: {
      updateMany: jest.fn().mockResolvedValue({}),
      create: jest.fn().mockResolvedValue({ _id: 'addr1' }),
    },
    orderModel: {
      countDocuments: jest.fn().mockResolvedValue(opts.recentOrders ?? 0),
      updateMany: jest.fn().mockResolvedValue({}),
    },
    productModel: {
      findOne: jest.fn(() => ({
        select: () => ({
          lean: async () => ({
            _id: P,
            name: 'Noorani Qaida',
            slug: 'noorani-qaida',
          }),
        }),
      })),
    },
    productVariantModel: {
      find: jest.fn(() => ({
        select: () => ({
          lean: async () => [
            {
              _id: V,
              price: 450,
              currency: 'PKR',
              isDefault: true,
              options: [],
            },
          ],
        }),
      })),
    },
  };
  const checkoutService: any = {
    createCheckout: jest
      .fn()
      .mockResolvedValue(
        opts.createCheckout ?? {
          data: { checkout: { _id: 'co1' }, cod: { available: true } },
        },
      ),
    addShippingInCheckout: jest.fn().mockResolvedValue({ success: true }),
  };
  const paymentService: any = {
    codPayment: jest
      .fn()
      .mockResolvedValue({
        data: { orders: [{ orderId: ORDER_ID, orderNumber: 'ED-1' }] },
      }),
  };
  const cartService: any = {
    clearAllCarts: jest.fn().mockResolvedValue({}),
    addToCart: jest.fn().mockResolvedValue({}),
  };
  const adminConfig: any = {
    getPublicConfig: jest
      .fn()
      .mockResolvedValue({
        data: {
          homeContent: {
            contact: {
              whatsapp:
                opts.whatsapp === undefined ? '0300 7654321' : opts.whatsapp,
            },
          },
        },
      }),
  };
  const svc = new GuestCheckoutService(
    { repositories: repos } as any,
    checkoutService,
    paymentService,
    cartService,
    adminConfig,
  );
  return { svc, repos, checkoutService, paymentService, cartService };
}

describe('GuestCheckoutService.placeCodOrder', () => {
  it('creates a guest account and places a single-item COD order through Buy Now', async () => {
    const { svc, repos, checkoutService, paymentService, cartService } =
      setup();
    const res: any = await svc.placeCodOrder(body());

    expect(repos.userModel.findOne).toHaveBeenCalledWith({
      isGuest: true,
      phoneE164: '+923001234567',
      isDelete: false,
    });
    const created = repos.userModel.create.mock.calls[0][0];
    expect(created).toMatchObject({
      isGuest: true,
      role: 'user',
      phoneE164: '+923001234567',
      email: 'guest-923001234567@guest.edudeen.invalid',
      guestContactEmail: 'ayesha@example.com',
    });
    expect(created.password).toBeUndefined();

    expect(repos.addressModel.create).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: GUEST_ID,
        phoneNumber: '+923001234567',
        city: 'Lahore',
        isDefault: true,
      }),
    );
    expect(checkoutService.createCheckout).toHaveBeenCalledWith(GUEST_ID, {
      buyNow: { productId: P, variantId: V, quantity: 1 },
      addressId: 'addr1',
      currencyPreference: 'PKR',
    });
    expect(checkoutService.addShippingInCheckout).toHaveBeenCalledWith(
      GUEST_ID,
      { checkoutId: 'co1', shippingZoneId: Z },
    );
    expect(paymentService.codPayment).toHaveBeenCalledWith(GUEST_ID, {
      checkoutId: 'co1',
    });
    expect(repos.orderModel.updateMany).toHaveBeenCalledWith(
      { _id: { $in: [ORDER_ID] } },
      { $set: { isGuestOrder: true } },
    );
    expect(cartService.addToCart).not.toHaveBeenCalled();
    expect(res.data.contact).toEqual({
      name: 'Ayesha Khan',
      phone: '+92 300 ***4567',
    });
  });

  it('reuses the guest account for the same phone and never looks up registered accounts', async () => {
    const { svc, repos } = setup({
      existingGuest: { _id: GUEST_ID, status: 'active' },
    });
    await svc.placeCodOrder(body());
    expect(repos.userModel.create).not.toHaveBeenCalled();
    expect(
      repos.userModel.findOne.mock.calls.every(
        (c: any[]) => c[0].isGuest === true,
      ),
    ).toBe(true);
  });

  it('puts several items through the guest cart and empties it afterwards', async () => {
    const { svc, cartService, checkoutService } = setup();
    await svc.placeCodOrder(
      body({
        items: [
          { productId: P, variantId: V, quantity: 1 },
          { productId: P2, variantId: V, quantity: 2 },
        ],
      }),
    );
    expect(cartService.addToCart).toHaveBeenCalledTimes(2);
    expect(cartService.addToCart).toHaveBeenCalledWith(GUEST_ID, undefined, {
      productId: P2,
      productVariantId: V,
      quantity: 2,
    });
    expect(checkoutService.createCheckout).toHaveBeenCalledWith(GUEST_ID, {
      addressId: 'addr1',
      currencyPreference: 'PKR',
    });
    expect(cartService.clearAllCarts).toHaveBeenCalledTimes(2); // before and after
  });

  it('empties the guest cart even when placing the order fails', async () => {
    const { svc, cartService, paymentService } = setup();
    paymentService.codPayment.mockRejectedValue(
      new BadRequestException('Insufficient stock'),
    );
    await expect(
      svc.placeCodOrder(
        body({
          items: [
            { productId: P, variantId: V, quantity: 1 },
            { productId: P2, variantId: V, quantity: 1 },
          ],
        }),
      ),
    ).rejects.toThrow('Insufficient stock');
    expect(cartService.clearAllCarts).toHaveBeenCalledTimes(2);
  });

  it('limits the number of orders per phone per day', async () => {
    const { svc, checkoutService } = setup({
      existingGuest: { _id: GUEST_ID, status: 'active' },
      recentOrders: 3,
    });
    await expect(svc.placeCodOrder(body())).rejects.toBeInstanceOf(
      HttpException,
    );
    expect(checkoutService.createCheckout).not.toHaveBeenCalled();
  });

  it('refuses a blocked guest number', async () => {
    const { svc } = setup({
      existingGuest: { _id: GUEST_ID, status: 'blocked' },
    });
    await expect(svc.placeCodOrder(body())).rejects.toThrow(
      BadRequestException,
    );
  });

  it('stops when Cash on Delivery is not available for the items', async () => {
    const { svc, checkoutService } = setup({
      createCheckout: {
        data: {
          checkout: { _id: 'co1' },
          cod: {
            available: false,
            reason: 'A seller in this order does not accept Cash on Delivery.',
          },
        },
      },
    });
    await expect(svc.placeCodOrder(body())).rejects.toThrow(
      'does not accept Cash on Delivery',
    );
    expect(checkoutService.addShippingInCheckout).not.toHaveBeenCalled();
  });

  it('rejects invalid input before touching the database', async () => {
    const { svc, repos } = setup();
    await expect(
      svc.placeCodOrder(body({ contact: { name: 'Ali', phone: '123' } })),
    ).rejects.toThrow(BadRequestException);
    expect(repos.userModel.findOne).not.toHaveBeenCalled();
  });
});

describe('GuestCheckoutService.whatsappOrderLink', () => {
  it('returns a wa.me link to the admin-set number', async () => {
    const { svc } = setup();
    const res: any = await svc.whatsappOrderLink(P, undefined, '2');
    expect(res.data.enabled).toBe(true);
    expect(res.data.url.startsWith('https://wa.me/923007654321?text=')).toBe(
      true,
    );
    expect(res.data.message).toContain('2 x Noorani Qaida (Rs 450 each)');
    expect(res.data.message).toContain(
      '/product/noorani-qaida?utm_source=whatsapp',
    );
  });

  it('is disabled when no WhatsApp number is set', async () => {
    const prev = process.env.WHATSAPP_ORDER_NUMBER;
    delete process.env.WHATSAPP_ORDER_NUMBER;
    const { svc, repos } = setup({ whatsapp: '' });
    const res: any = await svc.whatsappOrderLink(P);
    expect(res.data).toEqual({ enabled: false });
    expect(repos.productModel.findOne).not.toHaveBeenCalled();
    if (prev !== undefined) process.env.WHATSAPP_ORDER_NUMBER = prev;
  });

  it('404s for an invalid product id', async () => {
    const { svc } = setup();
    await expect(svc.whatsappOrderLink('nope')).rejects.toThrow(
      'Product not found',
    );
  });
});
