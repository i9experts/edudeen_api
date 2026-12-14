import { randomInt, timingSafeEqual } from 'crypto';

/**
 * Pickup-point handover of one package: the parcel reaches the point ("ready"), the buyer gets a 6-digit collection
 * code and a deadline, the Edudeen team checks the code when the buyer collects, and a parcel left too long is
 * flagged so the seller can take it back. Pure rules shared by the service and the serializers.
 * Record only: nothing here moves money, changes a package status, restocks or refunds.
 */

export const PICKUP_HOLD_DAYS_DEFAULT = 7;
export const PICKUP_MAX_CODE_TRIES = 5;
export const PICKUP_LOCK_MINUTES = 15;

const DAY_MS = 86_400_000;

export type PickupHandover = {
  readyAt?: Date | string | null;
  deadlineAt?: Date | string | null;
  codeEnc?: string | null;
  codeTries?: number | null;
  lockedUntil?: Date | string | null;
  collectedAt?: Date | string | null;
  expiredAt?: Date | string | null;
  returnedAt?: Date | string | null;
};
type Pkg = { status?: string | null; fulfillmentType?: string | null; cancelledAt?: Date | string | null; pickupHandover?: PickupHandover | null };
type OrderLike = { deliveryType?: string | null; isFreeClaim?: boolean | null };

/** Days a parcel is held at the point (env PICKUP_HOLD_DAYS, 1-30). */
export function pickupHoldDays(env: Record<string, string | undefined> = process.env): number {
  const n = Number(env.PICKUP_HOLD_DAYS);
  return Number.isInteger(n) && n >= 1 && n <= 30 ? n : PICKUP_HOLD_DAYS_DEFAULT;
}

export function generatePickupCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, '0');
}

export function pickupCodeMatches(expected: string, given: unknown): boolean {
  const a = Buffer.from(String(expected));
  const b = Buffer.from(String(given ?? '').trim());
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Reason the package cannot be marked "ready at the point", or null when it can. */
export function pickupReadyBlockReason(order: OrderLike, so: Pkg | undefined | null): string | null {
  if (!so) return 'Package not found.';
  if (order.deliveryType !== 'pickup') return 'This order is not a pickup-point order.';
  if (so.fulfillmentType !== 'physical') return 'Only physical packages are collected from a pickup point.';
  if (so.cancelledAt || so.status === 'cancelled') return 'This package was cancelled.';
  if (so.status !== 'shipped') return 'Mark the package as shipped first.';
  const h = so.pickupHandover;
  if (h?.collectedAt) return 'The buyer already collected this package.';
  if (h?.returnedAt) return 'This package was already returned to the seller.';
  if (h?.readyAt) return 'This package is already marked ready for collection.';
  return null;
}

/** Reason the code cannot be checked now, or null when it can. */
export function pickupCollectBlockReason(order: OrderLike, so: Pkg | undefined | null, now = new Date()): string | null {
  if (!so) return 'Package not found.';
  if (order.deliveryType !== 'pickup') return 'This order is not a pickup-point order.';
  const h = so.pickupHandover;
  if (!h?.readyAt) return 'This package is not marked ready for collection yet.';
  if (h.collectedAt) return 'This package was already collected.';
  if (h.returnedAt) return 'This package was already returned to the seller.';
  if (h.lockedUntil && new Date(h.lockedUntil).getTime() > now.getTime()) {
    return 'Too many wrong codes. Try again in a few minutes.';
  }
  return null;
}

/** Reason the seller cannot record "returned to me", or null when allowed (only after the deadline passed). */
export function pickupReturnBlockReason(order: OrderLike, so: Pkg | undefined | null, now = new Date()): string | null {
  if (!so) return 'Package not found.';
  if (order.deliveryType !== 'pickup') return 'This order is not a pickup-point order.';
  const h = so.pickupHandover;
  if (!h?.readyAt) return 'This package was never marked ready for collection.';
  if (h.collectedAt) return 'The buyer already collected this package.';
  if (h.returnedAt) return 'This package was already recorded as returned.';
  const deadline = h.deadlineAt ? new Date(h.deadlineAt).getTime() : NaN;
  if (!Number.isFinite(deadline) || deadline > now.getTime()) return 'The collection deadline has not passed yet.';
  return null;
}

/** Plain state for the UI. */
export function pickupState(h: PickupHandover | null | undefined, now = new Date()): 'none' | 'ready' | 'collected' | 'expired' | 'returned' {
  if (!h?.readyAt) return 'none';
  if (h.collectedAt) return 'collected';
  if (h.returnedAt) return 'returned';
  const deadline = h.deadlineAt ? new Date(h.deadlineAt).getTime() : NaN;
  if (h.expiredAt || (Number.isFinite(deadline) && deadline <= now.getTime())) return 'expired';
  return 'ready';
}

/** What a package carries for the SELLER / admin: state and dates, never the code. */
export function publicPickupView(order: OrderLike, so: Pkg, now = new Date()) {
  if (order.deliveryType !== 'pickup') return null;
  const h = so.pickupHandover;
  return {
    state: pickupState(h, now),
    readyAt: h?.readyAt ?? null,
    deadlineAt: h?.deadlineAt ?? null,
    collectedAt: h?.collectedAt ?? null,
    returnedAt: h?.returnedAt ?? null,
    canMarkReady: pickupReadyBlockReason(order, so) === null,
    canRecordReturn: pickupReturnBlockReason(order, so, now) === null,
  };
}

export { DAY_MS as PICKUP_DAY_MS };
