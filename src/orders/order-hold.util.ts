/**
 * Admin order hold (Edudeen team, order console): while set, nobody moves the order on to shipped / delivered /
 * completed or books a courier for it. Sellers see that it is on hold and the seller-facing note, never the
 * internal reason or risk flags.
 */
export interface HoldLike {
  adminHold?: {
    onHold?: boolean;
    sellerNote?: string | null;
    heldAt?: Date | string | null;
  } | null;
}

export const isOnHold = (order: HoldLike | null | undefined): boolean =>
  order?.adminHold?.onHold === true;

/** Package statuses a hold freezes (moving to these is blocked). */
export const HOLD_BLOCKED_STATUSES = ['shipped', 'delivered', 'completed'];

export function holdBlockReason(
  order: HoldLike | null | undefined,
  targetStatus: string,
): string | null {
  if (!isOnHold(order) || !HOLD_BLOCKED_STATUSES.includes(targetStatus))
    return null;
  return "This order is on hold by the Edudeen team — don't ship it yet. It can move on once the hold is released.";
}

/** What a seller may see about a hold. */
export function sellerHoldView(
  order: HoldLike | null | undefined,
): { since: Date | string | null; note: string | null } | null {
  if (!isOnHold(order)) return null;
  return {
    since: order!.adminHold!.heldAt ?? null,
    note: order!.adminHold!.sellerNote ?? null,
  };
}
