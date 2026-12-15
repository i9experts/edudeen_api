/**
 * Buyer feedback on a delivered package ("Received" / "Not received") and the buyer-facing order status.
 * Pure functions, shared by the service (to refuse) and the serializers (to show/hide the buttons), so the
 * two can never disagree. Nothing here touches money or changes a package status.
 */

/** A buyer can report "not received" for this long after the package was marked delivered. */
export const NOT_RECEIVED_WINDOW_DAYS = 14;
export const NOT_RECEIVED_REASON_MIN = 10;
export const NOT_RECEIVED_REASON_MAX = 500;

type Pkg = {
  status?: string | null;
  fulfillmentType?: string | null;
  deliveredAt?: Date | string | null;
  cancelledAt?: Date | string | null;
  buyerConfirmedAt?: Date | string | null;
  notReceivedAt?: Date | string | null;
  notReceivedResolvedAt?: Date | string | null;
};
type OrderLike = { isFreeClaim?: boolean | null; deliveryType?: string | null; orderStatus?: string | null };

const DAY_MS = 86_400_000;

/**
 * The status a buyer should see. Stored `orderStatus` has no "delivered" value, so an order whose every
 * live package is delivered stays `partially_shipped` there. Display only: nothing is written back.
 */
export function buyerOrderStatus(orderStatus: string, packages: Pkg[] | null | undefined): string {
  if (orderStatus !== 'partially_shipped') return orderStatus;
  const live = (packages ?? []).filter((p) => p.status !== 'cancelled');
  if (!live.length) return orderStatus;
  // Every package is on its way and none is left behind: that is "shipped", not "partially shipped".
  if (live.every((p) => p.status === 'shipped')) return 'shipped';
  const allDone = live.every((p) => p.status === 'delivered' || p.status === 'completed');
  return allDone && live.some((p) => p.status === 'delivered') ? 'delivered' : orderStatus;
}

function baseBlock(order: OrderLike, so: Pkg | undefined | null): string | null {
  if (!so) return 'Package not found.';
  if (order.isFreeClaim) return 'Free items are available instantly in your Library.';
  if (so.fulfillmentType !== 'physical') return 'Digital items do not need a delivery confirmation.';
  if (so.cancelledAt || so.status === 'cancelled') return 'This package was cancelled.';
  if (order.deliveryType === 'pickup') return 'This order is collected from a pickup point.';
  if (so.status !== 'delivered' && so.status !== 'completed') return 'This package has not been delivered yet.';
  return null;
}

export function isNotReceivedOpen(so: Pkg): boolean {
  return !!so.notReceivedAt && !so.notReceivedResolvedAt;
}

/** Reason the buyer may NOT confirm receipt, or null when allowed. */
export function confirmReceivedBlockReason(order: OrderLike, so: Pkg | undefined | null): string | null {
  const base = baseBlock(order, so);
  if (base) return base;
  if (so!.buyerConfirmedAt) return 'You already confirmed this package.';
  return null;
}

/** Reason the buyer may NOT report "not received", or null when allowed. */
export function notReceivedBlockReason(order: OrderLike, so: Pkg | undefined | null, now = new Date()): string | null {
  const base = baseBlock(order, so);
  if (base) return base;
  if (so!.buyerConfirmedAt) return 'You already confirmed that you received this package.';
  if (isNotReceivedOpen(so!)) return 'You already reported this package as not received.';
  if (so!.deliveredAt) {
    const t = new Date(so!.deliveredAt).getTime();
    if (Number.isFinite(t) && now.getTime() - t > NOT_RECEIVED_WINDOW_DAYS * DAY_MS) {
      return `Not-received reports can only be made within ${NOT_RECEIVED_WINDOW_DAYS} days of delivery. Please contact support.`;
    }
  }
  return null;
}

/** Flags the buyer UI follows (one source of truth: the same rules the API enforces). */
export function buyerFeedbackFlags(order: OrderLike, so: Pkg, now = new Date()) {
  return {
    canConfirmReceived: confirmReceivedBlockReason(order, so) === null,
    canReportNotReceived: notReceivedBlockReason(order, so, now) === null,
    buyerConfirmedAt: so.buyerConfirmedAt ?? null,
    notReceivedAt: so.notReceivedAt ?? null,
    notReceivedOpen: isNotReceivedOpen(so),
  };
}

/** Trimmed, tag-free reason; throws a plain message (caller turns it into a 400). */
export function cleanNotReceivedReason(raw: unknown): string {
  const text = String(raw ?? '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  if (text.length < NOT_RECEIVED_REASON_MIN) {
    throw new Error(`Please tell us what happened (at least ${NOT_RECEIVED_REASON_MIN} characters).`);
  }
  if (text.length > NOT_RECEIVED_REASON_MAX) {
    throw new Error(`Please keep it under ${NOT_RECEIVED_REASON_MAX} characters.`);
  }
  return text;
}
