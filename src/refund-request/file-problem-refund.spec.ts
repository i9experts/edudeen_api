/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument -- mock-heavy tests */
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { fileRefundState } from './file-problem-refund.util';
import { RefundRequestService } from './refund-request.service';

const DAY = 86_400_000;
const ago = (d: number) => new Date(Date.now() - d * DAY);

describe('fileRefundState', () => {
  it('needs a report made within 14 days of buying, then waits 3 days', () => {
    expect(fileRefundState(ago(10), null)).toBeNull();
    expect(fileRefundState(ago(30), ago(10))).toBeNull(); // reported 20 days after buying
    expect(fileRefundState(ago(5), ago(8))).toBeNull(); // report from an earlier purchase
    expect(fileRefundState(ago(5), ago(1))!.eligible).toBe(false);
    expect(fileRefundState(ago(5), ago(3.1))!.eligible).toBe(true);
    expect(fileRefundState(ago(20), ago(8))!.eligible).toBe(true); // reported on day 12, asked later
  });
});

describe('RefundRequestService: downloaded file', () => {
  const oid = (n: number) => `64f0c0ffee0c0ffee0c0ff${String(n).padStart(2, '0')}`;
  function make(o: { reportedDaysAgo?: number | null; rejected?: boolean; fileProblem?: boolean } = {}) {
    const item = { _id: { toString: () => oid(1) }, productId: oid(2), name: 'Sheet', type: 'digital', status: 'delivered', downloadCount: 1, totalPrice: 500 };
    const sellerOrder = { _id: { toString: () => oid(3) }, sellerId: 'seller', storeId: oid(4), status: 'completed', isPaid: true, items: [item] };
    const order = { _id: oid(5), userId: 'buyer', orderNumber: '7', isPaid: true, paymentType: 'stripe', totalAmount: 500, createdAt: ago(8), sellerOrders: [sellerOrder] };
    const create = jest.fn(async (d: any) => ({ _id: oid(6), ...d }));
    const refundRequestModel: any = {
      findOne: jest.fn((q: any) => {
        if (q._id) return { lean: async () => ({ _id: oid(6), storeId: oid(4), status: 'pending', fileProblem: o.fileProblem }) };
        return Promise.resolve(null);
      }),
      exists: jest.fn().mockResolvedValue(o.rejected ? { _id: 'x' } : null),
      create,
    };
    const reportModel: any = {
      findOne: jest.fn(() => ({ sort: () => ({ select: () => ({ lean: async () => (o.reportedDaysAgo == null ? null : { createdAt: ago(o.reportedDaysAgo) }) }) }) })),
    };
    const storeModel: any = { findById: () => ({ select: () => ({ lean: async () => null }) }) };
    const orderModel: any = { findOne: jest.fn().mockResolvedValue(order) };
    const svc = new RefundRequestService(
      { repositories: { refundRequestModel, reportModel, orderModel, storeModel } } as any,
      {} as any, {} as any, {} as any, { log: jest.fn() } as any,
    );
    return { svc, create };
  }
  const dto = { orderId: oid(5), sellerOrderId: oid(3), itemIds: [oid(1)], reason: 'The file is broken' } as any;

  it('still refuses without a report, too early, or after a rejection', async () => {
    for (const o of [{ reportedDaysAgo: null }, { reportedDaysAgo: 1 }, { reportedDaysAgo: 4, rejected: true }]) {
      const { svc, create } = make(o);
      await expect(svc.createRequest('buyer', 'user', dto)).rejects.toThrow(BadRequestException);
      expect(create).not.toHaveBeenCalled();
    }
  });

  it('creates an Edudeen-decides request 3 days after the report', async () => {
    const { svc, create } = make({ reportedDaysAgo: 4 });
    await svc.createRequest('buyer', 'user', dto);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ fileProblem: true, status: 'pending' }));
  });

  it('a seller can neither approve nor reject it', async () => {
    const { svc } = make({ fileProblem: true });
    jest.spyOn(svc as any, 'assertCanReview').mockResolvedValue(undefined);
    await expect(svc.approve('seller', 'seller', oid(6))).rejects.toThrow(ForbiddenException);
    await expect(svc.reject('seller', 'seller', oid(6), 'No, the file is fine.')).rejects.toThrow(ForbiddenException);
  });
});
