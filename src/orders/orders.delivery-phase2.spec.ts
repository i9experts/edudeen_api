/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call, @typescript-eslint/require-await -- mock-heavy tests */
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { OrdersService } from './orders.service';
import { RefundRequestService } from '../refund-request/refund-request.service';
import { cleanReturnShipment, cleanDeliveryFailed } from './return-shipment.util';

const id = (v: string) => ({ toString: () => v });
const thenable = (v: any) => Object.assign(Promise.resolve(v), { select: () => ({ lean: async () => v }), lean: async () => v });

describe('return-shipment.util', () => {
  it('buyer return parcel needs a carrier and a tracking number, tags are stripped', () => {
    expect(cleanReturnShipment({ carrier: ' <b>TCS</b> ', trackingNumber: ' 123 456 ', note: ' hi ' })).toEqual({ carrier: 'TCS', trackingNumber: '123 456', note: 'hi' });
    expect(() => cleanReturnShipment({ carrier: '', trackingNumber: '1' })).toThrow(BadRequestException);
    expect(() => cleanReturnShipment({ carrier: 'TCS', trackingNumber: '' })).toThrow(BadRequestException);
    expect(() => cleanReturnShipment({ carrier: 'x'.repeat(61), trackingNumber: '1' })).toThrow(BadRequestException);
    expect(() => cleanReturnShipment({ carrier: 'TCS', trackingNumber: 'y'.repeat(61) })).toThrow(BadRequestException);
    expect(() => cleanReturnShipment(null)).toThrow(BadRequestException);
  });
  it('delivery failed needs a 3-200 char reason', () => {
    expect(cleanDeliveryFailed({ reason: 'Nobody home', note: '' })).toEqual({ reason: 'Nobody home', note: null });
    expect(() => cleanDeliveryFailed({ reason: 'no' })).toThrow(BadRequestException);
    expect(() => cleanDeliveryFailed({ reason: 'x'.repeat(201) })).toThrow(BadRequestException);
    expect(() => cleanDeliveryFailed({ reason: 'ok reason', note: 'n'.repeat(301) })).toThrow(BadRequestException);
  });
});

function buildOrders(item: any = {}, pkg: any = {}, ownsStore = true) {
  const order: any = {
    _id: 'o1', userId: 'buyer-1', orderNumber: 'ED-9',
    sellerOrders: [{
      _id: id('p1'), storeId: 'A', sellerId: 'seller-1', status: 'shipped', fulfillmentType: 'physical', fulfillmentMode: 'seller', deliveryAttempts: 0, deliveryIssues: [],
      items: [{ _id: id('i1'), type: 'physical', returnStatus: 'approved', returnFollowUp: null, ...item }], ...pkg,
    }],
  };
  const repos: any = {
    orderModel: {
      findOne: jest.fn().mockReturnValue({ lean: async () => order }),
      findOneAndUpdate: jest.fn().mockResolvedValue({ ...order }),
      updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
    },
    storeModel: { findOne: jest.fn().mockReturnValue(thenable(ownsStore ? { _id: 'A' } : null)) },
  };
  const activity = { log: jest.fn().mockResolvedValue(true) };
  const notifications = { notify: jest.fn().mockResolvedValue(undefined) };
  const svc = new OrdersService({ repositories: repos } as any, {} as any, {} as any, {} as any, {} as any, activity as any, {} as any, notifications as any, {} as any, {} as any);
  return { svc, repos, activity, notifications, order };
}
const ITEM = { storeId: '0123456789abcdef01234567', itemId: '0123456789abcdef01234568' };
const SHIP = { carrier: 'TCS', trackingNumber: 'TCS99' };
const withIds = (b: any = {}) => ({ ...ITEM, ...SHIP, ...b });
/** The ids in the body must match the stored ones: rebuild the order with them. */
function orders(item: any = {}, pkg: any = {}, ownsStore = true) {
  const b = buildOrders(item, pkg, ownsStore);
  b.order.sellerOrders[0].storeId = ITEM.storeId;
  b.order.sellerOrders[0].items[0]._id = id(ITEM.itemId);
  return b;
}

describe('OrdersService.sendReturnBack (buyer return tracking)', () => {
  it('saves the parcel on an approved physical return, adds a trail entry, tells the seller, touches no status/money', async () => {
    const { svc, repos, notifications, activity } = orders();
    const r = await svc.sendReturnBack('buyer-1', 'o1', withIds());
    expect(r.success).toBe(true);
    const [filter, update] = repos.orderModel.findOneAndUpdate.mock.calls[0];
    expect(filter).toMatchObject({ userId: 'buyer-1', 'sellerOrders.0.items.0.returnStatus': 'approved', 'sellerOrders.0.items.0.returnFollowUp': null });
    expect(Object.keys(update.$set)).toEqual(['sellerOrders.0.items.0.returnShipment']);
    expect(update.$set['sellerOrders.0.items.0.returnShipment']).toMatchObject({ carrier: 'TCS', trackingNumber: 'TCS99' });
    expect(update.$push['sellerOrders.0.items.0.returnHistory']).toMatchObject({ status: 'return_sent', byRole: 'user' });
    expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({ recipientId: 'seller-1', recipientRole: 'seller', type: 'return_shipped' }));
    expect(activity.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'return_sent' }));
  });

  it('refuses: not approved, digital, already received, missing tracking, bad ids; other buyer = not found', async () => {
    await expect(orders({ returnStatus: 'requested' }).svc.sendReturnBack('buyer-1', 'o1', withIds())).rejects.toBeInstanceOf(BadRequestException);
    await expect(orders({ type: 'digital' }).svc.sendReturnBack('buyer-1', 'o1', withIds())).rejects.toBeInstanceOf(BadRequestException);
    await expect(orders({ returnFollowUp: 'item_received' }).svc.sendReturnBack('buyer-1', 'o1', withIds())).rejects.toBeInstanceOf(BadRequestException);
    await expect(orders().svc.sendReturnBack('buyer-1', 'o1', withIds({ trackingNumber: '' }))).rejects.toBeInstanceOf(BadRequestException);
    await expect(orders().svc.sendReturnBack('buyer-1', 'o1', { ...SHIP, storeId: 'x', itemId: 'y' })).rejects.toBeInstanceOf(BadRequestException);
    const other = orders(); other.repos.orderModel.findOne.mockReturnValue({ lean: async () => null });
    await expect(other.svc.sendReturnBack('someone-else', 'o1', withIds())).rejects.toBeInstanceOf(NotFoundException);
  });

  it('a lost race (seller confirmed meanwhile) is a 400, nothing notified', async () => {
    const r = orders(); r.repos.orderModel.findOneAndUpdate.mockResolvedValue(null);
    await expect(r.svc.sendReturnBack('buyer-1', 'o1', withIds())).rejects.toBeInstanceOf(BadRequestException);
    expect(r.notifications.notify).not.toHaveBeenCalled();
  });
});

describe('OrdersService.sellerDeliveryFailed (seller reports a failed delivery)', () => {
  const body = { storeId: ITEM.storeId, reason: 'Nobody was at home' };

  it('records a failed attempt, counts it, tells the buyer, moves no money and keeps the status', async () => {
    const { svc, repos, notifications, activity } = orders();
    await svc.sellerDeliveryFailed('seller-1', 'o1', body);
    const [filter, update] = repos.orderModel.updateOne.mock.calls[0];
    expect(filter['sellerOrders.0.status']).toBe('shipped');
    expect(update.$push['sellerOrders.0.deliveryIssues']).toMatchObject({ kind: 'failed_attempt', reason: 'Nobody was at home', by: 'seller-1' });
    expect(update.$inc['sellerOrders.0.deliveryAttempts']).toBe(1);
    expect(JSON.stringify(update)).not.toMatch(/status":|isPaid|refund/);
    expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({ recipientId: 'buyer-1', recipientRole: 'user' }));
    expect(activity.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'delivery_failed_by_seller' }));
  });

  it('refuses: other seller, Edudeen-fulfilled parcel, not shipped, digital, too many attempts, short reason', async () => {
    await expect(orders({}, {}, false).svc.sellerDeliveryFailed('seller-2', 'o1', body)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(orders({}, { fulfillmentMode: 'platform' }).svc.sellerDeliveryFailed('seller-1', 'o1', body)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(orders({}, { status: 'processing' }).svc.sellerDeliveryFailed('seller-1', 'o1', body)).rejects.toBeInstanceOf(BadRequestException);
    await expect(orders({}, { status: 'delivered' }).svc.sellerDeliveryFailed('seller-1', 'o1', body)).rejects.toBeInstanceOf(BadRequestException);
    await expect(orders({}, { fulfillmentType: 'digital' }).svc.sellerDeliveryFailed('seller-1', 'o1', body)).rejects.toBeInstanceOf(BadRequestException);
    await expect(orders({}, { deliveryAttempts: 5 }).svc.sellerDeliveryFailed('seller-1', 'o1', body)).rejects.toBeInstanceOf(BadRequestException);
    await expect(orders().svc.sellerDeliveryFailed('seller-1', 'o1', { ...body, reason: 'no' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('a parallel delivered/cancel (conditional update misses) is a 400 and nobody is notified', async () => {
    const r = orders(); r.repos.orderModel.updateOne.mockResolvedValue({ modifiedCount: 0 });
    await expect(r.svc.sellerDeliveryFailed('seller-1', 'o1', body)).rejects.toBeInstanceOf(BadRequestException);
    expect(r.notifications.notify).not.toHaveBeenCalled();
  });
});

describe('RefundRequestService.sendReturnBack', () => {
  function refund(opts: { status?: string; followUp?: string | null; itemType?: string; found?: boolean } = {}) {
    const doc: any = { _id: 'rr-1', orderId: 'order-1', sellerOrderId: 'so-1', storeId: 'store-1', itemIds: ['item-1'], status: opts.status ?? 'approved', followUp: opts.followUp ?? null, requestedByRole: 'user', requestedBy: 'buyer-1' };
    const order = { orderNumber: 'ED-5', sellerOrders: [{ _id: id('so-1'), sellerId: 'seller-1', items: [{ _id: id('item-1'), type: opts.itemType ?? 'physical' }] }] };
    const model: any = {
      findOne: jest.fn(() => ({ lean: () => Promise.resolve(opts.found === false ? null : doc) })),
      findOneAndUpdate: jest.fn(async () => ({ ...doc })),
    };
    const repos: any = { refundRequestModel: model, orderModel: { findOne: jest.fn(() => ({ select: () => ({ lean: () => Promise.resolve(order) }) })) } };
    const activity: any = { log: jest.fn().mockResolvedValue(true) };
    const notifications: any = { notify: jest.fn().mockResolvedValue(undefined) };
    const svc = new RefundRequestService({ repositories: repos } as any, {} as any, {} as any, {} as any, activity, notifications);
    return { svc, model, activity, notifications };
  }
  it('saves tracking on an approved physical request, adds trail, notifies the seller, no money fields', async () => {
    const { svc, model, notifications } = refund();
    await svc.sendReturnBack('buyer-1', 'rr-1', SHIP);
    const [filter, update] = model.findOneAndUpdate.mock.calls[0];
    expect(filter).toMatchObject({ requestedBy: 'buyer-1', status: 'approved', followUp: null });
    expect(Object.keys(update.$set)).toEqual(['returnShipment']);
    expect(update.$push.history).toMatchObject({ status: 'return_sent', byRole: 'user' });
    expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({ recipientId: 'seller-1', type: 'return_shipped' }));
  });
  it('refuses: not approved, already received, digital, bad tracking; someone else\'s request = not found', async () => {
    await expect(refund({ status: 'pending' }).svc.sendReturnBack('buyer-1', 'rr-1', SHIP)).rejects.toBeInstanceOf(BadRequestException);
    await expect(refund({ followUp: 'item_received' }).svc.sendReturnBack('buyer-1', 'rr-1', SHIP)).rejects.toBeInstanceOf(BadRequestException);
    await expect(refund({ itemType: 'digital' }).svc.sendReturnBack('buyer-1', 'rr-1', SHIP)).rejects.toBeInstanceOf(BadRequestException);
    await expect(refund().svc.sendReturnBack('buyer-1', 'rr-1', { carrier: 'TCS' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(refund({ found: false }).svc.sendReturnBack('other', 'rr-1', SHIP)).rejects.toBeInstanceOf(NotFoundException);
  });
});
