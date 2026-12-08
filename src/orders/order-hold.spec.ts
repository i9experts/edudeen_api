/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument -- mock-heavy tests */
import { BadRequestException } from '@nestjs/common';
import { OrdersService } from './orders.service';
import { holdBlockReason, sellerHoldView } from './order-hold.util';

function build(orderOver: any = {}) {
  const order: any = {
    _id: 'aaaaaaaaaaaaaaaaaaaaaaa1',
    orderNumber: 'ORD-1',
    userId: 'buyer-1',
    isPaid: true,
    paymentType: 'stripe',
    sellerOrders: [
      {
        storeId: 'bbbbbbbbbbbbbbbbbbbbbbb1',
        sellerId: 'seller-1',
        status: 'processing',
        fulfillmentType: 'physical',
        items: [{ status: 'processing' }],
      },
    ],
    ...orderOver,
  };
  const orderModel: any = {
    findOne: jest.fn().mockResolvedValue(order),
    findByIdAndUpdate: jest.fn().mockResolvedValue(order),
  };
  const storeModel: any = {
    findOne: jest.fn().mockResolvedValue({ _id: 'bbbbbbbbbbbbbbbbbbbbbbb1' }),
  };
  const svc = new OrdersService(
    { repositories: { orderModel, storeModel } } as any,
    {} as any,
    {} as any,
    {} as any,
    { recordSaleDurable: jest.fn() } as any,
    { log: jest.fn() } as any,
    { awardPurchasePoints: jest.fn() } as any,
    { notify: jest.fn().mockResolvedValue(undefined) } as any,
    {} as any,
    {} as any,
  );
  return { svc, orderModel };
}
const ship = {
  orderId: 'aaaaaaaaaaaaaaaaaaaaaaa1',
  storeId: 'bbbbbbbbbbbbbbbbbbbbbbb1',
  status: 'shipped',
  tracking: { carrier: 'TCS', trackingNumber: '1' },
};

describe('admin hold', () => {
  it('blocks the seller from shipping a held order, and nothing is written', async () => {
    const { svc, orderModel } = build({
      adminHold: {
        onHold: true,
        reason: 'fraud check',
        sellerNote: 'Wait for our call',
        heldAt: new Date(),
      },
    });
    await expect(
      svc.updateSellerOrderStatus(
        'seller-1',
        ship,
        undefined,
        undefined,
        'seller',
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(orderModel.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it('still lets the seller mark it processing while held', async () => {
    const { svc } = build({
      adminHold: { onHold: true },
      sellerOrders: [
        {
          storeId: 'bbbbbbbbbbbbbbbbbbbbbbb1',
          sellerId: 'seller-1',
          status: 'pending',
          fulfillmentType: 'physical',
          items: [{ status: 'pending' }],
        },
      ],
    });
    await expect(
      svc.updateSellerOrderStatus(
        'seller-1',
        { ...ship, status: 'processing' },
        undefined,
        undefined,
        'seller',
      ),
    ).resolves.toBeDefined();
  });

  it('a released hold no longer blocks', async () => {
    const { svc } = build({ adminHold: { onHold: false } });
    await expect(
      svc.updateSellerOrderStatus(
        'seller-1',
        ship,
        undefined,
        undefined,
        'seller',
      ),
    ).resolves.toBeDefined();
  });

  it('sellers see the hold and its seller note, never the internal reason', () => {
    const v = sellerHoldView({
      adminHold: {
        onHold: true,
        sellerNote: 'Wait',
        heldAt: '2026-11-01',
      } as any,
    });
    expect(v).toEqual({ since: '2026-11-01', note: 'Wait' });
    expect(JSON.stringify(v)).not.toMatch(/fraud/);
    expect(
      holdBlockReason({ adminHold: { onHold: true } }, 'completed'),
    ).toMatch(/on hold/);
    expect(
      holdBlockReason({ adminHold: { onHold: true } }, 'processing'),
    ).toBeNull();
  });
});
