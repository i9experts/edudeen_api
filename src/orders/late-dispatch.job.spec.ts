import { LateDispatchJob, LATE_DISPATCH_GRACE_MS } from './late-dispatch.job';
import { exceptionViewFilter, EXCEPTION_VIEWS } from '../admin-orders/order-exceptions.util';

const H = 3_600_000;

function makeJob(orders: any[]) {
  const updates: any[] = [];
  const notes: any[] = [];
  const logs: any[] = [];
  const model = {
    find: () => { const w: any = { sort: () => w, limit: () => w, select: () => w, lean: async () => orders }; return w; },
    updateOne: jest.fn(async (f: any, u: any) => { updates.push({ f, u }); return { modifiedCount: 1 }; }),
  };
  const job = new LateDispatchJob(
    { repositories: { orderModel: model } } as any, {} as any,
    { log: async (e: any) => logs.push(e) } as any,
    { notify: async (n: any) => { notes.push(n); } } as any,
  );
  return { job, model, updates, notes, logs };
}
const pkg = (over: any = {}) => ({ _id: 'p1', storeId: 's1', sellerId: 'sel1', status: 'processing', fulfillmentType: 'physical', fulfillmentMode: 'seller', dispatchDays: 2, lateDispatchNotifiedAt: null, ...over });

describe('late dispatch reminder', () => {
  const now = new Date('2026-12-14T10:00:00Z');

  it('reminds once when the ship-by moment passed more than a day ago', async () => {
    const paidAt = new Date(now.getTime() - 10 * 24 * H); // long overdue
    const { job, notes, updates } = makeJob([{ _id: 'o1', orderNumber: 'ORD-1', paidAt, createdAt: paidAt, sellerOrders: [pkg()] }]);
    expect(await job.run(now)).toBe(1);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ recipientRole: 'seller', type: 'late_dispatch_reminder' });
    expect(updates[0].u.$set['sellerOrders.0.lateDispatchNotifiedAt']).toEqual(now);
  });

  it('does not remind inside the grace day, for notified, shipped, platform or digital packages', async () => {
    const justDue = new Date(now.getTime() - 3 * 24 * H - 12 * H); // due ~12 h ago at most (2 working days) -> inside grace
    const old = new Date(now.getTime() - 10 * 24 * H);
    const { job, notes } = makeJob([
      { _id: 'o1', orderNumber: 'A', paidAt: justDue, createdAt: justDue, sellerOrders: [pkg({ dispatchDays: 7 })] },
      { _id: 'o2', orderNumber: 'B', paidAt: old, createdAt: old, sellerOrders: [pkg({ lateDispatchNotifiedAt: old })] },
      { _id: 'o3', orderNumber: 'C', paidAt: old, createdAt: old, sellerOrders: [pkg({ status: 'shipped' })] },
      { _id: 'o4', orderNumber: 'D', paidAt: old, createdAt: old, sellerOrders: [pkg({ fulfillmentMode: 'platform' })] },
      { _id: 'o5', orderNumber: 'E', paidAt: old, createdAt: old, sellerOrders: [pkg({ fulfillmentType: 'digital' })] },
    ]);
    expect(await job.run(now)).toBe(0);
    expect(notes).toHaveLength(0);
  });

  it('a lost atomic claim sends nothing', async () => {
    const old = new Date(now.getTime() - 10 * 24 * H);
    const { job, model, notes } = makeJob([{ _id: 'o1', orderNumber: 'A', paidAt: old, createdAt: old, sellerOrders: [pkg()] }]);
    (model.updateOne as jest.Mock).mockResolvedValueOnce({ modifiedCount: 0 });
    expect(await job.run(now)).toBe(0);
    expect(notes).toHaveLength(0);
  });

  it('grace is one day', () => { expect(LATE_DISPATCH_GRACE_MS).toBe(24 * H); });
});

describe('admin delivery-exception filters', () => {
  it('has the three views, each with an and-list', () => {
    for (const v of EXCEPTION_VIEWS) expect(exceptionViewFilter(v).and.length).toBeGreaterThan(0);
  });
  it('late_dispatch excludes held orders and keeps the seller overdue rule over every store', () => {
    const f = exceptionViewFilter('late_dispatch', new Date('2026-12-14T10:00:00Z'));
    expect(JSON.stringify(f.and)).toContain('adminHold.onHold');
    expect(JSON.stringify(f.and)).toContain('$expr');
    expect(f.top).toMatchObject({ isDelete: false });
  });
  it('not_received means reported and not resolved; pickup means expired and not collected', () => {
    expect(JSON.stringify(exceptionViewFilter('not_received').and)).toContain('notReceivedResolvedAt');
    const p = JSON.stringify(exceptionViewFilter('pickup_uncollected').and);
    expect(p).toContain('pickupHandover.expiredAt');
    expect(p).toContain('pickupHandover.collectedAt');
  });
});
