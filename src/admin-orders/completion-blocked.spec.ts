import { exceptionViewFilter, EXCEPTION_VIEWS } from './order-exceptions.util';

describe('completion_blocked exception view', () => {
  const now = new Date('2026-12-20T10:00:00Z');

  it('is one of the exception views (counts + list use the same list)', () => {
    expect(EXCEPTION_VIEWS).toContain('completion_blocked');
  });

  it('asks for paid, delivered physical packages older than the 7-day wait, not refunded', () => {
    const f = exceptionViewFilter('completion_blocked', now);
    const s = JSON.stringify(f.and);
    expect(s).toContain('"paymentStatus":{"$ne":"refunded"}');
    expect(s).toContain('"isPaid":true');
    expect(s).toContain('"status":"delivered"');
    expect(s).toContain('"physical","mixed"');
    const cutoff = f.and[1].sellerOrders.$elemMatch.deliveredAt.$lte as Date;
    expect(cutoff.getTime()).toBe(now.getTime() - 7 * 86_400_000);
    expect(f.top).toEqual({});
  });
});
