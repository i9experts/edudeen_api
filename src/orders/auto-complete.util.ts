/**
 * Auto-complete of a DELIVERED, PAID physical package (Phase 5, owner decision "Option A"):
 *  - the buyer presses "Received" -> the package completes at once;
 *  - or `AUTO_COMPLETE_DAYS` (default 7) pass after `deliveredAt` with no open problem -> the package completes by itself.
 * "Completed" is the SAME state the seller can already set by hand, so the ledger credit is the existing one
 * (`recordSaleDurable`, idempotent per order + store). Pure rules here; the service does the atomic write.
 */

export const AUTO_COMPLETE_DAYS_DEFAULT = 7;
const DAY_MS = 86_400_000;

type Item = { returnStatus?: string | null };
type Pkg = {
  status?: string | null;
  fulfillmentType?: string | null;
  isPaid?: boolean | null;
  deliveredAt?: Date | string | null;
  notReceivedAt?: Date | string | null;
  notReceivedResolvedAt?: Date | string | null;
  items?: Item[] | null;
};
type OrderLike = { isPaid?: boolean | null; paymentStatus?: string | null; adminHold?: { onHold?: boolean } | null };

/** Days to wait after delivery (env AUTO_COMPLETE_DAYS, 1-30; anything else = 7). */
export function autoCompleteDays(env: Record<string, string | undefined> = process.env): number {
  const n = Number(env.AUTO_COMPLETE_DAYS);
  return Number.isInteger(n) && n >= 1 && n <= 30 ? n : AUTO_COMPLETE_DAYS_DEFAULT;
}

/** The moment a delivered, paid physical package completes by itself (null when it never will). */
export function autoCompleteAt(order: OrderLike, so: Pkg, days = autoCompleteDays()): Date | null {
  if (so.status !== 'delivered' || !so.deliveredAt) return null;
  if (so.fulfillmentType !== 'physical' && so.fulfillmentType !== 'mixed') return null;
  if (!(order.isPaid || so.isPaid === true)) return null;
  const t = new Date(so.deliveredAt).getTime();
  return Number.isFinite(t) ? new Date(t + days * DAY_MS) : null;
}

/**
 * Reason the package may NOT be completed now, or null when it may.
 * `byBuyer` = the buyer just confirmed receipt: no waiting time needed. Everything else applies to both paths.
 */
export function autoCompleteBlockReason(
  order: OrderLike,
  so: Pkg | undefined | null,
  now: Date = new Date(),
  opts: { byBuyer?: boolean; days?: number } = {},
): string | null {
  if (!so) return 'Package not found.';
  if (so.status !== 'delivered') return 'Only a delivered package can be completed.';
  if (so.fulfillmentType !== 'physical' && so.fulfillmentType !== 'mixed') return 'Only physical packages complete automatically.';
  if (!(order.isPaid || so.isPaid === true)) return 'The package is not paid.';
  if (order.paymentStatus === 'refunded') return 'The order was refunded.';
  if (order.adminHold?.onHold) return 'The order is on hold.';
  if (so.notReceivedAt && !so.notReceivedResolvedAt) return 'The buyer reported the package as not received.';
  if ((so.items ?? []).some((i) => i.returnStatus === 'requested' || i.returnStatus === 'approved')) return 'A return is in progress.';
  if (!opts.byBuyer) {
    const due = autoCompleteAt(order, so, opts.days);
    if (!due) return 'No delivery date.';
    if (due.getTime() > now.getTime()) return 'The waiting time has not passed yet.';
  }
  return null;
}
