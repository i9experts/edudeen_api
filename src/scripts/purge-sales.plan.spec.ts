import {
  DELETE_ALL_COLLECTIONS,
  KEEP_COLLECTIONS,
  PARTIAL_COLLECTIONS,
  SALE_SOURCES_ALL,
  balanceFromTransactions,
  isSaleTransaction,
  journalsToDelete,
  loyaltyFromTransactions,
  ratingAggregate,
  stockToRestore,
} from './purge-sales.plan';

describe('purge-sales plan', () => {
  it('never touches a kept collection', () => {
    const touched = new Set<string>([
      ...DELETE_ALL_COLLECTIONS,
      ...PARTIAL_COLLECTIONS,
    ]);
    for (const k of KEEP_COLLECTIONS) expect(touched.has(k)).toBe(false);
    for (const k of [
      'users',
      'stores',
      'products',
      'platformplaninvoices',
      'payroll_runs',
    ]) {
      expect((DELETE_ALL_COLLECTIONS as readonly string[]).includes(k)).toBe(
        false,
      );
    }
  });

  it('classifies seller ledger rows: sales, refunds, gift cards and payouts go; plan fees and manual adjustments stay', () => {
    expect(isSaleTransaction({ type: 'sale', referenceType: 'order' })).toBe(
      true,
    );
    expect(isSaleTransaction({ type: 'fee', referenceType: 'order' })).toBe(
      true,
    );
    expect(
      isSaleTransaction({ type: 'sale', referenceType: 'gift_card' }),
    ).toBe(true);
    expect(
      isSaleTransaction({ type: 'adjustment', referenceType: 'payout' }),
    ).toBe(true);
    expect(isSaleTransaction({ type: 'payout', referenceType: null })).toBe(
      true,
    );
    expect(
      isSaleTransaction({
        type: 'fee',
        referenceType: 'platform_plan_invoice',
      }),
    ).toBe(false);
    expect(
      isSaleTransaction({ type: 'adjustment', referenceType: 'manual' }),
    ).toBe(false);
  });

  it('selects sale journals, shared-source journals of purged records, extra ids and their reversals only', () => {
    const journals = [
      { _id: 'j1', source: { type: 'seller_tx', id: 't-sale' } },
      { _id: 'j2', source: { type: 'seller_tx', id: 't-planfee' } },
      { _id: 'j3', source: { type: 'payout_completed', id: 'p1' } },
      {
        _id: 'j4',
        source: { type: 'reversal', id: 'reversal:j1' },
        reversalOf: 'j1',
      },
      { _id: 'j5', source: { type: 'payroll', id: 'run1' } },
      { _id: 'j6', source: { type: 'opening_balance', id: 'ob' } },
      { _id: 'j7', source: { type: 'stripe_btx', id: 'txn_1' } },
      { _id: 'j8', source: { type: 'stripe_fees', id: '2026-08-01' } },
      {
        _id: 'j9',
        source: { type: 'reversal', id: 'reversal:j5' },
        reversalOf: 'j5',
      },
    ];
    const ids = journalsToDelete(
      journals,
      { seller_tx: new Set(['t-sale']), stripe_btx: new Set() },
      new Set(['j7']),
    ).map((j) => j._id);
    expect(ids.sort()).toEqual(['j1', 'j3', 'j4', 'j7']);
    expect(SALE_SOURCES_ALL).not.toContain('payroll');
  });

  it('puts back stock only for physical items not already cancelled, refunded or returned', () => {
    const { byVariant, byProduct } = stockToRestore([
      {
        sellerOrders: [
          {
            items: [
              {
                type: 'physical',
                variantId: 'v1',
                productId: 'p1',
                quantity: 2,
                status: 'processing',
              },
              {
                type: 'physical',
                variantId: 'v1',
                productId: 'p1',
                quantity: 1,
                status: 'delivered',
              },
              {
                type: 'physical',
                variantId: 'v2',
                productId: 'p2',
                quantity: 5,
                status: 'cancelled',
              },
              {
                type: 'physical',
                variantId: 'v3',
                productId: 'p3',
                quantity: 4,
                status: 'refunded',
              },
              {
                type: 'physical',
                variantId: 'v4',
                productId: 'p4',
                quantity: 3,
                status: 'delivered',
                returnStatus: 'approved',
              },
              {
                type: 'digital',
                variantId: 'v5',
                productId: 'p5',
                quantity: 1,
                status: 'completed',
              },
            ],
          },
        ],
      },
    ]);
    expect(Object.fromEntries(byVariant)).toEqual({ v1: 3 });
    expect(Object.fromEntries(byProduct)).toEqual({ p1: 3 });
  });

  it('rebuilds a seller balance from the remaining rows', () => {
    expect(balanceFromTransactions([])).toEqual({
      availableBalance: 0,
      pendingBalance: 0,
      totalRevenue: 0,
      totalFees: 0,
      totalRefunds: 0,
      totalPayouts: 0,
    });
    expect(
      balanceFromTransactions([
        { type: 'fee', amount: -12.5, status: 'completed' },
        { type: 'adjustment', amount: 20, status: 'completed' },
        { type: 'adjustment', amount: 5, status: 'pending' },
        { type: 'adjustment', amount: 99, status: 'failed' },
      ]),
    ).toEqual({
      availableBalance: 7.5,
      pendingBalance: 5,
      totalRevenue: 0,
      totalFees: 12.5,
      totalRefunds: 0,
      totalPayouts: 0,
    });
  });

  it('rebuilds loyalty points and rating aggregates', () => {
    expect(loyaltyFromTransactions([{ points: 100 }, { points: -30 }])).toEqual(
      { pointsBalance: 70, lifetimePoints: 100 },
    );
    expect(loyaltyFromTransactions([])).toEqual({
      pointsBalance: 0,
      lifetimePoints: 0,
    });
    expect(
      ratingAggregate([{ rating: 5 }, { rating: 4 }, { rating: null }]),
    ).toEqual({ count: 2, sum: 9, average: 4.5 });
    expect(ratingAggregate([])).toEqual({ count: 0, sum: 0, average: 0 });
  });
});
