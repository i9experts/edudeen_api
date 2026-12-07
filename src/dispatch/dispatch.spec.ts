/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return, @typescript-eslint/require-await -- mock-heavy */
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import {
  DEFAULT_SETTINGS,
  MAX_READY_CHANGES,
  canTransition,
  cleanSettings,
  closeStatusFor,
  escalationActions,
  packageNeedsJob,
  resolveReadyBy,
  tomorrowAt,
} from './dispatch.util';
import { DispatchService } from './dispatch.service';
import { dispatchScope } from './dispatch.controller';

const NOW = new Date('2026-11-29T09:00:00.000Z'); // 14:00 PKT

describe('dispatch rules', () => {
  it('only physical, open, confirmed packages get a job', () => {
    const so = {
      fulfillmentType: 'physical',
      status: 'pending',
      items: [{ type: 'physical' }],
    };
    expect(
      packageNeedsJob({ paymentType: 'cash_on_delivery', isPaid: false }, so),
    ).toBe(true);
    expect(packageNeedsJob({ paymentType: 'stripe', isPaid: true }, so)).toBe(
      true,
    );
    expect(
      packageNeedsJob(
        { paymentType: 'manual_bank_transfer', isPaid: false },
        so,
      ),
    ).toBe(false); // waits for the bank check
    expect(
      packageNeedsJob(
        { paymentType: 'manual_bank_transfer', isPaid: false },
        { ...so, isPaid: true },
      ),
    ).toBe(true);
    expect(
      packageNeedsJob(
        { paymentType: 'stripe', isPaid: true },
        {
          fulfillmentType: 'digital',
          status: 'pending',
          items: [{ type: 'digital' }],
        },
      ),
    ).toBe(false);
    expect(
      packageNeedsJob(
        { paymentType: 'cash_on_delivery', orderStatus: 'cancelled' },
        so,
      ),
    ).toBe(false);
    expect(
      packageNeedsJob(
        { paymentType: 'cash_on_delivery' },
        { ...so, status: 'shipped' },
      ),
    ).toBe(false);
    expect(
      packageNeedsJob({ paymentType: 'cash_on_delivery', isDelete: true }, so),
    ).toBe(false);
  });

  it('allows only forward steps', () => {
    expect(canTransition('new', 'preparing')).toBe(true);
    expect(canTransition('new', 'ready')).toBe(false); // accept first
    expect(canTransition('preparing', 'ready')).toBe(true);
    expect(canTransition('ready', 'preparing')).toBe(true); // ready time moved back
    expect(canTransition('picked_up', 'ready')).toBe(false);
    expect(canTransition('closed', 'preparing')).toBe(false);
    expect(canTransition('cannot_fulfil', 'preparing')).toBe(true); // problem solved
  });

  it('resolves ready-time presets, tomorrow and custom times with limits', () => {
    expect(resolveReadyBy('30', null, NOW).toISOString()).toBe(
      '2026-11-29T09:30:00.000Z',
    );
    expect(resolveReadyBy('120', null, NOW).toISOString()).toBe(
      '2026-11-29T11:00:00.000Z',
    );
    // Tomorrow 10:00 PKT = 05:00 UTC.
    expect(resolveReadyBy('tomorrow', null, NOW).toISOString()).toBe(
      '2026-11-30T05:00:00.000Z',
    );
    // Just before midnight UTC is already the next PKT day: tomorrow is the day after.
    expect(tomorrowAt(new Date('2026-11-29T20:00:00.000Z')).toISOString()).toBe(
      '2026-12-01T05:00:00.000Z',
    );
    expect(
      resolveReadyBy('custom', '2026-11-30T12:00:00.000Z', NOW).toISOString(),
    ).toBe('2026-11-30T12:00:00.000Z');
    expect(() =>
      resolveReadyBy('custom', '2026-11-29T08:00:00.000Z', NOW),
    ).toThrow('future');
    expect(() =>
      resolveReadyBy('custom', '2026-12-20T08:00:00.000Z', NOW),
    ).toThrow('within 7 days');
    expect(() => resolveReadyBy('90', null, NOW)).toThrow('Choose');
  });

  it('escalates once per step at the configured minutes', () => {
    const base = {
      status: 'new' as const,
      createdAt: new Date(NOW.getTime() - 6 * 60_000),
    };
    expect(escalationActions(base, NOW)).toEqual(['remind']);
    expect(
      escalationActions(
        { ...base, createdAt: new Date(NOW.getTime() - 11 * 60_000) },
        NOW,
      ),
    ).toEqual(['remind', 'escalate']);
    expect(
      escalationActions(
        {
          ...base,
          createdAt: new Date(NOW.getTime() - 11 * 60_000),
          remindedAt: NOW,
          escalatedAt: NOW,
        },
        NOW,
      ),
    ).toEqual([]);
    expect(
      escalationActions(
        { ...base, createdAt: new Date(NOW.getTime() - 4 * 60_000) },
        NOW,
      ),
    ).toEqual([]);
    const late = {
      status: 'preparing' as const,
      createdAt: NOW,
      readyBy: new Date(NOW.getTime() - 16 * 60_000),
    };
    expect(escalationActions(late, NOW)).toEqual(['late_ready']);
    expect(
      escalationActions(
        { ...late, readyBy: new Date(NOW.getTime() - 10 * 60_000) },
        NOW,
      ),
    ).toEqual([]);
    expect(escalationActions({ ...late, lateAlertAt: NOW }, NOW)).toEqual([]);
    expect(
      escalationActions(
        { ...base, createdAt: new Date(NOW.getTime() - 3 * 60_000) },
        NOW,
        cleanSettings({ ackReminderMin: 2, ackEscalateMin: 3 }),
      ),
    ).toEqual(['remind', 'escalate']);
  });

  it('keeps settings sane', () => {
    expect(cleanSettings({})).toEqual(DEFAULT_SETTINGS);
    expect(
      cleanSettings({ ackReminderMin: 8, ackEscalateMin: 3 }).ackEscalateMin,
    ).toBe(9); // escalation always after the reminder
    expect(cleanSettings({ ackReminderMin: -5 }).ackReminderMin).toBe(1);
  });

  it('closes jobs when the order moved on outside the flow', () => {
    expect(
      closeStatusFor(
        { status: 'new', fulfillmentMode: 'seller' },
        { status: 'cancelled' },
      ),
    ).toBe('closed');
    expect(
      closeStatusFor(
        { status: 'preparing', fulfillmentMode: 'seller' },
        { status: 'shipped' },
      ),
    ).toBe('closed');
    expect(
      closeStatusFor(
        { status: 'ready', fulfillmentMode: 'platform' },
        { status: 'shipped' },
      ),
    ).toBe('picked_up');
    expect(
      closeStatusFor(
        { status: 'preparing', fulfillmentMode: 'platform' },
        { status: 'processing' },
      ),
    ).toBeNull();
    expect(
      closeStatusFor(
        { status: 'picked_up', fulfillmentMode: 'platform' },
        { status: 'cancelled' },
      ),
    ).toBeNull();
  });
});

// ── Service with in-memory mocks ───────────────────────────────────────────────
function makeService(
  opts: { orders?: any[]; store?: any; jobs?: any[]; heldOrder?: any } = {},
) {
  const jobs: any[] = opts.jobs ?? [];
  let nextId = 1;
  const lean = (v: any) => ({
    lean: async () => v,
    select: () => ({ lean: async () => v }),
  });
  const match = (doc: any, f: any) =>
    Object.entries(f).every(([k, v]: [string, any]) => {
      if (k === '_id') return String(doc._id) === String(v);
      if (v && typeof v === 'object' && '$in' in v)
        return v.$in.includes(doc[k]);
      if (v === null) return doc[k] == null;
      return doc[k] === v;
    });
  const jobModel: any = {
    updateOne: jest.fn(async (f: any, u: any, o?: any) => {
      const found = jobs.find((j) => match(j, f));
      if (found) {
        if (u.$set) Object.assign(found, u.$set);
        if (u.$inc)
          for (const [k, n] of Object.entries(u.$inc))
            found[k] = (found[k] ?? 0) + (n as number);
        if (u.$push)
          for (const [k, v] of Object.entries(u.$push))
            (found[k] ??= []).push(v);
        return { modifiedCount: u.$setOnInsert ? 0 : 1, upsertedCount: 0 };
      }
      if (o?.upsert && u.$setOnInsert) {
        const d = {
          _id: `job${nextId++}`,
          createdAt: new Date(),
          ...u.$setOnInsert,
        };
        jobs.push(d);
        return { upsertedCount: 1, upsertedId: d._id };
      }
      return { modifiedCount: 0, upsertedCount: 0 };
    }),
    findOneAndUpdate: jest.fn(async (f: any, u: any) => {
      const found = jobs.find((j) => match(j, f));
      if (!found) return { lean: async () => null };
      Object.assign(found, u.$set);
      (found.history ??= []).push(u.$push.history);
      return found;
    }),
    find: jest.fn((f: any) => ({
      select: () => ({
        lean: async () =>
          jobs.filter((j) => !f.orderId || f.orderId.$in.includes(j.orderId)),
        limit: () => ({ lean: async () => jobs }),
      }),
      sort: () => ({
        limit: () => ({
          lean: async () => jobs.filter((j) => j.storeId === f.storeId),
        }),
      }),
    })),
    findOne: jest.fn((f: any) => lean(jobs.find((j) => match(j, f)) ?? null)),
  };
  jobModel.findOneAndUpdate.mockImplementation(async (f: any, u: any) => {
    const found = jobs.find((j) => match(j, f));
    const out = found
      ? (Object.assign(found, u.$set),
        (found.history ??= []).push(u.$push.history),
        found)
      : null;
    return { lean: async () => out };
  });
  // findOneAndUpdate(...).lean()
  const fou = jobModel.findOneAndUpdate;
  jobModel.findOneAndUpdate = (f: any, u: any) => ({
    lean: async () => (await fou(f, u)).lean(),
  });
  const orderModel: any = {
    findById: jest.fn(() => ({
      select: () => ({ lean: async () => opts.heldOrder ?? null }),
    })),
    find: jest.fn(() => ({
      select: () => ({
        lean: async () => opts.orders ?? [],
        limit: () => ({ lean: async () => opts.orders ?? [] }),
      }),
    })),
  };
  const storeModel: any = {
    findOne: jest.fn(() =>
      lean(opts.store === undefined ? { _id: 's1' } : opts.store),
    ),
    findById: jest.fn(() => lean({ name: 'Darul' })),
  };
  const db: any = {
    repositories: {
      orderModel,
      storeModel,
      adminModel: { find: () => lean([]) },
      sellerModel: { find: () => lean([]) },
    },
  };
  const notify = jest.fn(async () => undefined);
  const svc = new DispatchService(
    db,
    jobModel,
    { findOne: () => lean(null), updateOne: jest.fn() } as any,
    { find: () => lean([]), exists: async () => null } as any,
    { find: () => lean([]) } as any,
    { notify } as any,
    { log: jest.fn(async () => undefined) } as any,
    { emitTo: jest.fn() } as any,
    undefined,
  );
  return { svc, jobs, notify, jobModel };
}

const order = (over: any = {}) => ({
  _id: 'o1',
  orderNumber: 1001,
  paymentType: 'cash_on_delivery',
  isPaid: false,
  shippingAddress: { city: 'Karachi' },
  currency: 'PKR',
  sellerOrders: [
    {
      _id: 'so1',
      storeId: 's1',
      sellerId: 'sel1',
      status: 'pending',
      fulfillmentType: 'physical',
      fulfillmentMode: 'platform',
      subtotal: 900,
      items: [{ name: 'Qaida', quantity: 2, type: 'physical' }],
    },
    {
      _id: 'so2',
      storeId: 's2',
      sellerId: 'sel2',
      status: 'pending',
      fulfillmentType: 'digital',
      items: [{ name: 'PDF', quantity: 1, type: 'digital' }],
    },
  ],
  ...over,
});

describe('DispatchService', () => {
  it('creates one job per physical package, once, and alerts the seller', async () => {
    const { svc, jobs, notify } = makeService({ orders: [order()] });
    expect(await svc.createForOrders(['64b7f0c2a1b2c3d4e5f60718'])).toBe(1);
    expect(await svc.createForOrders(['64b7f0c2a1b2c3d4e5f60718'])).toBe(0); // idempotent
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      storeId: 's1',
      fulfillmentMode: 'platform',
      itemCount: 2,
      buyerCity: 'Karachi',
      status: 'new',
    });
    await new Promise((r) => setImmediate(r));
    expect(notify).toHaveBeenCalledTimes(1);
    expect((notify.mock.calls[0] as any)[0].data).toMatchObject({
      type: 'new_order',
      urgent: '1',
      jobId: jobs[0]._id,
    });
  });

  it('platform packages must give a ready time; seller-shipped ones may accept without one', async () => {
    const { svc } = makeService();
    const actor = { id: 'sel1', role: 'seller' as const };
    await expect(
      svc.acknowledge(
        actor,
        {
          _id: 'j1',
          status: 'new',
          fulfillmentMode: 'platform',
          storeId: 's1',
        },
        {},
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    const { svc: svc2, jobs } = makeService({
      jobs: [
        {
          _id: 'j2',
          status: 'new',
          fulfillmentMode: 'seller',
          storeId: 's1',
          history: [],
        },
      ],
    });
    const out = await svc2.acknowledge(actor, { ...jobs[0] }, {});
    expect(out.status).toBe('acknowledged');
  });

  it('accept → ready time limit → ready, refusing skipped steps', async () => {
    const { svc, jobs } = makeService({
      jobs: [
        {
          _id: 'j1',
          status: 'new',
          fulfillmentMode: 'platform',
          storeId: 's1',
          orderId: 'o1',
          history: [],
        },
      ],
    });
    const actor = { id: 'sel1', role: 'seller' as const };
    await expect(svc.markReady(actor, { ...jobs[0] })).rejects.toThrow(
      'Accept the order first',
    );
    const acc = await svc.acknowledge(actor, { ...jobs[0] }, { preset: '30' });
    expect(acc.status).toBe('preparing');
    expect(acc.readyBy).toBeInstanceOf(Date);
    await expect(
      svc.updateReadyBy(
        actor,
        { ...jobs[0], readyByChanges: MAX_READY_CHANGES },
        { preset: '60' },
      ),
    ).rejects.toThrow(`${MAX_READY_CHANGES} times`);
    // An admin can still move it.
    await expect(
      svc.updateReadyBy(
        { id: 'a1', role: 'admin' },
        { ...jobs[0], readyByChanges: MAX_READY_CHANGES },
        { preset: '60' },
      ),
    ).resolves.toMatchObject({ status: 'preparing' });
    const ready = await svc.markReady(actor, { ...jobs[0] });
    expect(ready.status).toBe('ready');
  });

  it('a seller cannot mark a held order ready; the Edudeen team can', async () => {
    const job = {
      _id: 'j1',
      status: 'preparing',
      fulfillmentMode: 'seller',
      storeId: 's1',
      orderId: 'o1',
      history: [],
    };
    const held = { adminHold: { onHold: true, sellerNote: 'advance pending' } };
    const seller = { id: 'sel1', role: 'seller' as const };
    const a = makeService({ jobs: [{ ...job }], heldOrder: held });
    await expect(a.svc.markReady(seller, { ...a.jobs[0] })).rejects.toThrow(
      "on hold by the Edudeen team — don't pack it yet",
    );
    expect(a.jobs[0].status).toBe('preparing'); // nothing written
    const b = makeService({ jobs: [{ ...job }], heldOrder: held });
    await expect(
      b.svc.markReady({ id: 'a1', role: 'admin' }, { ...b.jobs[0] }),
    ).resolves.toMatchObject({ status: 'ready' });
    const c = makeService({
      jobs: [{ ...job }],
      heldOrder: { adminHold: { onHold: false } }, // released hold
    });
    await expect(c.svc.markReady(seller, { ...c.jobs[0] })).resolves.toMatchObject(
      { status: 'ready' },
    );
  });

  it('cannot fulfil needs a reason (and a note for "other")', async () => {
    const { svc, jobs } = makeService({
      jobs: [
        {
          _id: 'j1',
          status: 'new',
          fulfillmentMode: 'platform',
          storeId: 's1',
          orderId: 'o1',
          history: [],
        },
      ],
    });
    const actor = { id: 'sel1', role: 'seller' as const };
    await expect(
      svc.cannotFulfil(actor, { ...jobs[0] }, { reason: 'nope' }),
    ).rejects.toThrow('reason');
    await expect(
      svc.cannotFulfil(actor, { ...jobs[0] }, { reason: 'other' }),
    ).rejects.toThrow('what the problem is');
    await expect(
      svc.cannotFulfil(actor, { ...jobs[0] }, { reason: 'out_of_stock' }),
    ).resolves.toMatchObject({
      status: 'cannot_fulfil',
      cannotFulfilReason: 'out_of_stock',
    });
  });

  it('refuses a store the seller does not own', async () => {
    const { svc } = makeService({ store: null });
    await expect(
      svc.listForStore('intruder', '64b7f0c2a1b2c3d4e5f60718'),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
});

describe('dispatchScope', () => {
  it('owner and dispatch staff see every store; operators see their own; others are refused', () => {
    expect(dispatchScope({ user: { userId: 'o' } })).toEqual({
      all: true,
      adminId: null,
      canManageAll: true,
    });
    expect(
      dispatchScope({
        user: { userId: 'd' },
        staffPermissions: new Set(['dispatch.manage']),
      }).canManageAll,
    ).toBe(true);
    expect(
      dispatchScope({
        user: { userId: 'v' },
        staffPermissions: new Set(['dispatch.view']),
      }),
    ).toEqual({ all: true, adminId: null, canManageAll: false });
    expect(
      dispatchScope({
        user: { userId: 'op' },
        staffPermissions: new Set(['stores.operate']),
      }),
    ).toEqual({ all: false, adminId: 'op', canManageAll: false });
    expect(() =>
      dispatchScope({
        user: { userId: 'x' },
        staffPermissions: new Set(['orders.view']),
      }),
    ).toThrow(ForbiddenException);
  });
});
