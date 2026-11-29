/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return, @typescript-eslint/require-await -- mock-heavy tests */
import { BadRequestException } from '@nestjs/common';
import { AdminOrderActionsService } from './admin-order-actions.service';
import { permissionForRequest } from '../staff/permissions';
import { approvalRouteFor } from '../staff/approvals';

const OID = '64b000000000000000000001';
const SO = '64b000000000000000000002';
const ITEM = '64b000000000000000000003';

function build(orderOver: any = {}, soOver: any = {}) {
  const so: any = {
    _id: SO,
    storeId: 's1',
    sellerId: 'seller-1',
    status: 'shipped',
    fulfillmentType: 'physical',
    isPaid: false,
    items: [
      {
        _id: ITEM,
        name: 'Book',
        type: 'physical',
        variantId: 'v1',
        quantity: 2,
        status: 'shipped',
        totalPrice: 200,
      },
    ],
    ...soOver,
  };
  const order: any = {
    _id: OID,
    orderNumber: 'ED-7',
    userId: 'buyer-1',
    currency: 'PKR',
    totalAmount: 400,
    paymentType: 'cash_on_delivery',
    paymentStatus: 'unpaid',
    isPaid: false,
    orderStatus: 'partially_shipped',
    sellerOrders: [so],
    ...orderOver,
  };
  const live: any = JSON.parse(JSON.stringify(order));
  live.save = jest.fn();
  const repos: any = {
    orderModel: {
      findOne: jest.fn(() => order),
      findById: jest.fn(async () => live),
      updateOne: jest
        .fn()
        .mockResolvedValue({ modifiedCount: 1, matchedCount: 1 }),
    },
    productVariantModel: {
      updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
      findById: jest.fn(() => ({
        select: () => ({ lean: async () => ({ unlimitedStock: false }) }),
      })),
    },
    couponModel: { create: jest.fn().mockResolvedValue({}) },
  };
  const refunds: any = {
    adminRefund: jest
      .fn()
      .mockResolvedValue({ data: { buyerRefundAmount: 200 } }),
  };
  const payments: any = {
    restoreGiftCardForItems: jest.fn().mockResolvedValue(undefined),
  };
  const events: any = {
    create: jest.fn().mockResolvedValue({}),
    countDocuments: jest.fn().mockResolvedValue(0),
  };
  const notifications: any = { notify: jest.fn().mockResolvedValue(undefined) };
  const svc = new AdminOrderActionsService(
    { repositories: repos } as any,
    { log: jest.fn().mockResolvedValue(true) } as any,
    refunds,
    payments,
    events,
    { models: {} } as any,
    notifications,
  );
  return { svc, repos, refunds, payments, events, notifications, live };
}
const actor = { id: 'admin-1' };

describe('returned to sender', () => {
  it('unpaid COD: items cancelled, stock back, gift card share restored, no refund', async () => {
    const { svc, repos, refunds, payments, live } = build();
    await svc.returnToSender(OID, actor, {
      sellerOrderId: SO,
      reason: 'Buyer refused parcel',
    });
    expect(refunds.adminRefund).not.toHaveBeenCalled();
    expect(repos.productVariantModel.updateOne).toHaveBeenCalledWith(
      { _id: 'v1', unlimitedStock: { $ne: true } },
      { $inc: { stock: 2 } },
    );
    expect(payments.restoreGiftCardForItems).toHaveBeenCalled();
    expect(live.sellerOrders[0]).toMatchObject({
      status: 'cancelled',
      cancelReason: 'Returned to sender: Buyer refused parcel',
    });
    expect(live.sellerOrders[0].items[0].status).toBe('cancelled');
    expect(live.orderStatus).toBe('cancelled');
  });

  it('paid package: everything left is refunded through the refund path (stock choice passed on)', async () => {
    const { svc, refunds, repos } = build({
      paymentType: 'stripe',
      isPaid: true,
      paymentStatus: 'paid',
    });
    await svc.returnToSender(OID, actor, {
      sellerOrderId: SO,
      reason: 'Wrong address',
      restock: false,
    });
    expect(refunds.adminRefund).toHaveBeenCalledWith(
      'admin-1',
      expect.objectContaining({
        sellerOrderId: SO,
        restock: false,
        lines: [{ itemId: ITEM }],
      }),
    );
    expect(repos.productVariantModel.updateOne).not.toHaveBeenCalled();
  });

  it('only while the parcel is out with the courier', async () => {
    const { svc } = build({}, { status: 'delivered' });
    await expect(
      svc.returnToSender(OID, actor, { sellerOrderId: SO, reason: 'x' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('reopen', () => {
  const cancelled = { orderStatus: 'cancelled' };
  const cso = {
    status: 'cancelled',
    cancelledAt: new Date(),
    items: [
      {
        _id: ITEM,
        name: 'Book',
        type: 'physical',
        variantId: 'v1',
        quantity: 2,
        status: 'cancelled',
        totalPrice: 200,
      },
    ],
  };

  it('reserves stock again and puts every package back to pending', async () => {
    const { svc, repos, live } = build(cancelled, cso);
    repos.orderModel.findOne = jest.fn((f: any) =>
      f.orderStatus ? live : { ...live, save: undefined },
    );
    await svc.reopen(OID, actor, { reason: 'Buyer called back' });
    expect(repos.productVariantModel.updateOne).toHaveBeenCalledWith(
      { _id: 'v1', stock: { $gte: 2 } },
      { $inc: { stock: -2 } },
    );
    expect(live.orderStatus).toBe('pending');
    expect(live.sellerOrders[0].status).toBe('pending');
  });

  it('refuses without stock and gives back what it reserved', async () => {
    const { svc, repos } = build(cancelled, {
      ...cso,
      items: [
        cso.items[0],
        { ...cso.items[0], _id: 'x2', variantId: 'v2', name: 'Pen' },
      ],
    });
    repos.productVariantModel.updateOne = jest.fn(async (f: any) => ({
      modifiedCount: f._id === 'v2' && f.stock ? 0 : 1,
    }));
    await expect(
      svc.reopen(OID, actor, { reason: 'Buyer called back' }),
    ).rejects.toThrow(/Not enough stock of "Pen"/);
    expect(repos.productVariantModel.updateOne).toHaveBeenLastCalledWith(
      { _id: 'v1' },
      { $inc: { stock: 2 } },
    );
  });

  it('refuses a paid order', async () => {
    const { svc } = build({ ...cancelled, isPaid: true }, cso);
    await expect(
      svc.reopen(OID, actor, { reason: 'Buyer called back' }),
    ).rejects.toThrow(/paid/);
  });
});

describe('goodwill and hold', () => {
  it('goodwill is a personal single-use PLATFORM-funded coupon (the seller keeps full price)', async () => {
    const { svc, repos, notifications } = build();
    const res: any = await svc.goodwill(OID, actor, {
      discountType: 'fixed',
      value: 150,
      reason: 'Late delivery',
    });
    expect(repos.couponModel.create).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: 'platform',
        platformFunded: true,
        ownerUserId: 'buyer-1',
        usageLimit: 1,
        discountValue: 150,
        currency: 'PKR',
      }),
    );
    expect(res.data.code).toMatch(/^GW[0-9A-F]{8}$/);
    expect(notifications.notify).toHaveBeenCalled();
    await expect(
      svc.goodwill(OID, actor, {
        discountType: 'percentage',
        value: 80,
        reason: 'Late delivery',
      }),
    ).rejects.toThrow(/between 1 and 50/);
  });

  it('hold tells the sellers of open packages and records the reason internally', async () => {
    const { svc, repos, notifications, events } = build(
      {},
      { status: 'processing' },
    );
    await svc.hold(OID, actor, {
      reason: 'Possible fraud',
      sellerNote: 'Wait for our call',
    });
    expect(repos.orderModel.updateOne).toHaveBeenCalledWith(
      { _id: OID, 'adminHold.onHold': { $ne: true } },
      {
        $set: {
          adminHold: expect.objectContaining({
            onHold: true,
            reason: 'Possible fraud',
            sellerNote: 'Wait for our call',
          }),
        },
      },
    );
    expect(notifications.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        recipientId: 'seller-1',
        recipientRole: 'seller',
      }),
    );
    expect(JSON.stringify(notifications.notify.mock.calls[0][0])).not.toMatch(
      /fraud/,
    );
    expect(events.create).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'hold', internal: true }),
    );
  });
});

describe('staff rights and approvals for the console', () => {
  it('money actions need orders.refund; others orders.manage; reads orders.view', () => {
    expect(
      permissionForRequest('POST', `/api/admin/orders/${OID}/refund`),
    ).toBe('orders.refund');
    expect(
      permissionForRequest('POST', `/api/admin/orders/${OID}/goodwill`),
    ).toBe('orders.refund');
    expect(
      permissionForRequest('POST', `/api/admin/orders/${OID}/return-to-sender`),
    ).toBe('orders.refund');
    expect(permissionForRequest('POST', `/api/admin/orders/${OID}/hold`)).toBe(
      'orders.manage',
    );
    expect(
      permissionForRequest('PUT', `/api/admin/orders/${OID}/shipping-address`),
    ).toBe('orders.manage');
    expect(
      permissionForRequest('GET', `/api/admin/orders/${OID}/timeline`),
    ).toBe('orders.view');
    expect(
      permissionForRequest('POST', `/api/admin/orders/${OID}/refund-preview`),
    ).toBe('orders.view');
  });

  it('staff refunds and goodwill wait for a second person (always on)', () => {
    expect(
      approvalRouteFor('POST', `/api/admin/orders/${OID}/refund`),
    ).toMatchObject({ key: 'admin_order_refund', required: true });
    expect(
      approvalRouteFor('POST', `/api/admin/orders/${OID}/return-to-sender`),
    ).toMatchObject({ key: 'admin_order_refund' });
    expect(
      approvalRouteFor('POST', `/api/admin/orders/${OID}/goodwill`),
    ).toMatchObject({ key: 'admin_order_goodwill', required: true });
    expect(
      approvalRouteFor('POST', `/api/admin/orders/${OID}/hold`),
    ).toBeNull();
    expect(
      approvalRouteFor('POST', `/api/admin/orders/${OID}/refund-preview`),
    ).toBeNull();
  });
});
