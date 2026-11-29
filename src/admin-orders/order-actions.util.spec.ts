import {
  addressChanges,
  addressEditBlockedReason,
  buildTimeline,
  cleanAddress,
  deliveryIssueBlockedReason,
  deriveOrderStatus,
  holdBlockedReason,
  reopenBlockedReason,
} from './order-actions.util';

const so = (over: any = {}) => ({
  _id: 'so1',
  storeId: 's1',
  sellerId: 'u9',
  status: 'processing',
  fulfillmentType: 'physical',
  items: [{ _id: 'i1', status: 'processing', quantity: 1 }],
  ...over,
});
const order = (over: any = {}) => ({
  _id: 'o1',
  orderNumber: 'ED-1',
  orderStatus: 'processing',
  paymentType: 'cash_on_delivery',
  paymentStatus: 'unpaid',
  isPaid: false,
  sellerOrders: [so()],
  createdAt: '2026-11-01T10:00:00Z',
  ...over,
});
const ADDR = {
  recipientName: 'Sara Khan',
  phoneNumber: '+92 300 1234567',
  addressLine1: 'House 5, Street 2',
  addressLine2: null,
  city: 'Lahore',
  state: 'Punjab',
  zipCode: '54000',
  country: 'PK',
};

describe('hold', () => {
  it('only open orders not already held', () => {
    expect(holdBlockedReason(order())).toBeNull();
    expect(holdBlockedReason(order({ adminHold: { onHold: true } }))).toMatch(
      /already/,
    );
    expect(holdBlockedReason(order({ orderStatus: 'cancelled' }))).toMatch(
      /cancelled/,
    );
    expect(
      holdBlockedReason(order({ sellerOrders: [so({ status: 'completed' })] })),
    ).toMatch(/Nothing left/);
  });
});

describe('address edit', () => {
  it('allowed before shipping, refused once shipped or a courier is booked', () => {
    expect(addressEditBlockedReason(order())).toBeNull();
    expect(
      addressEditBlockedReason(
        order({ sellerOrders: [so({ status: 'shipped' })] }),
      ),
    ).toMatch(/shipped/);
    expect(
      addressEditBlockedReason(
        order({ sellerOrders: [so({ shipment: { trackingNumber: 'T1' } })] }),
      ),
    ).toMatch(/courier/);
    expect(
      addressEditBlockedReason(
        order({ sellerOrders: [so({ fulfillmentType: 'digital' })] }),
      ),
    ).toMatch(/nothing to ship/);
  });

  it('validates fields, keeps unchanged ones and lists what changed', () => {
    const next = cleanAddress({ city: '  Karachi ', state: 'Sindh' }, ADDR);
    expect(next).toMatchObject({
      city: 'Karachi',
      state: 'Sindh',
      recipientName: 'Sara Khan',
      country: 'PK',
    });
    expect(addressChanges(ADDR, next)).toEqual([
      'City: Lahore → Karachi',
      'Province: Punjab → Sindh',
    ]);
    expect(() => cleanAddress({ phoneNumber: 'call me' }, ADDR)).toThrow(
      /phone/,
    );
    expect(() => cleanAddress({ country: 'Pak' }, ADDR)).toThrow();
  });
});

describe('reopen', () => {
  const cancelled = (over: any = {}) =>
    order({
      orderStatus: 'cancelled',
      sellerOrders: [so({ status: 'cancelled', cancelledAt: new Date() })],
      ...over,
    });
  it('only an unpaid, unrefunded, recently cancelled order without a gift card', () => {
    expect(reopenBlockedReason(cancelled())).toBeNull();
    expect(reopenBlockedReason(order())).toMatch(/Only a cancelled/);
    expect(reopenBlockedReason(cancelled({ isPaid: true }))).toMatch(/paid/);
    expect(
      reopenBlockedReason(cancelled({ paymentStatus: 'refunded' })),
    ).toMatch(/Money moved/);
    expect(reopenBlockedReason(cancelled({ giftCardCode: 'GC1' }))).toMatch(
      /gift card/,
    );
    expect(
      reopenBlockedReason(
        cancelled({
          sellerOrders: [
            so({
              status: 'cancelled',
              cancelledAt: new Date(),
              items: [{ refundedAmount: 5 }],
            }),
          ],
        }),
      ),
    ).toMatch(/refunded/);
    const old = new Date(Date.now() - 40 * 86_400_000);
    expect(
      reopenBlockedReason(
        cancelled({
          sellerOrders: [so({ status: 'cancelled', cancelledAt: old })],
        }),
      ),
    ).toMatch(/30 days/);
  });
});

describe('delivery problems', () => {
  it('only on a shipped physical package', () => {
    expect(
      deliveryIssueBlockedReason(so({ status: 'shipped' }), 'failed_attempt'),
    ).toBeNull();
    expect(deliveryIssueBlockedReason(so(), 'failed_attempt')).toMatch(
      /shipped/,
    );
    expect(
      deliveryIssueBlockedReason(
        so({ status: 'delivered' }),
        'returned_to_sender',
      ),
    ).toMatch(/out with the courier/);
    expect(
      deliveryIssueBlockedReason(
        so({ status: 'shipped', fulfillmentType: 'digital' }),
        'rescheduled',
      ),
    ).toMatch(/Digital/);
  });

  it('derives the order status after a package is cancelled', () => {
    expect(
      deriveOrderStatus(['cancelled', 'cancelled'], 'partially_shipped'),
    ).toBe('cancelled');
    expect(
      deriveOrderStatus(['cancelled', 'completed'], 'partially_shipped'),
    ).toBe('completed');
    expect(
      deriveOrderStatus(['cancelled', 'shipped'], 'partially_shipped'),
    ).toBe('partially_shipped');
    expect(deriveOrderStatus(['cancelled', 'pending'], 'processing')).toBe(
      'pending',
    );
  });
});

describe('timeline', () => {
  it('merges order dates, packages, holds, flags, refunds, notes and console events, newest first, with names', () => {
    const o = order({
      paidAt: '2026-11-02T10:00:00Z',
      adminHold: {
        onHold: false,
        reason: 'Check phone',
        heldBy: 'a1',
        heldAt: '2026-11-03T10:00:00Z',
        releasedBy: 'a1',
        releasedAt: '2026-11-04T10:00:00Z',
      },
      adminFlags: [
        { kind: 'cod_risk', note: null, by: 'a1', at: '2026-11-03T11:00:00Z' },
      ],
      sellerOrders: [
        so({
          shippedAt: '2026-11-05T10:00:00Z',
          tracking: { carrier: 'TCS', trackingNumber: '77' },
          staffActions: [
            {
              action: 'status:shipped',
              staffId: 'a2',
              at: '2026-11-05T10:00:00Z',
            },
          ],
          deliveryIssues: [
            {
              kind: 'failed_attempt',
              reason: 'Door locked',
              by: 'a1',
              at: '2026-11-06T10:00:00Z',
            },
          ],
        }),
      ],
    });
    const t = buildTimeline({
      order: o,
      storeNames: new Map([['s1', 'Uzair Books']]),
      events: [
        {
          type: 'address',
          message: 'Delivery address changed',
          actorId: 'a1',
          createdAt: '2026-11-03T12:00:00Z',
        },
        {
          type: 'hold',
          message: 'dup',
          actorId: 'a1',
          createdAt: '2026-11-03T10:00:00Z',
        },
      ],
      refunds: [
        {
          history: [
            { status: 'requested', at: '2026-11-07T10:00:00Z', by: 'b1' },
            { status: 'approved', at: '2026-11-08T10:00:00Z', by: 'a1' },
          ],
          reason: 'Damaged',
          buyerRefundAmount: 300,
          buyerRefundCurrency: 'PKR',
          storeId: 's1',
        },
      ],
      notes: [
        {
          text: 'Called buyer',
          authorName: 'Ali',
          createdAt: '2026-11-03T13:00:00Z',
        },
      ],
      activity: [
        {
          action: 'admin_order_address',
          description: 'dup',
          createdAt: '2026-11-03T12:00:00Z',
        },
        {
          action: 'order_fulfilled',
          description: 'Seller shipped',
          createdAt: '2026-11-05T10:00:01Z',
        },
      ],
      names: new Map([
        ['a1', 'Hina (Edudeen)'],
        ['a2', 'Bilal'],
        ['b1', 'Sara'],
      ]),
    });
    expect(t[0]).toMatchObject({
      kind: 'refund',
      title: 'Refund approved',
      detail: '300 PKR',
      actor: 'Hina (Edudeen)',
    });
    expect(t.at(-1)).toMatchObject({ kind: 'created' });
    const titles = t.map((e) => e.title);
    expect(titles).toEqual(
      expect.arrayContaining([
        'Payment received',
        'Uzair Books: shipped',
        'Uzair Books: status → shipped',
        'Uzair Books: delivery attempt failed',
        'Put on hold',
        'Hold released',
        'Flagged: cod risk',
        'Staff note',
        'Delivery address changed',
        'Seller shipped',
      ]),
    );
    expect(titles.filter((x) => x === 'dup')).toHaveLength(0);
    expect(
      t.find((e) => e.title === 'Uzair Books: status → shipped')?.actor,
    ).toBe('Bilal');
    for (let i = 1; i < t.length; i++)
      expect(t[i - 1].at >= t[i].at).toBe(true);
  });
});
