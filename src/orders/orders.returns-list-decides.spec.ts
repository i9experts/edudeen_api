/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument -- mock-heavy tests */
import { OrdersService } from './orders.service';

const STORE = '111111111111111111111111';
const OID = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const SO = 'dddddddddddddddddddddddd';
const ITEM = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const lean = (v: any) => ({ lean: () => Promise.resolve(v) });
const chain = (v: any) => ({ select: () => lean(v), sort: () => ({ limit: () => lean(v) }) });

function build(refunds: any[], item: any = {}) {
  const order = { _id: OID, orderNumber: 'ORD-1', userId: 'ffffffffffffffffffffffff', sellerOrders: [{ _id: SO, storeId: STORE, items: [{ _id: ITEM, name: 'Notes PDF', type: 'digital', totalPrice: 300, returnStatus: 'none', ...item }] }] };
  const repos: any = {
    orderModel: { find: jest.fn(() => chain([order])), aggregate: jest.fn().mockResolvedValue([]) },
    storeModel: { findOne: jest.fn().mockResolvedValue({ _id: STORE }) },
    userModel: { find: jest.fn(() => chain([])) },
    refundRequestModel: { find: jest.fn(() => chain(refunds)) },
  };
  return new OrdersService({ repositories: repos } as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
}

const refund = (id: string, extra: any = {}) => ({ _id: id, orderId: OID, sellerOrderId: SO, storeId: STORE, itemIds: [ITEM], status: 'pending', reason: 'File will not open', createdAt: new Date('2026-12-01T10:00:00Z'), ...extra });

describe('seller returns list: edudeenDecides', () => {
  it('is true only for a refund that reports a broken file', async () => {
    const svc = build([refund('r1', { fileProblem: 'broken' }), refund('r2'), refund('r3', { fileProblem: null })]);
    const res: any = await svc.getSellerReturnsAll('s', STORE, {});
    const flags = Object.fromEntries(res.data.items.map((r: any) => [r.requestId, r.edudeenDecides]));
    expect(flags).toEqual({ r1: true, r2: false, r3: false });
  });

  it('item returns are not marked', async () => {
    const svc = build([], { type: 'physical', returnStatus: 'requested' });
    const res: any = await svc.getSellerReturnsAll('s', STORE, {});
    expect(res.data.items).toHaveLength(1);
    expect(res.data.items[0].source).toBe('return');
    expect(res.data.items[0].edudeenDecides).toBeUndefined();
  });
});
