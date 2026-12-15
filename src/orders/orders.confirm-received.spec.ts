/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call, @typescript-eslint/require-await -- mock-heavy tests */
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { OrdersService } from './orders.service';
import {
  buyerOrderStatus, buyerFeedbackFlags, confirmReceivedBlockReason, notReceivedBlockReason, cleanNotReceivedReason,
} from './order-delivery.util';

const DAY = 86_400_000;
const pkg = (over: any = {}) => ({
  _id: 'p1', storeId: 'A', sellerId: 'sa', status: 'delivered', fulfillmentType: 'physical',
  deliveredAt: new Date(Date.now() - 2 * DAY), ...over,
});

function build(order: any, modified = 1) {
  const repos: any = {
    orderModel: {
      findOne: jest.fn().mockReturnValue({ lean: async () => order }),
      updateOne: jest.fn().mockResolvedValue({ modifiedCount: modified }),
    },
  };
  const activity = { log: jest.fn().mockResolvedValue(true) };
  const notifications = { notify: jest.fn().mockResolvedValue(undefined) };
  const svc = new OrdersService({ repositories: repos } as any, {} as any, {} as any, {} as any, {} as any, activity as any, {} as any, notifications as any, {} as any, {} as any);
  return { svc, repos, activity, notifications };
}
const orderOf = (sellerOrders: any[], over: any = {}) => ({ _id: 'o1', userId: 'u1', orderNumber: 'ED-1', orderStatus: 'partially_shipped', sellerOrders, ...over });

describe('order-delivery rules', () => {
  it('shows delivered only when every live package is delivered', () => {
    expect(buyerOrderStatus('partially_shipped', [pkg()])).toBe('delivered');
    expect(buyerOrderStatus('partially_shipped', [pkg(), pkg({ status: 'cancelled' })])).toBe('delivered');
    expect(buyerOrderStatus('partially_shipped', [pkg(), pkg({ status: 'shipped' })])).toBe('partially_shipped');
    expect(buyerOrderStatus('partially_shipped', [pkg({ status: 'completed' })])).toBe('partially_shipped');
    expect(buyerOrderStatus('completed', [pkg()])).toBe('completed');
    expect(buyerOrderStatus('pending', [])).toBe('pending');
  });

  it('shows shipped once every live package is on its way', () => {
    expect(buyerOrderStatus('partially_shipped', [pkg({ status: 'shipped' }), pkg({ status: 'cancelled' })])).toBe('shipped');
    expect(buyerOrderStatus('partially_shipped', [pkg({ status: 'shipped' }), pkg({ status: 'processing' })])).toBe('partially_shipped');
  });

  it('only a delivered physical, non-pickup, non-free package can be confirmed', () => {
    expect(confirmReceivedBlockReason({}, pkg())).toBeNull();
    expect(confirmReceivedBlockReason({}, pkg({ status: 'shipped' }))).toMatch(/not been delivered/);
    expect(confirmReceivedBlockReason({}, pkg({ fulfillmentType: 'digital' }))).toMatch(/Digital/);
    expect(confirmReceivedBlockReason({ deliveryType: 'pickup' }, pkg())).toMatch(/pickup point/);
    expect(confirmReceivedBlockReason({ isFreeClaim: true }, pkg())).toMatch(/Free/);
    expect(confirmReceivedBlockReason({}, pkg({ buyerConfirmedAt: new Date() }))).toMatch(/already confirmed/);
  });

  it('not-received: window, one open report, not after confirming', () => {
    expect(notReceivedBlockReason({}, pkg())).toBeNull();
    expect(notReceivedBlockReason({}, pkg({ deliveredAt: new Date(Date.now() - 20 * DAY) }))).toMatch(/within 14 days/);
    expect(notReceivedBlockReason({}, pkg({ notReceivedAt: new Date() }))).toMatch(/already reported/);
    expect(notReceivedBlockReason({}, pkg({ buyerConfirmedAt: new Date() }))).toMatch(/already confirmed/);
  });

  it('flags follow the same rules', () => {
    expect(buyerFeedbackFlags({}, pkg())).toMatchObject({ canConfirmReceived: true, canReportNotReceived: true, notReceivedOpen: false });
    expect(buyerFeedbackFlags({}, pkg({ notReceivedAt: new Date() }))).toMatchObject({ canConfirmReceived: true, canReportNotReceived: false, notReceivedOpen: true });
  });

  it('reason is trimmed, tag-free and length limited', () => {
    expect(cleanNotReceivedReason('  <b>Courier</b> never came   at all ')).toBe('Courier never came at all');
    expect(() => cleanNotReceivedReason('short')).toThrow();
    expect(() => cleanNotReceivedReason('x'.repeat(501))).toThrow();
  });
});

describe('confirmReceived / reportNotReceived', () => {
  it('confirm: atomic update, no status change, no money', async () => {
    const { svc, repos, activity } = build(orderOf([pkg()]));
    const r = await svc.confirmReceived('u1', 'o1', {});
    expect(r.success).toBe(true);
    const [filter, update] = repos.orderModel.updateOne.mock.calls[0];
    expect(filter.sellerOrders.$elemMatch).toMatchObject({ buyerConfirmedAt: null });
    expect(Object.keys(update.$set)).toEqual(['sellerOrders.$.buyerConfirmedAt']);
    expect(activity.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'order_received_confirmed' }));
  });

  it('confirm after a not-received report resolves the report', async () => {
    const { svc, repos } = build(orderOf([pkg({ notReceivedAt: new Date() })]));
    await svc.confirmReceived('u1', 'o1', {});
    expect(repos.orderModel.updateOne.mock.calls[0][1].$set['sellerOrders.$.notReceivedResolvedAt']).toBeInstanceOf(Date);
  });

  it('a second tap (lost race) is a harmless no-op', async () => {
    const { svc, activity } = build(orderOf([pkg()]), 0);
    const r = await svc.confirmReceived('u1', 'o1', {});
    expect(r.message).toBe('Already confirmed');
    expect(activity.log).not.toHaveBeenCalled();
  });

  it('several stores need storeId; unknown store 404; other buyer 404', async () => {
    const two = orderOf([pkg(), pkg({ _id: 'p2', storeId: 'B' })]);
    await expect(build(two).svc.confirmReceived('u1', 'o1', {})).rejects.toBeInstanceOf(BadRequestException);
    await expect(build(two).svc.confirmReceived('u1', 'o1', { storeId: 'Z' })).rejects.toBeInstanceOf(NotFoundException);
    await expect(build(null).svc.confirmReceived('u1', 'o1', {})).rejects.toBeInstanceOf(NotFoundException);
    const ok = build(two);
    await ok.svc.confirmReceived('u1', 'o1', { storeId: 'B' });
    expect(ok.repos.orderModel.updateOne.mock.calls[0][0].sellerOrders.$elemMatch._id).toBe('p2');
  });

  it('not received: saves reason, notifies the seller only, never touches status or money', async () => {
    const { svc, repos, notifications, activity } = build(orderOf([pkg()]));
    await svc.reportNotReceived('u1', 'o1', { reason: 'The courier never arrived at my door' });
    const set = repos.orderModel.updateOne.mock.calls[0][1].$set;
    expect(set['sellerOrders.$.notReceivedReason']).toBe('The courier never arrived at my door');
    expect(Object.keys(set).some((k) => /status|isPaid|refund/i.test(k))).toBe(false);
    expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({ recipientId: 'sa', recipientRole: 'seller', type: 'order_not_received' }));
    expect(activity.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'order_not_received' }));
  });

  it('not received: refuses a short reason, a shipped package and a duplicate report', async () => {
    await expect(build(orderOf([pkg()])).svc.reportNotReceived('u1', 'o1', { reason: 'no' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(build(orderOf([pkg({ status: 'shipped' })])).svc.reportNotReceived('u1', 'o1', { reason: 'It did not arrive at all' })).rejects.toBeInstanceOf(BadRequestException);
    const dup = build(orderOf([pkg()]), 0);
    await expect(dup.svc.reportNotReceived('u1', 'o1', { reason: 'It did not arrive at all' })).rejects.toBeInstanceOf(BadRequestException);
    expect(dup.notifications.notify).not.toHaveBeenCalled();
  });
});
