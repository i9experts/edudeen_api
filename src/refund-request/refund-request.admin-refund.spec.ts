/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/require-await -- mock-heavy tests */
import { BadRequestException } from '@nestjs/common';
import { RefundRequestService } from './refund-request.service';

/** Admin refunds from the order console go through approve(): partial units, gift card share, Stripe, stock. */
function build(
  opts: {
    paymentType?: string;
    soStatus?: string;
    giftCard?: number;
    settledViaConnect?: boolean;
    openRequest?: boolean;
  } = {},
) {
  const item = {
    _id: { toString: () => 'item-1' },
    name: 'Grammar book',
    type: 'physical',
    variantId: 'v1',
    status: opts.soStatus ?? 'delivered',
    quantity: 3,
    totalPrice: 300,
    refundedAmount: 0,
    refundedQuantity: 0,
    giftCardDiscountUSD: opts.giftCard ?? 0,
  };
  const sellerOrder: any = {
    _id: { toString: () => 'so-1' },
    storeId: 'store-1',
    sellerId: 'seller-1',
    settlementCurrency: 'PKR',
    status: opts.soStatus ?? 'delivered',
    settledViaConnect: !!opts.settledViaConnect,
    items: [item],
  };
  const order: any = {
    _id: { toString: () => 'order-1' },
    orderNumber: 'ED-9',
    currency: 'PKR',
    totalAmount: 300,
    isPaid: true,
    paymentType: opts.paymentType ?? 'stripe',
    giftCardCode: opts.giftCard ? 'GC1' : null,
    fxSnapshots: [],
    sellerOrders: [sellerOrder],
  };
  let created: any = null;
  const model: any = {
    findOne: jest.fn(() => ({
      lean: jest
        .fn()
        .mockResolvedValue(
          created
            ? { storeId: 'store-1' }
            : opts.openRequest
              ? { _id: 'other' }
              : null,
        ),
    })),
    create: jest.fn(async (doc: any) => {
      created = { _id: 'req-1', ...doc };
      return created;
    }),
    findOneAndUpdate: jest.fn(async () => ({ ...created, status: 'approved' })),
    updateOne: jest.fn().mockResolvedValue({}),
    findByIdAndUpdate: jest.fn().mockResolvedValue({}),
  };
  const liveItem = { ...item };
  const liveOrder: any = {
    sellerOrders: [{ ...sellerOrder, items: [liveItem] }],
    save: jest.fn(),
  };
  const repos: any = {
    orderModel: {
      findOne: jest.fn().mockResolvedValue(order),
      findById: jest.fn().mockResolvedValue(liveOrder),
    },
    storeModel: { findOne: jest.fn(), findById: jest.fn() },
    productVariantModel: { updateOne: jest.fn() },
    paymentTransactionModel: {
      findOne: jest.fn().mockResolvedValue({ stripePaymentIntentId: 'pi_1' }),
    },
    refundRequestModel: model,
  };
  const finance: any = {
    recordRefundForSellerOrder: jest.fn().mockResolvedValue(undefined),
  };
  const payment: any = {
    restoreGiftCardForItems: jest.fn().mockResolvedValue(undefined),
    refundStripePaymentIntent: jest.fn().mockResolvedValue({ id: 're_1' }),
  };
  const svc = new RefundRequestService(
    { repositories: repos } as any,
    finance,
    payment,
    { convertWithSnapshots: jest.fn((a: number) => a) } as any,
    { log: jest.fn().mockResolvedValue(undefined) } as any,
  );
  return { svc, model, finance, payment, repos, liveItem };
}

const dto = (over: any = {}) => ({
  orderId: 'order-1',
  sellerOrderId: 'so-1',
  lines: [{ itemId: 'item-1', quantity: 1 }],
  reason: 'Damaged cover',
  ...over,
});

describe('admin refund from the order console', () => {
  it('refunds one of three units by card: Stripe, seller debit and stock follow the units; the line stays open', async () => {
    const { svc, finance, payment, repos, liveItem } = build();
    const res: any = await svc.adminRefund('admin-1', dto());
    expect(res.data.buyerRefundAmount).toBe(100);
    expect(payment.refundStripePaymentIntent).toHaveBeenCalledWith(
      'pi_1',
      100,
      'refund_request_req-1',
    );
    expect(finance.recordRefundForSellerOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        refundedBuyerAmount: 100,
        sellerDebitAmount: 100,
        refKey: 'refund-request-req-1',
      }),
    );
    expect(repos.productVariantModel.updateOne).toHaveBeenCalledWith(
      { _id: 'v1', unlimitedStock: { $ne: true } },
      { $inc: { stock: 1 } },
    );
    expect(liveItem).toMatchObject({
      refundedAmount: 100,
      refundedQuantity: 1,
      status: 'delivered',
    });
  });

  it('restores only the gift card share of the refunded units, separately from the card refund', async () => {
    const { svc, payment } = build({ giftCard: 60 });
    await svc.adminRefund(
      'admin-1',
      dto({ lines: [{ itemId: 'item-1', quantity: 2 }] }),
    );
    expect(payment.restoreGiftCardForItems).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      [{ giftCardDiscountUSD: 40 }],
      'refund-request-req-1',
    );
    expect(payment.refundStripePaymentIntent).toHaveBeenCalledWith(
      'pi_1',
      200,
      expect.any(String),
    );
  });

  it('whole line + no restock: the item becomes refunded and stock is left alone', async () => {
    const { svc, repos, liveItem } = build();
    await svc.adminRefund(
      'admin-1',
      dto({ lines: [{ itemId: 'item-1' }], restock: false }),
    );
    expect(liveItem).toMatchObject({
      status: 'refunded',
      refundedAmount: 300,
      refundedQuantity: 3,
    });
    expect(repos.productVariantModel.updateOne).not.toHaveBeenCalled();
  });

  it('cash on delivery: no Stripe call, the payback method is required and recorded', async () => {
    const { svc, payment, model } = build({ paymentType: 'cash_on_delivery' });
    await expect(svc.adminRefund('admin-1', dto())).rejects.toThrow(
      /paid back/,
    );
    await svc.adminRefund(
      'admin-1',
      dto({ manualMethod: 'jazzcash', manualReference: 'TX-77' }),
    );
    expect(payment.refundStripePaymentIntent).not.toHaveBeenCalled();
    expect(model.create).toHaveBeenCalledWith(
      expect.objectContaining({
        requestedByRole: 'admin',
        manualRefund: { method: 'jazzcash', reference: 'TX-77' },
        quantities: [{ itemId: 'item-1', quantity: 1 }],
      }),
    );
  });

  it('refuses unshipped physical items (cancel instead) and items with a pending buyer request', async () => {
    await expect(
      build({ soStatus: 'processing' }).svc.adminRefund('admin-1', dto()),
    ).rejects.toThrow(/cancel it instead/);
    await expect(
      build({ openRequest: true }).svc.adminRefund('admin-1', dto()),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('if the money step fails, the helper request is removed (never left in a review queue)', async () => {
    const { svc, finance, model } = build();
    finance.recordRefundForSellerOrder.mockRejectedValueOnce(
      new Error('ledger down'),
    );
    await expect(svc.adminRefund('admin-1', dto())).rejects.toThrow(
      'ledger down',
    );
    expect(model.updateOne).toHaveBeenCalledWith(
      { _id: 'req-1' },
      { $set: expect.objectContaining({ isDelete: true }) },
    );
  });

  it('preview shows the paid amount, gift card share and seller debit without changing anything', async () => {
    const { svc, finance, model } = build({
      giftCard: 60,
      settledViaConnect: true,
    });
    const res: any = await svc.refundPreview('order-1', 'so-1', [
      { itemId: 'item-1', quantity: 1 },
    ]);
    expect(res.data).toMatchObject({
      buyerAmount: 100,
      giftCardRestore: 20,
      sellerDebit: 100,
      method: 'card',
      settledViaConnect: true,
    });
    expect(finance.recordRefundForSellerOrder).not.toHaveBeenCalled();
    expect(model.create).not.toHaveBeenCalled();
  });
});
