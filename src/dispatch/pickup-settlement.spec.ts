import {
  agingBucket,
  agingSummary,
  allocateFifo,
  clampTerms,
  creditCheck,
  defaultAccountFor,
  dueDate,
  methodProblem,
  needsApproval,
  obligation,
  offsetDescription,
  outstanding,
  pickupPaymentLines,
  settlementStatus,
  type SettlementLike,
} from './pickup-settlement.util';

const DAY = 86_400_000;
const NOW = new Date('2026-11-29T12:00:00Z');
const ago = (d: number) => new Date(NOW.getTime() - d * DAY);
const row = (o: Partial<SettlementLike>): SettlementLike => ({
  method: 'credit',
  status: 'open',
  share: 100,
  paidAmount: 0,
  ...o,
});

describe('pickup settlement rules', () => {
  it('obligation uses the actual net once known; outstanding and status follow the payments', () => {
    expect(obligation(row({ share: 100 }))).toBe(100);
    expect(obligation(row({ share: 100, finalShare: 98.5 }))).toBe(98.5);
    expect(outstanding(row({ share: 100, paidAmount: 40 }))).toBe(60);
    expect(settlementStatus(row({ paidAmount: 40 }))).toBe('open');
    expect(settlementStatus(row({ paidAmount: 100 }))).toBe('paid');
    expect(settlementStatus(row({ paidAmount: 100.004 }))).toBe('paid');
    expect(settlementStatus(row({ finalShare: 0, paidAmount: 100 }))).toBe(
      'overpaid',
    );
    expect(settlementStatus(row({ status: 'planned', paidAmount: 100 }))).toBe(
      'planned',
    );
    expect(settlementStatus(row({ status: 'void' }))).toBe('void');
  });

  it('credit is due after the terms; every other method at pickup; terms are clamped', () => {
    expect(dueDate('credit', NOW, 15).getTime() - NOW.getTime()).toBe(15 * DAY);
    expect(dueDate('bank_transfer', NOW, 15).getTime()).toBe(NOW.getTime());
    expect(clampTerms(999)).toBe(180);
    expect(clampTerms(-1)).toBe(15);
    expect(clampTerms('x')).toBe(15);
    expect(clampTerms(0)).toBe(0);
  });

  it('credit limit: null = no limit; over the limit reports by how much', () => {
    expect(
      creditCheck({ limit: null, outstanding: 5000, amount: 900 }),
    ).toMatchObject({ ok: true, limit: null });
    expect(
      creditCheck({ limit: 1000, outstanding: 100, amount: 900 }),
    ).toMatchObject({ ok: true, available: 900, overBy: 0 });
    expect(
      creditCheck({ limit: 1000, outstanding: 850, amount: 850 }),
    ).toMatchObject({ ok: false, overBy: 700 });
    expect(creditCheck({ limit: 0, outstanding: 0, amount: 1 })).toMatchObject({
      ok: false,
      overBy: 1,
    });
  });

  it('aging buckets 0–7 / 8–15 / 16–30 / 30+ and overdue totals (open rows only)', () => {
    expect(
      [0, 7, 8, 15, 16, 30, 31].map((d) => agingBucket(ago(d), NOW)),
    ).toEqual(['0-7', '0-7', '8-15', '8-15', '16-30', '16-30', '30+']);
    const s = agingSummary(
      [
        row({
          pickedUpAt: ago(2),
          dueAt: new Date(NOW.getTime() + 13 * DAY),
          share: 100,
        }),
        row({
          pickedUpAt: ago(20),
          dueAt: ago(5),
          share: 300,
          paidAmount: 100,
        }),
        row({ pickedUpAt: ago(40), dueAt: ago(25), share: 50, paidAmount: 50 }), // paid
        row({ pickedUpAt: ago(3), finalShare: 0, paidAmount: 80, share: 80 }), // overpaid
        row({ status: 'planned', share: 999 }),
      ],
      NOW,
    );
    expect(s).toMatchObject({
      total: 300,
      overdue: 200,
      overpaid: 80,
      openCount: 2,
      buckets: { '0-7': 100, '8-15': 0, '16-30': 200, '30+': 0 },
    });
    expect(s.oldestDue).toEqual(ago(5));
  });

  it('"Pay seller" allocates oldest due first, partial allowed, never more than owed', () => {
    const t = [
      { id: 'b', outstanding: 200, dueAt: ago(1) },
      { id: 'a', outstanding: 100, dueAt: ago(10) },
      { id: 'c', outstanding: 0, dueAt: ago(20) },
    ];
    expect(allocateFifo(t, 150)).toEqual([
      { id: 'a', amount: 100 },
      { id: 'b', amount: 50 },
    ]);
    expect(allocateFifo(t, 300)).toEqual([
      { id: 'a', amount: 100 },
      { id: 'b', amount: 200 },
    ]);
    expect(() => allocateFifo(t, 300.5)).toThrow(/more than Edudeen owes/);
    expect(() => allocateFifo(t, 0)).toThrow(/above 0/);
  });

  it('approvals: owner never waits; staff above the auto-approve amount wait; rider cash posts at once', () => {
    expect(
      needsApproval({
        isOwner: true,
        amount: 1e6,
        autoApproveUpTo: 0,
        method: 'bank_transfer',
      }),
    ).toBe(false);
    expect(
      needsApproval({
        isOwner: false,
        amount: 1,
        autoApproveUpTo: 0,
        method: 'bank_transfer',
      }),
    ).toBe(true);
    expect(
      needsApproval({
        isOwner: false,
        amount: 500,
        autoApproveUpTo: 500,
        method: 'online',
      }),
    ).toBe(false);
    expect(
      needsApproval({
        isOwner: false,
        amount: 501,
        autoApproveUpTo: 500,
        method: 'cash',
      }),
    ).toBe(true);
    expect(
      needsApproval({
        isOwner: false,
        amount: 1e6,
        autoApproveUpTo: 0,
        method: 'cash_rider',
      }),
    ).toBe(false);
  });

  it('journal lines: payment Dr 2000 / Cr bank; recovery reversed; balanced in base currency; wallet and rider cash post nothing here', () => {
    const ctx = {
      fxRate: 280,
      baseCurrency: 'PKR',
      store: { id: 's1', name: 'Noor' },
      account: '1010',
    };
    const pay = pickupPaymentLines(
      {
        amount: 10,
        currency: 'usd',
        kind: 'credit_payment',
        method: 'bank_transfer',
      },
      ctx,
    );
    expect(pay).toEqual([
      expect.objectContaining({
        accountCode: '2000',
        debit: 2800,
        currency: 'USD',
        amountOriginal: 10,
        party: { type: 'seller', id: 's1', name: 'Noor' },
      }),
      expect.objectContaining({ accountCode: '1010', credit: 2800 }),
    ]);
    const rec = pickupPaymentLines(
      { amount: 5, currency: 'PKR', kind: 'recovery', method: 'cash' },
      { ...ctx, fxRate: 1, account: '1000' },
    );
    expect(
      rec.map((l) => [
        l.accountCode,
        'debit' in l ? l.debit : 0,
        'credit' in l ? l.credit : 0,
      ]),
    ).toEqual([
      ['1000', 5, 0],
      ['2000', 0, 5],
    ]);
    expect(
      pickupPaymentLines(
        { amount: 5, kind: 'recovery', method: 'wallet_deduction' },
        ctx,
      ),
    ).toEqual([]);
    expect(
      pickupPaymentLines(
        { amount: 5, kind: 'at_pickup', method: 'cash_rider' },
        ctx,
      ),
    ).toEqual([]);
    expect(defaultAccountFor('cash')).toBe('1000');
    expect(defaultAccountFor('online')).toBe('1010');
  });

  it('cash needs a rider; unknown methods are refused; seller-facing text explains the wallet row', () => {
    expect(methodProblem('cash', 'courier')).toMatch(/rider/);
    expect(methodProblem('cash', 'rider')).toBeNull();
    expect(methodProblem('barter', 'rider')).toMatch(/Choose/);
    expect(offsetDescription('credit', '1001')).toMatch(
      /Order #1001 — on Edudeen credit/,
    );
    expect(offsetDescription('cash', null)).toMatch(/cash by rider/);
  });
});
