import { sellerOrdersActionFilter } from '../store-dashboard/action-items.util';

/**
 * The Edudeen team's "delivery exceptions" queue: three read-only views over existing order fields.
 * Nothing is stored for them; they only filter. Same rules the seller side already uses, so counts agree.
 */
export type ExceptionView = 'late_dispatch' | 'not_received' | 'pickup_uncollected';
export const EXCEPTION_VIEWS: ExceptionView[] = ['late_dispatch', 'not_received', 'pickup_uncollected'];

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
  return {
    and: [{ deliveryType: 'pickup', sellerOrders: { $elemMatch: { 'pickupHandover.expiredAt': { $ne: null }, 'pickupHandover.collectedAt': null } } }],
    top: {},
  };
}
