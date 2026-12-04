/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/require-await -- in-memory fakes */
/**
 * Dispatch Phase 3 — paying the seller at pickup, end to end on in-memory fakes: the real FinanceService (wallet
 * offset inside recordSale / after it, reversal, recovery) and the real PickupSettlementsService (plan, credit limit,
 * rider cash, payments, approvals, aging). Proves the package is paid once: through the settlement OR the wallet.
 */
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { Types } from 'mongoose';
import { FinanceService } from '../finance/finance.service';
import { postSellerTx } from '../accounting/posting/posting.rules';
import { PickupSettlementsService } from './pickup-settlements.service';
import type { RiderActor } from './riders.service';

const get = (o: any, path: string) =>
  path
    .split('.')
    .reduce(
      (v, k) =>
        v == null
          ? undefined
          : Array.isArray(v) && isNaN(Number(k))
            ? v.map((x) => x?.[k])
            : v[k],
      o,
    );
const eq = (a: any, b: any) => {
  if (Array.isArray(a) && !Array.isArray(b)) return a.some((x) => eq(x, b));
  if (a instanceof Date || b instanceof Date)
    return new Date(a).getTime() === new Date(b).getTime();
  return String(a ?? null) === String(b ?? null) && (a == null) === (b == null);
};

function matches(doc: any, filter: any): boolean {
  return Object.entries(filter ?? {}).every(([k, cond]) => {
    if (k === '$or') return (cond as any[]).some((f) => matches(doc, f));
    const v = get(doc, k);
    if (
      cond &&
      typeof cond === 'object' &&
      !(cond instanceof Date) &&
      !(cond instanceof Types.ObjectId) &&
      Object.keys(cond).some((x) => x.startsWith('$'))
    ) {
      return Object.entries(cond).every(([op, arg]: [string, any]) => {
        switch (op) {
          case '$ne':
            return !eq(v, arg);
          case '$in':
            return (arg as any[]).some((x) => eq(v, x));
          case '$nin':
            return !(arg as any[]).some((x) => eq(v, x));
          case '$lt':
            return v != null && new Date(v).getTime() < new Date(arg).getTime();
          case '$gt':
            return v != null && new Date(v).getTime() > new Date(arg).getTime();
          case '$lte':
            return (
              v != null && new Date(v).getTime() <= new Date(arg).getTime()
            );
          case '$gte':
            return (
              v != null && new Date(v).getTime() >= new Date(arg).getTime()
            );
          case '$exists':
            return (v !== undefined) === !!arg;
          case '$type':
            return arg === 'string' ? typeof v === 'string' : true;
          default:
            throw new Error(`fake: ${op}`);
        }
      });
    }
    return eq(v, cond);
  });
}

function apply(doc: any, update: any, inserting: boolean) {
  const set = (path: string, val: any) => {
    const keys = path.split('.');
    let o = doc;
    for (const k of keys.slice(0, -1)) o = o[k] ??= {};
    o[keys[keys.length - 1]] = val;
  };
  for (const [k, v] of Object.entries(update.$set ?? {})) set(k, v);
  if (inserting)
    for (const [k, v] of Object.entries(update.$setOnInsert ?? {})) set(k, v);
  for (const [k, v] of Object.entries(update.$inc ?? {}))
    set(k, (Number(get(doc, k)) || 0) + Number(v));
  for (const [k, v] of Object.entries<any>(update.$push ?? {})) {
    const arr = [...(get(doc, k) ?? [])];
    if (v && typeof v === 'object' && '$each' in v) {
      arr.push(...v.$each);
      set(k, v.$slice ? arr.slice(v.$slice) : arr);
    } else set(k, [...arr, v]);
  }
  doc.updatedAt = new Date();
}

const clone = (d: any): any => {
  if (
    d == null ||
    typeof d !== 'object' ||
    d instanceof Date ||
    d instanceof Types.ObjectId
  )
    return d;
  if (Array.isArray(d)) return d.map(clone);
  return Object.fromEntries(Object.entries(d).map(([k, v]) => [k, clone(v)]));
};

class FakeModel {
  docs: any[] = [];
  constructor(public defaults: Record<string, unknown> = {}) {}

  private q(result: () => any) {
    let sortSpec: any = null;
    let lim = 0;
    const chain: any = {
      select: () => chain,
      session: () => chain,
      lean: () => chain,
      sort: (s: any) => ((sortSpec = s), chain),
      limit: (n: number) => ((lim = n), chain),
      then: (res: any, rej: any) => {
        try {
          let r = result();
          if (Array.isArray(r)) {
            if (sortSpec) {
              const [[k, dir]] = Object.entries<number>(sortSpec);
              r = [...r].sort((a, b) =>
                get(a, k) > get(b, k) ? dir : get(a, k) < get(b, k) ? -dir : 0,
              );
            }
            if (lim) r = r.slice(0, lim);
          }
          return Promise.resolve(clone(r)).then(res, rej);
        } catch (e) {
          return Promise.reject(e as Error).then(res, rej);
        }
      },
      toArray: () => chain.then((x: any) => x),
    };
    return chain;
  }

  find = (f: any = {}) => this.q(() => this.docs.filter((d) => matches(d, f)));
  findOne = (f: any = {}) =>
    this.q(() => this.docs.find((d) => matches(d, f)) ?? null);
  findById = (id: any) => this.findOne({ _id: id });
  exists = (f: any) =>
    this.q(() => (this.docs.some((d) => matches(d, f)) ? { _id: 'x' } : null));
  countDocuments = async (f: any) =>
    this.docs.filter((d) => matches(d, f)).length;

  insert(doc: any) {
    const d = {
      _id: new Types.ObjectId(),
      createdAt: new Date(),
      updatedAt: new Date(),
      ...clone(this.defaults),
      ...clone(doc),
    };
    this.docs.push(d);
    return d;
  }
  create = async (doc: any) => {
    if (doc.key && this.docs.some((d) => d.key === doc.key))
      throw Object.assign(new Error('dup'), { code: 11000 });
    const d = this.insert(doc);
    return { ...clone(d), toObject: () => clone(d) };
  };
  findOneAndUpdate = (f: any, u: any, o: any = {}) =>
    this.q(() => {
      let d = this.docs.find((x) => matches(x, f));
      let inserting = false;
      if (!d) {
        if (!o.upsert) return null;
        const base: any = {};
        for (const [k, v] of Object.entries(f))
          if (typeof v !== 'object' || v instanceof Types.ObjectId) base[k] = v;
        d = this.insert(base);
        inserting = true;
      }
      const before = clone(d);
      apply(d, u, inserting);
      return o.new || o.returnDocument === 'after' ? d : before;
    });
  updateOne = async (f: any, u: any, o: any = {}) => {
    const d = this.docs.find((x) => matches(x, f));
    if (!d) {
      if (o.upsert) {
        const n = this.insert({ ...f });
        apply(n, u, true);
        return { modifiedCount: 0, upsertedCount: 1, matchedCount: 0 };
      }
      return { modifiedCount: 0, matchedCount: 0 };
    }
    apply(d, u, false);
    return { modifiedCount: 1, matchedCount: 1 };
  };
}

// ── Harness ─────────────────────────────────────────────────────────────────

const STORE = new Types.ObjectId().toString();
const SELLER = 'seller-1';
const OWNER: RiderActor = { id: 'owner', isOwner: true, perms: null };
const staff = (id: string, ...perms: string[]): RiderActor => ({
  id,
  isOwner: false,
  perms: new Set(perms),
});
const DISPATCHER = staff('disp', 'dispatch.view', 'dispatch.manage');
const VIEWER = staff('view', 'dispatch.view');
const ACCOUNTANT = staff('acct', 'accounting.view', 'accounting.prepare');
const APPROVER = staff('appr', 'accounting.view', 'accounting.approve');

function setup(
  opts: {
    mouRate?: number;
    paymentType?: string;
    settledViaConnect?: boolean;
  } = {},
) {
  const settlements = new FakeModel({
    status: 'planned',
    paidAmount: 0,
    finalShare: null,
    payments: [],
    history: [],
    offsetApplied: false,
    creditOverride: null,
    pickedUpAt: null,
    dueAt: null,
  });
  const payments = new FakeModel({
    status: 'pending',
    allocations: [],
    settlementId: null,
    key: null,
  });
  const terms = new FakeModel({
    defaultMethod: 'wallet',
    creditLimit: null,
    termsDays: 15,
    history: [],
  });
  const jobs = new FakeModel({ sellerPayment: null });
  const settings = new FakeModel({});
  const txs = new FakeModel({});
  const orders = new FakeModel({});
  const stores = new FakeModel({});
  const rates = new FakeModel({});
  stores.insert({
    _id: new Types.ObjectId(STORE),
    name: 'Noor Books',
    sellerId: SELLER,
    managementType: 'managed',
    mou: { commissionRate: opts.mouRate ?? 0.15 },
    baseCurrency: 'PKR',
  });
  rates.insert({
    currency: 'USD',
    isRejected: false,
    effectiveFrom: new Date('2020-01-01'),
    ratePerUSD: 1,
  });
  rates.insert({
    currency: 'PKR',
    isRejected: false,
    effectiveFrom: new Date('2020-01-01'),
    ratePerUSD: 280,
  });

  const balance: any = {
    storeId: STORE,
    sellerId: SELLER,
    currency: 'PKR',
    availableBalance: 0,
    pendingBalance: 0,
    totalRevenue: 0,
    totalFees: 0,
    totalRefunds: 0,
    totalPayouts: 0,
    isFlaggedForReview: false,
    save: jest.fn(async () => balance),
  };
  const TxModel: any = function (this: any, doc: any) {
    const d: any = { _id: new Types.ObjectId(), ...doc };
    d.save = async () => {
      txs.insert(d);
      return d;
    };
    return d;
  };
  for (const k of [
    'find',
    'findOne',
    'exists',
    'updateOne',
    'findOneAndUpdate',
    'countDocuments',
  ] as const)
    TxModel[k] = (txs as any)[k];
  const db: any = {
    repositories: {
      sellerBalanceModel: { findOne: jest.fn(async () => balance) },
      transactionModel: TxModel,
      storeModel: stores,
      orderModel: orders,
      exchangeRateModel: rates,
      campaignModel: { findByIdAndUpdate: jest.fn() },
    },
  };
  const connection: any = {
    transaction: async (fn: any) => fn({}),
    collection: (name: string) =>
      name === 'pickup_settlements' ? settlements : null,
  };
  const commission: any = {
    resolveRate: jest.fn(async () => ({ rate: 0.1, source: 'test' })),
  };
  const adminConfig: any = {};
  const finance = new FinanceService(
    db,
    { log: jest.fn() } as any,
    commission,
    adminConfig,
    { notify: jest.fn() } as any,
    connection,
  );
  jest
    .spyOn((finance as any).logger, 'warn')
    .mockImplementation(() => undefined);
  const ledger: any = {
    postJournal: jest.fn(async (input: any) => ({
      entry: { _id: `j-${input.source.id}` },
      duplicate: false,
    })),
  };
  const riders: any = {
    recordSellerCash: jest.fn(async () => ({
      entryId: 'we1',
      journalId: 'jr1',
      riderBalance: 200,
    })),
  };
  const activity: any = { log: jest.fn(async () => undefined) };
  const svc = new PickupSettlementsService(
    db,
    jobs as any,
    settings as any,
    settlements as any,
    payments as any,
    terms as any,
    finance,
    ledger,
    riders,
    activity,
  );

  const newOrder = (subtotal = 1000) => {
    const orderId = new Types.ObjectId();
    const soId = new Types.ObjectId();
    orders.insert({
      _id: orderId,
      orderNumber: `N${orders.docs.length + 1}`,
      currency: 'PKR',
      paymentType: opts.paymentType ?? 'cash_on_delivery',
      fxSnapshots: [],
      sellerOrders: [
        {
          _id: soId,
          storeId: STORE,
          status: 'processing',
          settlementAmount: subtotal,
          settlementCurrency: 'PKR',
          subtotal,
          fulfillmentType: 'physical',
          items: [],
          settledViaConnect: !!opts.settledViaConnect,
        },
      ],
    });
    const job = jobs.insert({
      orderId: String(orderId),
      sellerOrderId: String(soId),
      orderNumber: `N${orders.docs.length}`,
      storeId: STORE,
      sellerId: SELLER,
      status: 'ready',
      pickupMethod: null,
      riderId: null,
      riderName: 'Ali',
    });
    return {
      orderId: String(orderId),
      soId: String(soId),
      job,
      jobId: String(job._id),
    };
  };
  /** Assign the way the controller does: plan (validated) → assignment → apply. */
  const assign = async (
    actor: RiderActor,
    job: any,
    body: any,
    pickup: 'rider' | 'courier' = 'rider',
  ) => {
    const fresh = await jobs.findById(job._id);
    const plan = await svc.planForAssign(actor, fresh, body, pickup);
    await jobs.updateOne(
      { _id: job._id },
      {
        $set:
          pickup === 'rider'
            ? { pickupMethod: 'rider', riderId: 'rider-1', status: 'assigned' }
            : { pickupMethod: 'courier' },
      },
    );
    return svc.applyPlan(actor, String(job._id), plan);
  };
  const pickUp = async (jobId: string, body: any = {}) => {
    const cash = await svc.beforeRiderPickup('rider-1', jobId, body);
    await jobs.updateOne(
      { _id: jobId },
      { $set: { status: 'picked_up', pickedUpAt: new Date() } },
    );
    await svc.afterRiderPickup('rider-1', jobId, cash);
  };
  const credit = (orderId: string, amount = 1000) =>
    finance.recordSale(
      STORE,
      SELLER,
      orderId,
      amount,
      'Sale',
      0,
      null,
      'PKR',
      'cash_on_delivery',
      'platform',
    );
  const settlementOf = (jobId: string) =>
    settlements.docs.find((s) => s.jobId === jobId);
  return {
    activity,
    svc,
    finance,
    balance,
    txs,
    settlements,
    payments,
    terms,
    jobs,
    settings,
    ledger,
    riders,
    orders,
    newOrder,
    assign,
    pickUp,
    credit,
    settlementOf,
  };
}

// MOU 15% on Rs 1,000 (COD, no card fee) → seller share Rs 850.

describe('Paying the seller at pickup — no double payment', () => {
  it('wallet (default): nothing changes — the sale is credited to the wallet as before', async () => {
    const h = setup();
    const { job, orderId } = h.newOrder();
    expect(await h.assign(OWNER, job, {})).toBeNull();
    await h.credit(orderId);
    expect(h.balance.pendingBalance).toBe(850);
    expect(h.settlements.docs).toHaveLength(0);
  });

  it('credit, sale credited AFTER the plan: the credit leaves the wallet in the same transaction and the sale row never clears', async () => {
    const h = setup();
    const { job, jobId, orderId } = h.newOrder();
    const view: any = await h.assign(OWNER, job, { sellerPayment: 'credit' });
    expect(view).toMatchObject({
      method: 'credit',
      status: 'planned',
      share: 850,
      commission: 150,
      commissionRate: 0.15,
    });
    await h.credit(orderId);
    expect(h.balance.pendingBalance).toBe(0);
    expect(h.balance.availableBalance).toBe(0);
    const sale = h.txs.docs.find((t) => t.type === 'sale');
    expect(sale.status).toBe('completed'); // clearing only moves 'pending' sale rows
    const adj = h.txs.docs.find(
      (t) => t.type === 'adjustment' && t.metadata?.pickupSettlement,
    );
    expect(adj.amount).toBe(-850);
    expect(h.settlementOf(jobId)).toMatchObject({
      offsetApplied: true,
      offsetAmount: 850,
      finalShare: 850,
    });
    // A second credit attempt (retry) is a no-op: recordSale is idempotent and the claim is taken.
    await h.credit(orderId);
    expect(h.txs.docs.filter((t) => t.metadata?.pickupSettlement)).toHaveLength(
      1,
    );
    expect(
      await h.finance.offsetPickupSettlement(String(h.settlementOf(jobId)._id)),
    ).toEqual({ status: 'already' });
  });

  it('sale credited BEFORE the plan (prepaid): offset from pending if not cleared, from available if cleared — once', async () => {
    const h = setup();
    const a = h.newOrder();
    await h.credit(a.orderId);
    expect(h.balance.pendingBalance).toBe(850);
    await h.assign(OWNER, a.job, { sellerPayment: 'bank_transfer' });
    expect(h.balance.pendingBalance).toBe(0);
    expect(
      h.txs.docs.find((t) => t.type === 'sale' && t.referenceId === a.orderId)
        .status,
    ).toBe('completed');

    const b = h.newOrder();
    await h.credit(b.orderId);
    // Simulate clearing: pending → available and the sale row completed.
    h.balance.pendingBalance -= 850;
    h.balance.availableBalance += 850;
    await h.txs.updateOne(
      { type: 'sale', referenceId: b.orderId },
      { $set: { status: 'completed' } },
    );
    await h.assign(OWNER, b.job, { sellerPayment: 'credit' });
    expect(h.balance.availableBalance).toBe(0);
    expect(
      h.txs.docs.find(
        (t) => t.metadata?.settlementId === String(h.settlementOf(b.jobId)._id),
      ).metadata.bucket,
    ).toBe('available');
    // Re-assigning with the same method never offsets again.
    await h.assign(
      OWNER,
      h.jobs.docs.find((j) => String(j._id) === b.jobId),
      { sellerPayment: 'credit' },
    );
    expect(
      h.txs.docs.filter(
        (t) => t.metadata?.pickupSettlement && !t.metadata?.reversal,
      ),
    ).toHaveLength(2);
  });

  it('switching back to the wallet before anything is paid returns the credit to the wallet once', async () => {
    const h = setup();
    const { job, jobId, orderId } = h.newOrder();
    await h.assign(OWNER, job, { sellerPayment: 'credit' });
    await h.credit(orderId);
    await h.assign(OWNER, job, { sellerPayment: 'wallet' });
    expect(h.balance.availableBalance).toBe(850);
    expect(h.settlementOf(jobId).status).toBe('void');
    expect(
      await h.finance.reversePickupOffset(
        String(h.settlementOf(jobId)._id),
        'again',
      ),
    ).toEqual({ status: 'not_applied' });
    expect(h.balance.availableBalance).toBe(850);
  });

  it('the method cannot change once the seller has been paid something', async () => {
    const h = setup();
    const { job, jobId } = h.newOrder();
    await h.assign(OWNER, job, { sellerPayment: 'credit' });
    await h.pickUp(jobId);
    await h.svc.recordPayment(OWNER, STORE, {
      method: 'bank_transfer',
      amount: 100,
      reference: 'TRX1',
      currency: 'PKR',
    });
    await expect(
      h.assign(OWNER, job, { sellerPayment: 'wallet' }),
    ).rejects.toThrow(/already been paid/);
  });

  it('the wallet-side rows post nothing to the books; the payment journal reduces Seller payables', () => {
    const r: any = postSellerTx({
      _id: 't',
      storeId: STORE,
      type: 'adjustment',
      amount: -850,
      currency: 'PKR',
      status: 'completed',
      referenceId: 'o',
      referenceType: 'order',
      metadata: { pickupSettlement: true },
      createdAt: new Date(),
    });
    expect(r.skip).toMatch(/outside the wallet/);
  });

  it('Stripe Connect packages (already paid to the seller) can only stay on the wallet', async () => {
    const h = setup({ settledViaConnect: true });
    const { job } = h.newOrder();
    await expect(
      h.assign(OWNER, job, { sellerPayment: 'credit' }),
    ).rejects.toThrow(/Stripe account/);
    expect(await h.assign(OWNER, job, {})).toBeNull();
  });
});

describe('Credit limit and override', () => {
  it('blocks credit over the limit without a reason; a dispatch manager may override with a reason (kept)', async () => {
    const h = setup();
    await h.svc.saveTerms(OWNER, STORE, {
      defaultMethod: 'credit',
      creditLimit: 1000,
      termsDays: 15,
    });
    const a = h.newOrder();
    await h.assign(DISPATCHER, a.job, {}); // default method → credit, 850 ≤ 1000
    expect(h.settlementOf(a.jobId).method).toBe('credit');
    const b = h.newOrder();
    const err: any = await h.assign(DISPATCHER, b.job, {}).catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.getResponse()).toMatchObject({
      code: 'CREDIT_LIMIT',
      overBy: 700,
      outstanding: 850,
      limit: 1000,
    });
    expect(h.settlementOf(b.jobId)).toBeUndefined(); // nothing saved, the assignment was not made
    await expect(
      h.assign(staff('ops', 'stores.operate'), b.job, {
        creditOverrideReason: 'Eid stock',
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await h.assign(DISPATCHER, b.job, { creditOverrideReason: 'Eid stock' });
    expect(h.settlementOf(b.jobId).creditOverride).toMatchObject({
      reason: 'Eid stock',
      overBy: 700,
      by: 'disp',
    });
  });

  it('the preview shows the share breakdown and the credit status; no limit set = allowed', async () => {
    const h = setup();
    const { job } = h.newOrder();
    const p: any = await h.svc.preview(job);
    expect(p.estimate).toMatchObject({
      itemsTotal: 1000,
      commission: 150,
      share: 850,
      commissionSource: 'managed_mou',
    });
    expect(p.credit).toMatchObject({ ok: true, limit: null });
    expect(p.defaultMethod).toBe('wallet');
  });

  it('cash needs an Edudeen rider (not a courier); terms are validated', async () => {
    const h = setup();
    const { job } = h.newOrder();
    await expect(
      h.assign(OWNER, job, { sellerPayment: 'cash' }, 'courier'),
    ).rejects.toThrow(/needs an Edudeen rider/);
    await expect(
      h.svc.saveTerms(OWNER, STORE, { creditLimit: -5 }),
    ).rejects.toThrow(/Credit limit/);
    await expect(
      h.svc.saveTerms(VIEWER, STORE, { creditLimit: 5 }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(
      (await h.svc.saveTerms(OWNER, STORE, { termsDays: 999 })).termsDays,
    ).toBe(180);
  });
});

describe('Cash by the rider', () => {
  it('pickup needs the rider to confirm the cash; posts once to the rider wallet and settles the order', async () => {
    const h = setup();
    const { job, jobId } = h.newOrder();
    await h.assign(OWNER, job, { sellerPayment: 'cash' });
    await expect(h.pickUp(jobId, {})).rejects.toThrow(
      /Pay the seller PKR 850 in cash/,
    );
    await h.pickUp(jobId, { sellerCashPaid: true });
    expect(h.riders.recordSellerCash).toHaveBeenCalledTimes(1);
    expect(h.riders.recordSellerCash.mock.calls[0].slice(1, 3)).toEqual([
      850,
      'PKR',
    ]);
    expect(h.settlementOf(jobId)).toMatchObject({
      status: 'paid',
      paidAmount: 850,
    });
    expect(h.payments.docs).toHaveLength(1);
    expect(h.payments.docs[0]).toMatchObject({
      method: 'cash_rider',
      status: 'posted',
      key: `cash_rider:${jobId}`,
      walletEntryId: 'we1',
    });
    // A retried pickup call (network) does not pay twice.
    await h.svc.afterRiderPickup('rider-1', jobId, 850);
    expect(h.riders.recordSellerCash).toHaveBeenCalledTimes(1);
    expect(h.settlementOf(jobId).paidAmount).toBe(850);
    expect(h.jobs.docs[0].sellerPayment).toMatchObject({
      method: 'cash',
      status: 'paid',
      paidAmount: 850,
    });
    expect(h.ledger.postJournal).not.toHaveBeenCalled(); // the rider wallet posts Dr 2000 / Cr 1130 itself
  });

  it('rider short of cash: warned (logged), not blocked', async () => {
    const h = setup();
    h.riders.recordSellerCash.mockResolvedValueOnce({
      entryId: 'we1',
      journalId: 'jr1',
      riderBalance: -300,
    });
    const { job, jobId } = h.newOrder();
    await h.assign(OWNER, job, { sellerPayment: 'cash' });
    await h.pickUp(jobId, { sellerCashPaid: true });
    expect(h.settlementOf(jobId).status).toBe('paid');
    expect(h.activity.log).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'rider_cash_negative' }),
    );
  });

  it('a failure after the payment row is retried by the minute job; never approved by hand', async () => {
    const h = setup();
    h.riders.recordSellerCash.mockRejectedValueOnce(new Error('network'));
    const { job, jobId } = h.newOrder();
    await h.assign(OWNER, job, { sellerPayment: 'cash' });
    await expect(h.pickUp(jobId, { sellerCashPaid: true })).rejects.toThrow(
      'network',
    );
    const p = h.payments.docs[0];
    expect(p.status).toBe('pending');
    await expect(h.svc.decide(OWNER, String(p._id), true)).rejects.toThrow(
      /posts by itself/,
    );
    p.createdAt = new Date(Date.now() - 120_000);
    await h.svc.housekeeping();
    expect(h.payments.docs[0].status).toBe('posted');
    expect(h.settlementOf(jobId)).toMatchObject({
      status: 'paid',
      paidAmount: 850,
    });
    await h.svc.housekeeping();
    expect(h.settlementOf(jobId).paidAmount).toBe(850);
  });
});

describe('Pay seller, partial payments, approvals, currency', () => {
  const twoCreditPickups = async (h: ReturnType<typeof setup>) => {
    const a = h.newOrder();
    await h.assign(OWNER, a.job, { sellerPayment: 'credit' });
    await h.pickUp(a.jobId);
    const b = h.newOrder(2000);
    await h.assign(OWNER, b.job, { sellerPayment: 'credit' });
    await h.pickUp(b.jobId);
    // a is older
    await h.settlements.updateOne(
      { jobId: a.jobId },
      { $set: { dueAt: new Date(Date.now() - 86_400_000) } },
    );
    return { a, b };
  };

  it('credit pickup opens with a due date of pickup + terms', async () => {
    const h = setup();
    const { job, jobId } = h.newOrder();
    await h.assign(OWNER, job, { sellerPayment: 'credit' });
    await h.pickUp(jobId);
    const s = h.settlementOf(jobId);
    expect(s.status).toBe('open');
    expect(
      Math.round(
        (new Date(s.dueAt).getTime() - new Date(s.pickedUpAt).getTime()) /
          86_400_000,
      ),
    ).toBe(15);
  });

  it('partial "Pay seller" goes oldest due first; journal Dr 2000 / Cr bank, balanced', async () => {
    const h = setup();
    const { a, b } = await twoCreditPickups(h);
    const p: any = await h.svc.recordPayment(OWNER, STORE, {
      method: 'bank_transfer',
      amount: 1000,
      reference: 'IBFT-9',
      currency: 'PKR',
    });
    expect(p.status).toBe('posted');
    expect(h.settlementOf(a.jobId)).toMatchObject({
      status: 'paid',
      paidAmount: 850,
    });
    expect(h.settlementOf(b.jobId)).toMatchObject({
      status: 'open',
      paidAmount: 150,
    });
    const input = h.ledger.postJournal.mock.calls[0][0];
    expect(input.source).toEqual({
      type: 'pickup_payment',
      id: p.id,
      ref: 'IBFT-9',
    });
    expect(input.lines).toEqual([
      expect.objectContaining({
        accountCode: '2000',
        debit: 1000,
        party: expect.objectContaining({ type: 'seller', id: STORE }),
      }),
      expect.objectContaining({ accountCode: '1010', credit: 1000 }),
    ]);
    await expect(
      h.svc.recordPayment(OWNER, STORE, {
        method: 'bank_transfer',
        amount: 2000,
        reference: 'X',
        currency: 'PKR',
      }),
    ).rejects.toThrow(/owes this seller PKR 1550/);
    await expect(
      h.svc.recordPayment(OWNER, STORE, {
        method: 'online',
        amount: 10,
        currency: 'PKR',
      }),
    ).rejects.toThrow(/reference/);
  });

  it('staff payments over the auto-approve amount wait for someone else with accounting.approve', async () => {
    const h = setup();
    const { a } = await twoCreditPickups(h);
    await h.svc.saveAutoApprove(OWNER, 100);
    const small: any = await h.svc.recordPayment(ACCOUNTANT, STORE, {
      method: 'cash',
      amount: 50,
      currency: 'PKR',
    });
    expect(small.status).toBe('posted');
    expect(h.ledger.postJournal.mock.calls[0][0].lines[1].accountCode).toBe(
      '1000',
    ); // office cash
    const big: any = await h.svc.recordPayment(ACCOUNTANT, STORE, {
      method: 'bank_transfer',
      amount: 500,
      reference: 'R',
      currency: 'PKR',
    });
    expect(big.status).toBe('pending');
    expect(h.settlementOf(a.jobId).paidAmount).toBe(50);
    await expect(h.svc.decide(ACCOUNTANT, big.id, true)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    const selfApprover = staff('acct', 'accounting.approve');
    await expect(h.svc.decide(selfApprover, big.id, true)).rejects.toThrow(
      /Someone else/,
    );
    const ok: any = await h.svc.decide(APPROVER, big.id, true);
    expect(ok.status).toBe('posted');
    expect(h.settlementOf(a.jobId).paidAmount).toBe(550);
    // Two approvers at once: the second finds it already decided and nothing posts twice.
    await expect(h.svc.decide(OWNER, big.id, true)).rejects.toThrow(
      /already decided/,
    );
    expect(h.ledger.postJournal).toHaveBeenCalledTimes(2);
  });

  it('a payment the books refuse goes back to pending with the reason and moves nothing', async () => {
    const h = setup();
    const { a } = await twoCreditPickups(h);
    h.ledger.postJournal.mockRejectedValueOnce(
      new Error('Account 1010 is inactive'),
    );
    await expect(
      h.svc.recordPayment(OWNER, STORE, {
        method: 'bank_transfer',
        amount: 100,
        reference: 'R',
        currency: 'PKR',
      }),
    ).rejects.toThrow(/Account 1010/);
    expect(h.payments.docs[0]).toMatchObject({
      status: 'pending',
      postingError: 'Account 1010 is inactive',
    });
    expect(h.settlementOf(a.jobId).paidAmount).toBe(0);
  });

  it('another currency posts at the FX rate (base PKR) with the original amount kept', async () => {
    const h = setup();
    const { a } = await twoCreditPickups(h);
    await h.settlements.updateOne(
      { jobId: a.jobId },
      { $set: { currency: 'USD', share: 10 } },
    );
    const p: any = await h.svc.recordPayment(OWNER, STORE, {
      settlementId: String(h.settlementOf(a.jobId)._id),
      method: 'online',
      amount: 10,
      reference: 'WISE',
      account: '1010',
    });
    expect(p).toMatchObject({
      kind: 'at_pickup',
      currency: 'USD',
      status: 'posted',
    });
    const [dr, cr] = h.ledger.postJournal.mock.calls[0][0].lines;
    expect(dr).toMatchObject({
      accountCode: '2000',
      debit: 2800,
      currency: 'USD',
      amountOriginal: 10,
      fxRate: 280,
    });
    expect(cr).toMatchObject({ accountCode: '1010', credit: 2800 });
  });
});

describe('Cancelled orders, recovery, aging and housekeeping', () => {
  it('cancelled before the sale was credited: nothing is owed, what was paid is overpaid and recovered once from the wallet', async () => {
    const h = setup();
    const { job, jobId, orderId } = h.newOrder();
    await h.assign(OWNER, job, { sellerPayment: 'bank_transfer' });
    await h.pickUp(jobId);
    const sid = String(h.settlementOf(jobId)._id);
    await h.svc.recordPayment(OWNER, STORE, {
      settlementId: sid,
      method: 'bank_transfer',
      amount: 850,
      reference: 'T1',
    });
    expect(h.settlementOf(jobId).status).toBe('paid');
    h.orders.docs.find(
      (o) => String(o._id) === orderId,
    ).sellerOrders[0].status = 'cancelled';
    await h.svc.housekeeping();
    expect(h.settlementOf(jobId)).toMatchObject({
      finalShare: 0,
      status: 'overpaid',
    });
    h.balance.availableBalance = 1000;
    await h.svc.recordRecovery(OWNER, STORE, {
      settlementId: sid,
      method: 'wallet_deduction',
    });
    expect(h.balance.availableBalance).toBe(150);
    expect(h.settlementOf(jobId)).toMatchObject({
      status: 'paid',
      paidAmount: 0,
    });
    // Same recovery again: nothing left to recover; the finance call is idempotent per payment id.
    await expect(
      h.svc.recordRecovery(OWNER, STORE, {
        settlementId: sid,
        method: 'wallet_deduction',
      }),
    ).rejects.toThrow(/not overpaid/);
    const pid = String(h.payments.docs.find((p) => p.kind === 'recovery')._id);
    expect(
      (
        await h.finance.deductPickupRecovery({
          storeId: STORE,
          sellerId: SELLER,
          currency: 'PKR',
          amount: 850,
          settlementId: sid,
          paymentId: pid,
          orderId,
        })
      ).already,
    ).toBe(true);
    expect(h.balance.availableBalance).toBe(150);
  });

  it('planned and never picked up: voided when the dispatch job closes', async () => {
    const h = setup();
    const { job, jobId } = h.newOrder();
    await h.assign(OWNER, job, { sellerPayment: 'credit' });
    await h.jobs.updateOne(
      { _id: job._id },
      { $set: { status: 'closed', pickupMethod: 'rider' } },
    );
    await h.svc.housekeeping();
    expect(h.settlementOf(jobId).status).toBe('void');
    expect(h.jobs.docs[0].sellerPayment).toBeNull();
  });

  it('courier pickups open at once; aging buckets and overdue in the Seller credit list and statement', async () => {
    const h = setup();
    const { job, jobId } = h.newOrder();
    await h.assign(OWNER, job, { sellerPayment: 'credit' }, 'courier');
    await h.settlements.updateOne(
      { jobId },
      {
        $set: {
          pickedUpAt: new Date(Date.now() - 20 * 86_400_000),
          dueAt: new Date(Date.now() - 5 * 86_400_000),
        },
      },
    );
    const rows: any[] = await h.svc.summary(VIEWER, {});
    expect(rows[0]).toMatchObject({
      storeName: 'Noor Books',
      outstanding: 850,
      overdue: 850,
      buckets: { '0-7': 0, '8-15': 0, '16-30': 850, '30+': 0 },
    });
    const st: any = await h.svc.statement(VIEWER, STORE);
    expect(st.lines.at(-1)).toMatchObject({ owed: 850, balance: 850 });
    expect((await h.svc.sellerView(STORE)).totals).toEqual([
      { currency: 'PKR', owed: 850, overdue: 850, overpaid: 0 },
    ]);
    await expect(
      h.svc.summary(staff('x', 'orders.view'), {}),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
});
