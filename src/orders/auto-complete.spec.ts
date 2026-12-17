import { OrdersService } from './orders.service';
import { autoCompleteAt, autoCompleteBlockReason, autoCompleteDays } from './auto-complete.util';
import { AutoCompleteJob } from './auto-complete.job';

const DAY = 86_400_000;
const now = new Date('2026-12-20T10:00:00Z');
const pkg = (over: any = {}) => ({
  _id: 'p1', storeId: 's1', sellerId: 'sel1', status: 'delivered', fulfillmentType: 'physical', isPaid: false,
  deliveredAt: new Date(now.getTime() - 8 * DAY), notReceivedAt: null, notReceivedResolvedAt: null,
  items: [{ status: 'delivered', returnStatus: 'none' }], subtotal: 100, ...over,
});
const order = (over: any = {}) => ({ _id: 'o1', orderNumber: 'ORD-1', userId: 'u1', isPaid: true, paymentStatus: 'paid', adminHold: null, ...over });

describe('auto-complete rules', () => {
  it('days: default 7, env 1-30 only', () => {
    expect(autoCompleteDays({})).toBe(7);
    expect(autoCompleteDays({ AUTO_COMPLETE_DAYS: '10' })).toBe(10);
    expect(autoCompleteDays({ AUTO_COMPLETE_DAYS: '0' })).toBe(7);
    expect(autoCompleteDays({ AUTO_COMPLETE_DAYS: '31' })).toBe(7);
  });

  it('completes by itself after 7 days, paid + physical only', () => {
    expect(autoCompleteBlockReason(order(), pkg(), now)).toBeNull();
    expect(autoCompleteBlockReason(order(), pkg({ deliveredAt: new Date(now.getTime() - 6 * DAY) }), now)).toMatch(/waiting time/);
    expect(autoCompleteBlockReason(order({ isPaid: false }), pkg(), now)).toMatch(/not paid/);
    expect(autoCompleteBlockReason(order({ isPaid: false }), pkg({ isPaid: true }), now)).toBeNull(); // paid package of a COD order
    expect(autoCompleteBlockReason(order(), pkg({ fulfillmentType: 'digital' }), now)).toMatch(/physical/);
    expect(autoCompleteBlockReason(order(), pkg({ status: 'shipped' }), now)).toMatch(/delivered/);
    expect(autoCompleteBlockReason(order(), pkg({ status: 'completed' }), now)).toMatch(/delivered/);
  });

  it('is blocked by any open problem', () => {
    expect(autoCompleteBlockReason(order(), pkg({ notReceivedAt: new Date() }), now)).toMatch(/not received/);
    expect(autoCompleteBlockReason(order(), pkg({ notReceivedAt: new Date(), notReceivedResolvedAt: new Date() }), now)).toBeNull();
    expect(autoCompleteBlockReason(order(), pkg({ items: [{ returnStatus: 'requested' }] }), now)).toMatch(/return/);
    expect(autoCompleteBlockReason(order(), pkg({ items: [{ returnStatus: 'approved' }] }), now)).toMatch(/return/);
    expect(autoCompleteBlockReason(order(), pkg({ items: [{ returnStatus: 'rejected' }] }), now)).toBeNull();
    expect(autoCompleteBlockReason(order({ adminHold: { onHold: true } }), pkg(), now)).toMatch(/hold/);
    expect(autoCompleteBlockReason(order({ paymentStatus: 'refunded' }), pkg(), now)).toMatch(/refunded/);
  });

  it('the buyer confirming skips the waiting time but not the other blocks', () => {
    const fresh = pkg({ deliveredAt: new Date(now.getTime() - 1000) });
    expect(autoCompleteBlockReason(order(), fresh, now, { byBuyer: true })).toBeNull();
    expect(autoCompleteBlockReason(order({ isPaid: false }), fresh, now, { byBuyer: true })).toMatch(/not paid/);
    expect(autoCompleteBlockReason(order(), pkg({ items: [{ returnStatus: 'requested' }] }), now, { byBuyer: true })).toMatch(/return/);
  });

  it('autoCompleteAt = delivery + 7 days, null when it never will', () => {
    const d = autoCompleteAt(order(), pkg());
    expect(d!.getTime()).toBe(now.getTime() - 8 * DAY + 7 * DAY);
    expect(autoCompleteAt(order({ isPaid: false }), pkg())).toBeNull();
    expect(autoCompleteAt(order(), pkg({ status: 'shipped' }))).toBeNull();
    expect(autoCompleteAt(order(), pkg({ fulfillmentType: 'digital' }))).toBeNull();
  });
});

function makeService(orderDoc: any, opts: { openRefund?: boolean; claim?: boolean } = {}) {
  const calls: any = { claim: [], updates: [], credits: [], notes: [], logs: [] };
  const orderModel = {
    findOne: () => ({ lean: async () => orderDoc }),
    findOneAndUpdate: jest.fn(async (f: any, u: any) => { calls.claim.push({ f, u }); return opts.claim === false ? null : { _id: orderDoc._id }; }),
    findById: () => ({ lean: async () => ({ ...orderDoc, sellerOrders: orderDoc.sellerOrders.map((p: any) => ({ ...p, status: 'completed' })) }) }),
    updateOne: jest.fn(async (f: any, u: any) => { calls.updates.push({ f, u }); return { modifiedCount: 1 }; }),
  };
  const svc: any = Object.create(OrdersService.prototype);
  svc.logger = { error: jest.fn() };
  svc.databaseService = { repositories: { orderModel, refundRequestModel: { exists: async () => (opts.openRefund ? { _id: 'r1' } : null) } } };
  svc.financeService = { recordSaleDurable: jest.fn(async (a: any) => { calls.credits.push(a); return { creditStatus: 'credited' }; }), creditGiftCardForPackage: jest.fn() };
  svc.trustAdvance = { settle: jest.fn() };
  svc.notificationsService = { notify: jest.fn(async (n: any) => { calls.notes.push(n); }) };
  svc.activityLogService = { log: jest.fn(async (e: any) => { calls.logs.push(e); }) };
  svc.awardLoyaltyPoints = jest.fn(async () => undefined);
  return { svc, calls };
}

describe('OrdersService.autoCompletePackage', () => {
  it('completes an eligible package once: conditional claim, ledger credit, seller notified', async () => {
    const { svc, calls } = makeService({ ...order(), paymentType: 'stripe', sellerOrders: [pkg()] });
    const r = await svc.autoCompletePackage('o1', 'p1', 'auto', now);
    expect(r).toEqual({ completed: true });
    expect(calls.claim).toHaveLength(1);
    expect(calls.claim[0].f.sellerOrders.$elemMatch).toMatchObject({ _id: 'p1', status: 'delivered' });
    expect(calls.claim[0].u.$set['sellerOrders.0.status']).toBe('completed');
    expect(calls.claim[0].u.$set['sellerOrders.0.autoCompletedBy']).toBe('auto');
    expect(calls.credits).toHaveLength(1);
    expect(calls.credits[0]).toMatchObject({ storeId: 's1', orderId: 'o1' });
    expect(calls.updates[0].u.$set.orderStatus).toBe('completed');
    expect(calls.notes[0]).toMatchObject({ recipientRole: 'seller' });
    expect(calls.logs[0].action).toBe('order_auto_completed');
  });

  it('buyer mode skips the waiting time and logs the buyer reason', async () => {
    const { svc, calls } = makeService({ ...order(), sellerOrders: [pkg({ deliveredAt: new Date(now.getTime() - 1000) })] });
    expect((await svc.autoCompletePackage('o1', 'p1', 'buyer', now)).completed).toBe(true);
    expect(calls.logs[0].action).toBe('order_completed_by_buyer_confirmation');
  });

  it('does nothing (no write, no credit) when blocked, unpaid, too early, or a refund request is waiting', async () => {
    for (const [doc, opts] of [
      [{ ...order({ isPaid: false }), sellerOrders: [pkg()] }, {}],
      [{ ...order(), sellerOrders: [pkg({ deliveredAt: new Date(now.getTime() - DAY) })] }, {}],
      [{ ...order(), sellerOrders: [pkg({ notReceivedAt: new Date() })] }, {}],
      [{ ...order({ adminHold: { onHold: true } }), sellerOrders: [pkg()] }, {}],
      [{ ...order(), sellerOrders: [pkg()] }, { openRefund: true }],
    ] as any[]) {
      const { svc, calls } = makeService(doc, opts);
      const r = await svc.autoCompletePackage('o1', 'p1', 'auto', now);
      expect(r.completed).toBe(false);
      expect(calls.claim).toHaveLength(0);
      expect(calls.credits).toHaveLength(0);
    }
  });

  it('a lost claim (seller completed it at the same moment) credits nothing', async () => {
    const { svc, calls } = makeService({ ...order(), sellerOrders: [pkg()] }, { claim: false });
    const r = await svc.autoCompletePackage('o1', 'p1', 'auto', now);
    expect(r.completed).toBe(false);
    expect(calls.credits).toHaveLength(0);
    expect(calls.notes).toHaveLength(0);
  });

  it('keeps cancelled / refunded items as they are and skips settled-via-connect credit', async () => {
    const { svc, calls } = makeService({ ...order(), sellerOrders: [pkg({ settledViaConnect: true, items: [{ status: 'delivered' }, { status: 'cancelled' }] })] });
    await svc.autoCompletePackage('o1', 'p1', 'auto', now);
    const set = calls.claim[0].u.$set;
    expect(set['sellerOrders.0.items.0.status']).toBe('completed');
    expect(set['sellerOrders.0.items.1.status']).toBeUndefined();
    expect(calls.credits).toHaveLength(0);
  });
});

describe('AutoCompleteJob', () => {
  it('asks only for paid, delivered, old-enough, problem-free candidates and completes each package', async () => {
    let seenFilter: any;
    const model = { find: (f: any) => { seenFilter = f; const w: any = { sort: () => w, limit: () => w, select: () => w, lean: async () => [{ _id: 'o1', sellerOrders: [{ _id: 'p1', status: 'delivered' }, { _id: 'p2', status: 'shipped' }] }] }; return w; } };
    const orders = { autoCompletePackage: jest.fn(async () => ({ completed: true })) };
    const job = new AutoCompleteJob({ repositories: { orderModel: model } } as any, {} as any, orders as any);
    expect(await job.run(now)).toBe(1);
    expect(orders.autoCompletePackage).toHaveBeenCalledTimes(1);
    expect(orders.autoCompletePackage).toHaveBeenCalledWith('o1', 'p1', 'auto', now);
    const s = JSON.stringify(seenFilter);
    expect(s).toContain('"adminHold.onHold"');
    expect(s).toContain('notReceivedResolvedAt');
    expect(s).toContain('isPaid');
    expect(s).toContain('refunded');
  });
});
