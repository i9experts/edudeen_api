/**
 * Refund amounts per order line, from the order's own stored figures only (never live prices).
 *
 * `totalPrice` on an order item is what the buyer paid for the line AFTER any gift card share; the gift card share
 * (`giftCardDiscountUSD`, stored in the order currency) goes back onto the card separately. So a refund of `qty`
 * units of a line is:
 *   - amount (to the card / cash / bank, and debited from the seller): totalPrice × qty / quantity
 *   - giftCardShare (restored to the gift card):                        giftCardDiscountUSD × qty / quantity
 * The last units of a line take whatever is left, so rounding never leaves a few paisa unrefunded or over-refunds.
 */
export interface RefundableItem {
  _id: unknown;
  name?: string;
  type?: string;
  quantity: number;
  totalPrice: number;
  refundedAmount?: number | null;
  refundedQuantity?: number | null;
  giftCardDiscountUSD?: number | null;
  status?: string | null;
}

export interface RefundLine {
  itemId: string;
  name: string;
  type: string;
  /** Units refunded by this request. */
  quantity: number;
  /** Units on the line. */
  lineQuantity: number;
  amount: number;
  giftCardShare: number;
  /** True when this request refunds everything left on the line (the item becomes 'refunded'). */
  completesLine: boolean;
}

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

/** Units on a line (a line always has at least one; very old rows may lack the field). */
const lineUnits = (item: RefundableItem) =>
  Math.max(1, Math.floor(Number(item.quantity) || 1));

/** Units of the line already refunded (older orders only have refundedAmount; a fully refunded line counts as all units). */
export function unitsRefunded(item: RefundableItem): number {
  const q = lineUnits(item);
  if (item.status === 'refunded') return q;
  const byQty = Math.max(0, Math.floor(Number(item.refundedQuantity) || 0));
  if (byQty > 0) return Math.min(q, byQty);
  const total = Number(item.totalPrice) || 0;
  return total > 0 && (Number(item.refundedAmount) || 0) >= total ? q : 0;
}

/**
 * Lines for a refund of `requested` (itemId → units; a missing or too-large unit count = the whole remainder).
 * Throws a plain Error (callers turn it into a 400) for unknown items or lines with nothing left.
 */
export function computeRefundLines(
  items: RefundableItem[],
  requested: { itemId: string; quantity?: number | null }[],
): RefundLine[] {
  const byId = new Map(items.map((i) => [String(i._id), i]));
  const seen = new Set<string>();
  return requested.map((r) => {
    const id = String(r.itemId);
    if (seen.has(id)) throw new Error('The same item is listed twice');
    seen.add(id);
    const item = byId.get(id);
    if (!item)
      throw new Error('One or more items were not found on this package');
    const lineQty = lineUnits(item);
    const doneQty = unitsRefunded(item);
    const leftQty = Math.max(0, lineQty - doneQty);
    const total = Number(item.totalPrice) || 0;
    const leftAmount = round2(
      Math.max(0, total - (Number(item.refundedAmount) || 0)),
    );
    const gcTotal = Number(item.giftCardDiscountUSD) || 0;
    if (leftQty <= 0 || (leftAmount <= 0 && gcTotal <= 0 && total > 0))
      throw new Error(`Nothing left to refund on "${item.name ?? 'item'}"`);
    const want = r.quantity == null ? leftQty : Math.floor(Number(r.quantity));
    if (!(want >= 1))
      throw new Error(`Choose at least 1 unit of "${item.name ?? 'item'}"`);
    const qty = Math.min(want, leftQty);
    const completes = qty >= leftQty;
    const gcDone = round2((gcTotal * doneQty) / lineQty);
    const amount = completes
      ? leftAmount
      : Math.min(leftAmount, round2((total * qty) / lineQty));
    const giftCardShare = completes
      ? round2(Math.max(0, gcTotal - gcDone))
      : round2((gcTotal * qty) / lineQty);
    return {
      itemId: id,
      name: item.name ?? 'Item',
      type: item.type ?? 'physical',
      quantity: qty,
      lineQuantity: lineQty,
      amount,
      giftCardShare,
      completesLine: completes,
    };
  });
}

export const sumAmounts = (lines: RefundLine[]) =>
  round2(lines.reduce((s, l) => s + l.amount, 0));
export const sumGiftCard = (lines: RefundLine[]) =>
  round2(lines.reduce((s, l) => s + l.giftCardShare, 0));
