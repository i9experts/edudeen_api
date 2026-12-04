import {
  computeRefundLines,
  sumAmounts,
  sumGiftCard,
  unitsRefunded,
} from './refund-amounts.util';

const line = (over: any = {}) => ({
  _id: 'i1',
  name: 'Book',
  type: 'physical',
  quantity: 3,
  totalPrice: 300,
  refundedAmount: 0,
  refundedQuantity: 0,
  giftCardDiscountUSD: 0,
  status: 'delivered',
  ...over,
});

describe('refund amounts per line', () => {
  it('whole line when no quantity is given', () => {
    const [l] = computeRefundLines([line()], [{ itemId: 'i1' }]);
    expect(l).toMatchObject({ quantity: 3, amount: 300, completesLine: true });
  });

  it('partial units: proportional amount, line stays open', () => {
    const [l] = computeRefundLines([line()], [{ itemId: 'i1', quantity: 1 }]);
    expect(l).toMatchObject({ quantity: 1, amount: 100, completesLine: false });
  });

  it('the last units take the remainder so rounding never strands paisa', () => {
    const item = line({
      totalPrice: 100,
      quantity: 3,
      refundedAmount: 66.66,
      refundedQuantity: 2,
    });
    const [l] = computeRefundLines([item], [{ itemId: 'i1', quantity: 5 }]);
    expect(l).toMatchObject({
      quantity: 1,
      amount: 33.34,
      completesLine: true,
    });
  });

  it('gift card share is split by units and restored separately from the paid amount', () => {
    const item = line({
      totalPrice: 240,
      giftCardDiscountUSD: 60,
      quantity: 2,
    });
    const lines = computeRefundLines([item], [{ itemId: 'i1', quantity: 1 }]);
    expect(sumAmounts(lines)).toBe(120);
    expect(sumGiftCard(lines)).toBe(30);
    const rest = computeRefundLines(
      [{ ...item, refundedAmount: 120, refundedQuantity: 1 }],
      [{ itemId: 'i1' }],
    );
    expect(rest[0]).toMatchObject({
      amount: 120,
      giftCardShare: 30,
      completesLine: true,
    });
  });

  it('caps at what is left after an older partial refund (amount only, no unit count)', () => {
    const [l] = computeRefundLines(
      [line({ quantity: 1, totalPrice: 50, refundedAmount: 20 })],
      [{ itemId: 'i1' }],
    );
    expect(l.amount).toBe(30);
  });

  it('refuses refunded lines, unknown items, duplicates and zero units', () => {
    expect(() =>
      computeRefundLines([line({ status: 'refunded' })], [{ itemId: 'i1' }]),
    ).toThrow(/Nothing left/);
    expect(() => computeRefundLines([line()], [{ itemId: 'x' }])).toThrow(
      /not found/,
    );
    expect(() =>
      computeRefundLines([line()], [{ itemId: 'i1' }, { itemId: 'i1' }]),
    ).toThrow(/twice/);
    expect(() =>
      computeRefundLines([line()], [{ itemId: 'i1', quantity: 0 }]),
    ).toThrow(/at least 1/);
  });

  it('counts refunded units from older fields', () => {
    expect(unitsRefunded(line({ status: 'refunded' }))).toBe(3);
    expect(unitsRefunded(line({ refundedAmount: 300 }))).toBe(3);
    expect(unitsRefunded(line({ refundedQuantity: 2 }))).toBe(2);
    expect(unitsRefunded(line())).toBe(0);
  });

  it('a free line (no money) can still be refunded to revoke access', () => {
    const [l] = computeRefundLines(
      [line({ totalPrice: 0, quantity: 1, type: 'digital' })],
      [{ itemId: 'i1' }],
    );
    expect(l).toMatchObject({ amount: 0, completesLine: true });
  });
});
