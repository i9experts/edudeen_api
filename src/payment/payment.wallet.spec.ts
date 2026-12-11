/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/require-await -- mock-heavy tests */
import { BadRequestException } from '@nestjs/common';
import { PaymentService } from './payment.service';
import { ExchangeRateService } from '../exchange-rate/exchange-rate.service';
import { makeWalletKit } from '../wallet/wallet-test-kit';

const line = () => ({
  productId: 'p1', variantId: 'v1', storeId: 'A', sellerId: 'sa', type: 'physical', name: 'Class 5 Maths',
  quantity: 1, price: 800, totalPrice: 800, originalPrice: 800, currency: 'PKR',
});

function makeService(opts: { balance?: number; currency?: string; total?: number } = {}) {
  const kit = makeWalletKit();
  const checkouts: Record<string, any> = {};
  for (const id of ['c1', 'c2']) {
    checkouts[id] = {
      _id: id, userId: 'u1', status: 'pending', expiredAt: null, currency: opts.currency ?? 'PKR', totalAmount: opts.total ?? 1000,
      shippingFee: 200, fxSnapshots: [{ currency: 'PKR', ratePerUSD: 280 }], orderPlacementStartedAt: null, items: [line()],
    };
  }
  const checkoutModel: any = {
    findOne: jest.fn(async (f: any) => { const c = checkouts[f._id]; return c && c.userId === f.userId ? { ...c } : null; }),
    findOneAndUpdate: jest.fn(async (f: any) => {
      const c = checkouts[f._id];
      if (!c || c.orderPlacementStartedAt !== null || !f.status.$in.includes(c.status)) return null;
      c.orderPlacementStartedAt = new Date();
      return { ...c };
    }),
    findByIdAndUpdate: jest.fn(async (id: string, u: any) => { if (u.status) checkouts[id].status = u.status; return {}; }),
    updateOne: jest.fn(async (f: any, u: any) => { if (u.$set && 'orderPlacementStartedAt' in u.$set) checkouts[f._id].orderPlacementStartedAt = u.$set.orderPlacementStartedAt; return {}; }),
  };
  const repos: any = {
    checkoutModel,
    storeModel: { find: jest.fn(() => ({ select: () => ({ lean: async () => [{ _id: 'A' }] }) })) },
    productVariantModel: { findOne: jest.fn(async () => ({ price: 800, unlimitedStock: true, stock: 0 })) },
    paymentTransactionModel: { create: jest.fn().mockResolvedValue({}), find: jest.fn(async () => []) },
    orderModel: { find: jest.fn(() => ({ select: () => ({ lean: async () => [] }) })) },
    addressModel: {}, cartModel: {},
  };
  const activity = { log: jest.fn().mockResolvedValue(true) };
  const svc: any = new PaymentService(
    { repositories: repos } as any, {} as any, { get: jest.fn() } as any, {} as any, {} as any, {} as any,
    new ExchangeRateService({} as any, {} as any, {} as any), activity as any, { findRedeemable: jest.fn() } as any, {} as any, {} as any,
    undefined, undefined, undefined, undefined, undefined, undefined, kit.service,
  );
  svc.createOrder = jest.fn(async () => [{ _id: 'o1', userId: 'u1', orderNumber: 'N1', currency: 'PKR', paymentType: 'wallet' }]);
  svc.removeCheckedOutItemsFromCart = jest.fn().mockResolvedValue(undefined);
  svc.formatOrder = jest.fn((x) => x);
  return { svc, kit, checkouts, repos, activity };
}

describe('PaymentService.walletPayment', () => {
  it('pays the whole order: debits the wallet, creates a PAID wallet order, completes the checkout', async () => {
    const { svc, kit, checkouts, repos } = makeService();
    await kit.service.credit('u1', 'PKR', 1500, 'seed', 'admin_credit');
    const res = await svc.walletPayment('u1', { checkoutId: 'c1' });
    expect(res.success).toBe(true);
    expect(await kit.service.balanceOf('u1', 'PKR')).toBe(500);
    const paidArg = svc.createOrder.mock.calls[0][4];
    expect(paidArg).toEqual({ paymentType: 'wallet', isPaid: true });
    expect(svc.createOrder.mock.calls[0][5]).toEqual({ paymentType: 'wallet', isPaid: true });
    expect(repos.paymentTransactionModel.create).toHaveBeenCalledWith(expect.objectContaining({ paymentType: 'wallet', amount: 1000, status: 'completed' }));
    expect(checkouts.c1.status).toBe('completed');
    // the ledger row is linked to the order
    expect(kit.txns.find((t) => t.type === 'order_payment')?.orderId).toBe('o1');
  });

  it('rejects an insufficient balance without touching anything', async () => {
    const { svc, kit } = makeService();
    await kit.service.credit('u1', 'PKR', 999, 'seed', 'admin_credit');
    await expect(svc.walletPayment('u1', { checkoutId: 'c1' })).rejects.toThrow(/not enough/);
    expect(svc.createOrder).not.toHaveBeenCalled();
    expect(await kit.service.balanceOf('u1', 'PKR')).toBe(999);
  });

  it('refuses a currency mismatch and a checkout in an unsupported currency', async () => {
    const a = makeService();
    await a.kit.service.credit('u1', 'PKR', 5000, 'seed', 'admin_credit');
    await expect(a.svc.walletPayment('u1', { checkoutId: 'c1', currency: 'USD' })).rejects.toThrow(/currency does not match/);
    const b = makeService({ currency: 'EUR' });
    await expect(b.svc.walletPayment('u1', { checkoutId: 'c1' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('a USD wallet cannot pay a PKR checkout (balance is per currency)', async () => {
    const { svc, kit } = makeService();
    await kit.service.credit('u1', 'USD', 9999, 'seed', 'admin_credit');
    await expect(svc.walletPayment('u1', { checkoutId: 'c1' })).rejects.toThrow(/not enough/);
  });

  it('createOrder failing AFTER the debit puts the credit back and lets the buyer retry', async () => {
    const { svc, kit, checkouts } = makeService();
    await kit.service.credit('u1', 'PKR', 1500, 'seed', 'admin_credit');
    svc.createOrder.mockRejectedValueOnce(new Error('db down'));
    await expect(svc.walletPayment('u1', { checkoutId: 'c1' })).rejects.toThrow('db down');
    expect(await kit.service.balanceOf('u1', 'PKR')).toBe(1500);
    expect(checkouts.c1.orderPlacementStartedAt).toBeNull();
    // the retry really debits again (the undone attempt must not look "already paid")
    await new Promise((r) => setTimeout(r, 5));
    await expect(svc.walletPayment('u1', { checkoutId: 'c1' })).resolves.toBeDefined();
    expect(await kit.service.balanceOf('u1', 'PKR')).toBe(500);
  });

  it('a failed undo is raised as a security alert', async () => {
    const { svc, kit, activity } = makeService();
    await kit.service.credit('u1', 'PKR', 1500, 'seed', 'admin_credit');
    svc.createOrder.mockRejectedValueOnce(new Error('db down'));
    jest.spyOn(kit.service, 'credit').mockRejectedValueOnce(new Error('mongo gone'));
    await expect(svc.walletPayment('u1', { checkoutId: 'c1' })).rejects.toThrow('db down');
    expect(activity.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'wallet_undo_failed', isSecurityAlert: true }));
  });

  it('an already placed checkout is refused (replay places nothing twice)', async () => {
    const { svc, kit } = makeService();
    await kit.service.credit('u1', 'PKR', 5000, 'seed', 'admin_credit');
    await svc.walletPayment('u1', { checkoutId: 'c1' });
    await expect(svc.walletPayment('u1', { checkoutId: 'c1' })).rejects.toThrow(/already completed/);
    expect(svc.createOrder).toHaveBeenCalledTimes(1);
    expect(await kit.service.balanceOf('u1', 'PKR')).toBe(4000);
  });

  it('two parallel taps on the same checkout debit once', async () => {
    const { svc, kit } = makeService();
    await kit.service.credit('u1', 'PKR', 5000, 'seed', 'admin_credit');
    const rs = await Promise.allSettled([svc.walletPayment('u1', { checkoutId: 'c1' }), svc.walletPayment('u1', { checkoutId: 'c1' })]);
    expect(rs.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await kit.service.balanceOf('u1', 'PKR')).toBe(4000);
  });

  it('two checkouts at once cannot spend the same balance twice', async () => {
    const { svc, kit } = makeService();
    await kit.service.credit('u1', 'PKR', 1500, 'seed', 'admin_credit');
    const rs = await Promise.allSettled([svc.walletPayment('u1', { checkoutId: 'c1' }), svc.walletPayment('u1', { checkoutId: 'c2' })]);
    expect(rs.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await kit.service.balanceOf('u1', 'PKR')).toBe(500);
  });
});

describe('PaymentService.refundWalletForItems', () => {
  const order = { _id: 'o1', userId: 'u1', orderNumber: 'N1', currency: 'PKR', paymentType: 'wallet', sellerOrders: [{ storeId: 'A' }] };

  it('credits the wallet once per refKey', async () => {
    const { svc, kit } = makeService();
    expect(await svc.refundWalletForItems(order, 300, 'cancel-o1-i1')).toBe(true);
    expect(await svc.refundWalletForItems(order, 300, 'cancel-o1-i1')).toBe(true);
    expect(await kit.service.balanceOf('u1', 'PKR')).toBe(300);
    expect(kit.txns.filter((t) => t.type === 'order_refund')).toHaveLength(1);
  });

  it('does nothing for non-wallet orders and for 0', async () => {
    const { svc, kit } = makeService();
    expect(await svc.refundWalletForItems({ ...order, paymentType: 'stripe' }, 300, 'k')).toBe(false);
    expect(await svc.refundWalletForItems(order, 0, 'k2')).toBe(false);
    expect(await kit.service.balanceOf('u1', 'PKR')).toBe(0);
  });

  it('never throws: a wallet failure is logged and returns false', async () => {
    const { svc, kit, activity } = makeService();
    jest.spyOn(kit.service, 'credit').mockRejectedValueOnce(new Error('mongo gone'));
    expect(await svc.refundWalletForItems(order, 300, 'k3')).toBe(false);
    expect(activity.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'wallet_refund_failed' }));
  });
});
