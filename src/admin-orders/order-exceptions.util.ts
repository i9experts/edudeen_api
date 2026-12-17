import { sellerOrdersActionFilter } from '../store-dashboard/action-items.util';
import { autoCompleteDays } from '../orders/auto-complete.util';

/**
 * The Edudeen team's "delivery exceptions" queue: three read-only views over existing order fields.
 * Nothing is stored for them; they only filter. Same rules the seller side already uses, so counts agree.
 */
export type ExceptionView = 'late_dispatch' | 'not_received' | 'pickup_uncollected' | 'completion_blocked';
export const EXCEPTION_VIEWS: ExceptionView[] = ['late_dispatch', 'not_received', 'pickup_uncollected', 'completion_blocked'];

/**
 * Extra Mongo conditions for an exception view, to be ANDed into the order list filter.
 * - late_dispatch: a paid / COD physical package past its ship-by moment (same filter as the seller's "Overdue"),
 *   not an order the Edudeen team itself has on hold (the seller cannot ship those).
 * - not_received: the buyer reported a delivered package as not received and it is still open.
 * - pickup_uncollected: a pickup parcel whose collection deadline passed without collection.
 */
export function exceptionViewFilter(view: ExceptionView, now: Date = new Date()): { and: Record<string, any>[]; top: Record<string, any> } {
  if (view === 'late_dispatch') {
    const f = sellerOrdersActionFilter(null, 'overdue', now);
    const { $and, ...top } = f;
    return { and: [...$and, { 'adminHold.onHold': { $ne: true } }], top };
  }
  if (view === 'not_received') {
    return { and: [{ sellerOrders: { $elemMatch: { notReceivedAt: { $ne: null }, notReceivedResolvedAt: null } } }], top: {} };
  }
  if (view === 'completion_blocked') {
    // Paid, delivered physical packages that are past the auto-complete wait and STILL not completed:
    // something (hold, report, return, refund request) is holding them. Read-only; the auto-complete job decides.
    const cutoff = new Date(now.getTime() - autoCompleteDays() * 86_400_000);
    return {
      and: [
        { paymentStatus: { $ne: 'refunded' }, $or: [{ isPaid: true }, { 'sellerOrders.isPaid': true }] },
        { sellerOrders: { $elemMatch: { status: 'delivered', fulfillmentType: { $in: ['physical', 'mixed'] }, deliveredAt: { $lte: cutoff } } } },
      ],
      top: {},
    };
  }
  return {
    and: [{ deliveryType: 'pickup', sellerOrders: { $elemMatch: { 'pickupHandover.expiredAt': { $ne: null }, 'pickupHandover.collectedAt': null } } }],
    top: {},
  };
}
