/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return, @typescript-eslint/require-await -- mock-heavy */
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import {
  RIDER_ACTIONS,
  buyerTrackingText,
  canAssignPickup,
  cleanGeo,
  codDueFor,
  codMatches,
  dailySummary,
  makePickupCode,
  pickupProofProblem,
  riderCanBeUnassigned,
  riderCanTransition,
  suggestRiders,
  walletBalance,
  walletPostingLines,
} from './rider.util';
import { RidersService } from './riders.service';
import { dispatchScope } from './dispatch.controller';
import { permissionForRequest, ROLE_TEMPLATES } from '../staff/permissions';

describe('rider rules', () => {
  it('walks the rider lifecycle forward only', () => {
    expect(riderCanTransition('assigned', 'accepted')).toBe(true);
    expect(riderCanTransition('assigned', 'picked_up')).toBe(false);
    expect(riderCanTransition('accepted', 'arrived_at_seller')).toBe(true);
    expect(riderCanTransition('arrived_at_seller', 'picked_up')).toBe(true);
    expect(riderCanTransition('picked_up', 'delivered')).toBe(true);
    expect(riderCanTransition('failed_delivery', 'en_route_to_buyer')).toBe(
      true,
    );
    expect(riderCanTransition('failed_delivery', 'returned')).toBe(true);
    expect(riderCanTransition('delivered', 'returned')).toBe(false);
    expect(riderCanTransition(null, 'accepted')).toBe(false);
    expect(Object.keys(RIDER_ACTIONS)).toEqual([
      'accept',
      'start',
      'arrive',
      'pickup',
      'depart',
      'deliver',
      'fail',
      'return',
    ]);
  });

  it('only lets a job go back to the board before pickup', () => {
    expect(riderCanBeUnassigned('assigned')).toBe(true);
    expect(riderCanBeUnassigned('arrived_at_seller')).toBe(true);
    expect(riderCanBeUnassigned('picked_up')).toBe(false);
    expect(riderCanBeUnassigned('en_route_to_buyer')).toBe(false);
  });

  it('assigns pickups only on accepted, Edudeen-shipped packages', () => {
    expect(canAssignPickup('acknowledged', 'platform')).toBeNull();
    expect(canAssignPickup('ready', 'platform')).toBeNull();
    expect(canAssignPickup('new', 'platform')).toMatch(/not accepted/);
    expect(canAssignPickup('ready', 'seller')).toMatch(/ships it themselves/);
    expect(canAssignPickup('closed', 'platform')).toMatch(/no longer/);
  });

  it('checks the pickup code or a photo', () => {
    expect(makePickupCode(() => 42)).toBe('0042');
    expect(pickupProofProblem('1234', { code: '1234' })).toBeNull();
    expect(pickupProofProblem('1234', { code: '4321' })).toMatch(/wrong/);
    expect(pickupProofProblem('1234', { code: '12' })).toMatch(/4 digits/);
    expect(
      pickupProofProblem('1234', { photoUrl: 'https://cdn.example/p.jpg' }),
    ).toBeNull();
    expect(
      pickupProofProblem('1234', { photoUrl: 'http://cdn.example/p.jpg' }),
    ).toMatch(/pickup code/);
    expect(pickupProofProblem(null, { code: '0000' })).toMatch(/wrong/);
  });

  it('keeps only sane location snapshots', () => {
    expect(cleanGeo({ lat: 24.8607, lng: 67.0011 })).toEqual({
      lat: 24.8607,
      lng: 67.0011,
    });
    expect(cleanGeo({ lat: 200, lng: 1 })).toEqual({ lat: null, lng: null });
    expect(cleanGeo({})).toEqual({ lat: null, lng: null });
  });

  it('works out the cash to collect like the courier booking', () => {
    const so = { codAmount: 900, subtotal: 800 };
    expect(
      codDueFor(
        {
          paymentType: 'cash_on_delivery',
          isPaid: false,
          totalAmount: 1200,
          sellerOrders: [so],
        },
        so,
      ),
    ).toBe(1200);
    expect(
      codDueFor(
        {
          paymentType: 'cash_on_delivery',
          isPaid: false,
          totalAmount: 2000,
          sellerOrders: [so, {}],
        },
        so,
      ),
    ).toBe(900);
    expect(
      codDueFor(
        {
          paymentType: 'stripe',
          isPaid: true,
          totalAmount: 1200,
          sellerOrders: [so],
        },
        so,
      ),
    ).toBe(0);
    expect(
      codDueFor(
        {
          paymentType: 'cash_on_delivery',
          isPaid: false,
          totalAmount: 1200,
          sellerOrders: [so],
        },
        { ...so, isPaid: true },
      ),
    ).toBe(0);
    expect(codMatches(1200, 1200.4)).toBe(true);
    expect(codMatches(1200, 1100)).toBe(false);
  });

  it("shows the buyer the rider's first name only", () => {
    expect(buyerTrackingText('picked_up', 'Ali Raza Khan', null)).toBe(
      'Picked up from the seller by Edudeen rider Ali',
    );
    expect(
      buyerTrackingText('en_route_to_buyer', 'Ali Raza', null),
    ).not.toMatch(/Raza/);
    expect(buyerTrackingText('accepted', 'Ali', null)).toBeNull();
  });

  it('suggests same-city available riders with the fewest jobs first', () => {
    const riders = [
      {
        adminId: 'a',
        name: 'Asad',
        city: 'Lahore',
        availability: 'available' as const,
        active: true,
      },
      {
        adminId: 'b',
        name: 'Bilal',
        city: 'Karachi',
        availability: 'busy' as const,
        active: true,
      },
      {
        adminId: 'c',
        name: 'Chand',
        city: 'karachi ',
        availability: 'available' as const,
        active: true,
      },
      {
        adminId: 'd',
        name: 'Danish',
        city: 'Karachi',
        availability: 'available' as const,
        active: false,
      },
      {
        adminId: 'e',
        name: 'Ehsan',
        city: 'Karachi',
        availability: 'available' as const,
        active: true,
      },
    ];
    const out = suggestRiders(
      riders,
      new Map([
        ['c', 3],
        ['e', 1],
      ]),
      'Karachi',
    );
    expect(out.map((r) => r.adminId)).toEqual(['e', 'c', 'b', 'a']);
    expect(out[0]).toMatchObject({ sameCity: true, openJobs: 1 });
  });

  it('keeps the wallet balance and daily summary', () => {
    const entries = [
      {
        type: 'cod_collected' as const,
        amount: 1500,
        status: 'posted' as const,
        createdAt: '2026-11-29T05:00:00Z',
      },
      {
        type: 'cod_collected' as const,
        amount: 500,
        status: 'posted' as const,
        createdAt: '2026-11-29T06:00:00Z',
      },
      {
        type: 'seller_payment' as const,
        amount: 300,
        status: 'posted' as const,
        createdAt: '2026-11-29T07:00:00Z',
      },
      {
        type: 'handover' as const,
        amount: 1000,
        status: 'posted' as const,
        createdAt: '2026-11-29T12:00:00Z',
      },
      {
        type: 'handover' as const,
        amount: 400,
        status: 'pending' as const,
        createdAt: '2026-11-29T13:00:00Z',
      },
      {
        type: 'handover' as const,
        amount: 999,
        status: 'rejected' as const,
        createdAt: '2026-11-29T13:00:00Z',
      },
      {
        type: 'adjustment' as const,
        amount: 50,
        direction: 'out' as const,
        status: 'posted' as const,
        createdAt: '2026-11-28T10:00:00Z',
      },
    ];
    expect(walletBalance(entries)).toEqual({
      balance: 650,
      pendingHandover: 400,
    });
    const days = dailySummary(entries);
    expect(days[0]).toMatchObject({
      day: '2026-11-29',
      collected: 2000,
      paidToSellers: 300,
      handedOver: 1000,
      net: 700,
    });
    expect(days[1]).toMatchObject({
      day: '2026-11-28',
      adjustments: -50,
      net: -50,
    });
  });

  it('posts balanced journals for every wallet movement', () => {
    const ctx = {
      riderId: 'r1',
      riderName: 'Ali',
      fxRate: 1,
      baseCurrency: 'PKR',
      customer: { id: 'u1' },
      store: { id: 's1', name: 'Darul' },
      bankAccount: '1010',
      contraAccount: null,
    };
    const sum = (lines: any[], side: 'debit' | 'credit') =>
      lines.reduce((s, l) => s + (l[side] ?? 0), 0);
    for (const e of [
      {
        type: 'cod_collected' as const,
        amount: 1500,
        status: 'posted' as const,
      },
      {
        type: 'seller_payment' as const,
        amount: 300,
        status: 'posted' as const,
      },
      { type: 'handover' as const, amount: 1000, status: 'posted' as const },
      {
        type: 'adjustment' as const,
        amount: 50,
        direction: 'out' as const,
        status: 'posted' as const,
      },
      {
        type: 'adjustment' as const,
        amount: 20,
        direction: 'in' as const,
        status: 'posted' as const,
      },
    ]) {
      const lines = walletPostingLines(e, ctx);
      expect(lines).toHaveLength(2);
      expect(sum(lines, 'debit')).toBe(sum(lines, 'credit'));
      expect(lines.some((l: any) => l.accountCode === '1130')).toBe(true);
    }
    const cod = walletPostingLines(
      { type: 'cod_collected', amount: 1500, status: 'posted' },
      ctx,
    ) as any[];
    expect(cod[0]).toMatchObject({
      accountCode: '1130',
      debit: 1500,
      party: { type: 'employee', id: 'r1' },
    });
    expect(cod[1]).toMatchObject({
      accountCode: '1110',
      credit: 1500,
      party: { type: 'customer', id: 'u1' },
    });
    const ho = walletPostingLines(
      { type: 'handover', amount: 1000, status: 'posted' },
      { ...ctx, bankAccount: '1020' },
    ) as any[];
    expect(ho[0]).toMatchObject({ accountCode: '1020', debit: 1000 });
    const usd = walletPostingLines(
      { type: 'cod_collected', amount: 10, currency: 'USD', status: 'posted' },
      { ...ctx, fxRate: 280 },
    ) as any[];
    expect(usd[0]).toMatchObject({
      debit: 2800,
      amountOriginal: 10,
      currency: 'USD',
      fxRate: 280,
    });
  });

  it('gives riders only the rider app', () => {
    const tpl = ROLE_TEMPLATES.find((t) => t.slug === 'rider');
    expect(tpl?.permissions).toEqual(['rider.app']);
    expect(permissionForRequest('GET', '/api/admin/rider/jobs')).toBe(
      'rider.app',
    );
    expect(
      permissionForRequest('POST', '/api/admin/rider/jobs/abc/pickup'),
    ).toBe('rider.app');
    expect(permissionForRequest('GET', '/api/admin/riders')).toBeNull(); // the controller checks
    expect(() =>
      dispatchScope({
        staffPermissions: new Set(['rider.app']),
        user: { userId: 'r1' },
      }),
    ).toThrow(ForbiddenException);
  });
});

// ── Service (in-memory models) ───────────────────────────────────────────────
const RIDER = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const OTHER = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const JOB = 'cccccccccccccccccccccccc';
const ORDER = 'dddddddddddddddddddddddd';
const STORE = 'eeeeeeeeeeeeeeeeeeeeeeee';
const SO = 'ffffffffffffffffffffffff';

const chain = (v: any) => {
  const c: any = {
    lean: async () => v,
    select: () => c,
    sort: () => c,
    limit: () => c,
    skip: () => c,
  };
  return c;
};
const matches = (doc: any, f: any) =>
  Object.entries(f).every(([k, v]: [string, any]) => {
    const d = doc[k];
    if (v && typeof v === 'object' && !(v instanceof Date) && '$in' in v)
      return v.$in.includes(d);
    if (v instanceof Date)
      return d instanceof Date && d.getTime() === v.getTime();
    return String(d ?? null) === String(v ?? null);
  });
function apply(doc: any, u: any) {
  Object.assign(doc, u.$set ?? {});
  for (const [k, v] of Object.entries(u.$push ?? {}))
    doc[k] = [...(doc[k] ?? []), v];
  doc.updatedAt = new Date(doc.updatedAt.getTime() + 1);
}

function build(
  opts: { job?: any; order?: any; perms?: Set<string> | null } = {},
) {
  const jobs: any[] = [
    {
      _id: JOB,
      orderId: ORDER,
      sellerOrderId: SO,
      storeId: STORE,
      sellerId: 'seller1',
      orderNumber: '1001',
      status: 'ready',
      fulfillmentMode: 'platform',
      buyerCity: 'Karachi',
      currency: 'PKR',
      itemCount: 1,
      updatedAt: new Date(1000),
      history: [],
      riderSteps: [],
      ...opts.job,
    },
  ];
  const jobModel: any = {
    db: {
      collection: () => ({
        findOne: async () => null,
        find: () => ({ toArray: async () => [] }),
      }),
    },
    findOne: jest.fn((f: any) =>
      chain(jobs.find((j) => matches(j, f)) ?? null),
    ),
    find: jest.fn(() => chain(jobs)),
    findOneAndUpdate: jest.fn((f: any, u: any) => {
      const j = jobs.find((x) => matches(x, f));
      if (j) apply(j, u);
      return chain(j ? { ...j } : null);
    }),
    updateOne: jest.fn(async (f: any, u: any) => {
      const j = jobs.find((x) => matches(x, f));
      if (j) apply(j, u);
      return { modifiedCount: j ? 1 : 0 };
    }),
    aggregate: jest.fn(async () => []),
  };
  const profiles: any[] = [
    {
      adminId: RIDER,
      name: 'Ali Raza',
      phone: '0300 1234567',
      vehicleType: 'bike',
      vehicleNumber: 'KHI-123',
      city: 'Karachi',
      availability: 'available',
      active: true,
    },
  ];
  const profileModel: any = {
    findOne: jest.fn((f: any) =>
      chain(profiles.find((p) => matches(p, f)) ?? null),
    ),
    find: jest.fn(() => chain(profiles)),
    updateOne: jest.fn(async () => ({ modifiedCount: 1 })),
    exists: jest.fn(async () => null),
  };
  const entries: any[] = [];
  const walletModel: any = {
    create: jest.fn(async (doc: any) => {
      if (doc.key && entries.some((e) => e.key === doc.key))
        throw Object.assign(new Error('dup'), { code: 11000 });
      const e = {
        _id: String(entries.length + 1).padStart(24, '0'),
        createdAt: new Date(),
        ...doc,
      };
      entries.push(e);
      return { toObject: () => e };
    }),
    findById: jest.fn((id: string) =>
      chain(entries.find((e) => e._id === id) ?? null),
    ),
    find: jest.fn(() => chain(entries)),
    updateOne: jest.fn(async (f: any, u: any) => {
      const e = entries.find((x) => x._id === f._id);
      if (e) Object.assign(e, u.$set);
      return { modifiedCount: e ? 1 : 0 };
    }),
    findOneAndUpdate: jest.fn((f: any, u: any) => {
      const e = entries.find(
        (x) => x._id === f._id && (!f.status || x.status === f.status),
      );
      if (e) Object.assign(e, u.$set);
      return chain(e ?? null);
    }),
    aggregate: jest.fn(async () => [
      {
        _id: RIDER,
        balance: entries
          .filter((e) => e.status === 'posted')
          .reduce(
            (s, e) => s + (e.type === 'cod_collected' ? e.amount : -e.amount),
            0,
          ),
        pendingHandover: 0,
      },
    ]),
  };
  const order = opts.order ?? {
    _id: ORDER,
    orderNumber: '1001',
    userId: 'buyer1',
    paymentType: 'cash_on_delivery',
    isPaid: false,
    totalAmount: 1500,
    currency: 'PKR',
    sellerOrders: [{ _id: SO, status: 'processing', codAmount: 1500 }],
    shippingAddress: { recipientName: 'Sara', city: 'Karachi' },
  };
  const db: any = {
    repositories: {
      orderModel: {
        findById: jest.fn(() => chain(order)),
        find: jest.fn(() => chain([order])),
        updateOne: jest.fn(async () => ({ modifiedCount: 1 })),
      },
      storeModel: {
        findById: jest.fn(() => chain({ _id: STORE, name: 'Darul' })),
        find: jest.fn(() =>
          chain([
            { _id: STORE, name: 'Darul', phone: '021', sellerId: 'seller1' },
          ]),
        ),
      },
      sellerModel: {
        findById: jest.fn(() => chain(null)),
        find: jest.fn(() => chain([])),
      },
      adminModel: {
        find: jest.fn(() => chain([{ _id: 'owner1' }])),
        findOne: jest.fn(() => chain(null)),
      },
    },
  };
  const orders: any = {
    updateSellerOrderStatus: jest.fn(async (_s: string, body: any) => {
      order.sellerOrders[0].status = body.status;
      return {};
    }),
    markPaid: jest.fn(async () => ({})),
  };
  const couriers: any = {
    createShipment: jest.fn(async () => ({
      data: { courier: 'tcs', carrier: 'TCS', trackingNumber: 'TCS123' },
    })),
  };
  const orderActions: any = { failedDelivery: jest.fn(async () => ({})) };
  const ledger: any = {
    postJournal: jest.fn(async () => ({ entry: { _id: 'je1' } })),
  };
  const notify = jest.fn(async () => undefined);
  const svc = new RidersService(
    db,
    jobModel,
    profileModel,
    walletModel,
    { listRoles: jest.fn(), invite: jest.fn() } as any,
    orders,
    couriers,
    orderActions,
    ledger,
    { notify } as any,
    { log: jest.fn(async () => true) } as any,
    undefined,
  );
  const admin = {
    id: 'owner1',
    isOwner: opts.perms === undefined,
    perms: opts.perms ?? null,
  };
  return {
    svc,
    jobs,
    entries,
    order,
    orders,
    couriers,
    orderActions,
    ledger,
    notify,
    admin,
  };
}

describe('RidersService', () => {
  it('assigns a rider with a pickup code and the COD due, and alerts the rider urgently', async () => {
    const t = build();
    const view = await t.svc.assign(t.admin, t.jobs[0], {
      method: 'rider',
      riderId: RIDER,
    });
    expect(view).toMatchObject({
      pickupMethod: 'rider',
      riderId: RIDER,
      riderStatus: 'assigned',
      codDue: 1500,
    });
    expect(view.pickupCode).toMatch(/^\d{4}$/);
    expect(t.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        recipientId: RIDER,
        data: expect.objectContaining({ urgent: '1', link: '/rider' }),
      }),
    );
  });

  it('refuses a pickup before the seller accepted, and a courier swap after a booking', async () => {
    const t = build({ job: { status: 'new' } });
    await expect(
      t.svc.assign(t.admin, t.jobs[0], { method: 'rider', riderId: RIDER }),
    ).rejects.toThrow(BadRequestException);
    const c = build({
      job: {
        pickupMethod: 'courier',
        courier: { courier: 'tcs', trackingNumber: 'T1' },
      },
    });
    await expect(
      c.svc.assign(c.admin, c.jobs[0], { method: 'rider', riderId: RIDER }),
    ).rejects.toThrow(/courier is already booked/);
  });

  it("books a courier through the courier service on the seller's behalf", async () => {
    const t = build();
    const view = await t.svc.assign(t.admin, t.jobs[0], {
      method: 'courier',
      courier: 'tcs',
    });
    expect(t.couriers.createShipment).toHaveBeenCalledWith(
      'seller1',
      expect.objectContaining({
        orderId: ORDER,
        storeId: STORE,
        courier: 'tcs',
      }),
    );
    expect(view).toMatchObject({
      pickupMethod: 'courier',
      courier: expect.objectContaining({ trackingNumber: 'TCS123' }),
    });
  });

  it('only the assigned rider can work a job, and a decline returns it to the board', async () => {
    const t = build({
      job: {
        pickupMethod: 'rider',
        riderId: RIDER,
        riderName: 'Ali Raza',
        riderStatus: 'assigned',
        pickupCode: '1234',
      },
    });
    await expect(t.svc.step(OTHER, JOB, 'accept', {}, {})).rejects.toThrow(
      NotFoundException,
    );
    await expect(
      t.svc.step(RIDER, JOB, 'decline', { reason: '' }, {}),
    ).rejects.toThrow(/reason/);
    await t.svc.step(RIDER, JOB, 'decline', { reason: 'Bike broke down' }, {});
    expect(t.jobs[0]).toMatchObject({
      riderId: null,
      riderStatus: null,
      pickupMethod: null,
    });
    expect(t.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        recipientId: 'owner1',
        title: expect.stringMatching(/declined/),
      }),
    );
  });

  it('picks up with the code, ships the package and never shows the code to the rider', async () => {
    const t = build({
      job: {
        pickupMethod: 'rider',
        riderId: RIDER,
        riderName: 'Ali Raza',
        riderStatus: 'arrived_at_seller',
        pickupCode: '1234',
        codDue: 1500,
      },
    });
    await expect(
      t.svc.step(RIDER, JOB, 'pickup', { code: '9999' }, {}),
    ).rejects.toThrow(/wrong/);
    expect(t.orders.updateSellerOrderStatus).not.toHaveBeenCalled();
    const v: any = await t.svc.step(
      RIDER,
      JOB,
      'pickup',
      { code: '1234', lat: 24.86, lng: 67 },
      {},
    );
    expect(v.pickupCode).toBeUndefined();
    expect(v.riderStatus).toBe('picked_up');
    expect(t.jobs[0].status).toBe('picked_up');
    expect(t.orders.updateSellerOrderStatus).toHaveBeenCalledWith(
      RIDER,
      expect.objectContaining({
        status: 'shipped',
        tracking: { carrier: 'Edudeen rider', trackingNumber: 'ER-1001-FFFF' },
      }),
      undefined,
      undefined,
      'admin',
    );
    expect(t.jobs[0].riderSteps.at(-1)).toMatchObject({
      status: 'picked_up',
      lat: 24.86,
      lng: 67,
    });
  });

  it('delivers a COD parcel: wallet entry with its journal, then marks the order paid', async () => {
    const t = build({
      job: {
        pickupMethod: 'rider',
        riderId: RIDER,
        riderName: 'Ali Raza',
        riderStatus: 'en_route_to_buyer',
        pickupCode: '1234',
        codDue: 1500,
        status: 'picked_up',
      },
    });
    t.order.sellerOrders[0].status = 'shipped';
    await expect(
      t.svc.step(RIDER, JOB, 'deliver', { recipientName: 'Sara' }, {}),
    ).rejects.toThrow(/cash you collected/);
    await t.svc.step(
      RIDER,
      JOB,
      'deliver',
      { recipientName: 'Sara', codCollected: 1500 },
      {},
    );
    expect(t.orders.updateSellerOrderStatus).toHaveBeenCalledWith(
      RIDER,
      expect.objectContaining({ status: 'delivered' }),
      undefined,
      undefined,
      'admin',
    );
    expect(t.entries).toHaveLength(1);
    expect(t.entries[0]).toMatchObject({
      type: 'cod_collected',
      amount: 1500,
      key: `cod:${JOB}`,
      status: 'posted',
      journalId: 'je1',
    });
    expect(t.ledger.postJournal).toHaveBeenCalledWith(
      expect.objectContaining({
        source: expect.objectContaining({ type: 'rider_cod' }),
      }),
    );
    expect(t.orders.markPaid).toHaveBeenCalledWith(
      ORDER,
      { userId: RIDER, role: 'admin' },
      STORE,
    );
  });

  it('alerts the team instead of marking paid when the cash is short', async () => {
    const t = build({
      job: {
        pickupMethod: 'rider',
        riderId: RIDER,
        riderName: 'Ali',
        riderStatus: 'en_route_to_buyer',
        codDue: 1500,
        status: 'picked_up',
      },
    });
    t.order.sellerOrders[0].status = 'shipped';
    await t.svc.step(
      RIDER,
      JOB,
      'deliver',
      { recipientName: 'Sara', codCollected: 1000 },
      {},
    );
    expect(t.orders.markPaid).not.toHaveBeenCalled();
    expect(t.notify).toHaveBeenCalledWith(
      expect.objectContaining({ title: expect.stringMatching(/Cash short/) }),
    );
  });

  it('records a failed delivery through the admin failed-delivery action', async () => {
    const t = build({
      job: {
        pickupMethod: 'rider',
        riderId: RIDER,
        riderName: 'Ali',
        riderStatus: 'en_route_to_buyer',
        status: 'picked_up',
      },
    });
    await t.svc.step(RIDER, JOB, 'fail', { reason: 'Buyer not home' }, {});
    expect(t.orderActions.failedDelivery).toHaveBeenCalledWith(
      ORDER,
      expect.objectContaining({ id: RIDER }),
      expect.objectContaining({ sellerOrderId: SO, reason: 'Buyer not home' }),
    );
    expect(t.jobs[0].riderStatus).toBe('failed_delivery');
  });

  it('needs someone else to approve a handover, then posts it', async () => {
    const staff = build({
      perms: new Set(['riders.manage', 'accounting.approve']),
    });
    staff.admin.id = 'staff1';
    staff.entries.push({
      _id: 'w9',
      riderId: RIDER,
      type: 'cod_collected',
      amount: 1500,
      status: 'posted',
    });
    const e = await staff.svc.prepareHandover(staff.admin, {
      riderId: RIDER,
      amount: 1000,
      account: '1010',
    });
    expect(e.status).toBe('pending');
    await expect(staff.svc.decide(staff.admin, e.id, true)).rejects.toThrow(
      ForbiddenException,
    );
    const approver = {
      id: 'acct1',
      isOwner: false,
      perms: new Set(['accounting.approve']),
    };
    const done = await staff.svc.decide(approver, e.id, true);
    expect(done.status).toBe('posted');
    expect(staff.ledger.postJournal).toHaveBeenCalledWith(
      expect.objectContaining({
        source: expect.objectContaining({ type: 'rider_handover' }),
      }),
    );
    await expect(
      staff.svc.prepareHandover(staff.admin, { riderId: RIDER, amount: 5000 }),
    ).rejects.toThrow(/holds/);
  });

  it('keeps rider management behind riders.manage', async () => {
    const t = build({ perms: new Set(['rider.app']) });
    await expect(
      t.svc.createRider(t.admin, {
        name: 'X',
        phone: '03001234567',
        email: 'x@example.com',
      }),
    ).rejects.toThrow(ForbiddenException);
    await expect(
      t.svc.prepareHandover(t.admin, { riderId: RIDER, amount: 1 }),
    ).rejects.toThrow(ForbiddenException);
  });
});
