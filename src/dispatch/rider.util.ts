import { cashAfterAdvance } from '../trust/trust.util';
/**
 * Dispatch Phase 2 — Edudeen riders and courier pickups: pure rules (no I/O), tested in rider.spec.ts.
 *
 * A dispatch job (one package Edudeen ships) gets a pickup method: one of Edudeen's own riders, or a courier booking
 * (TCS / Leopards / PostEx, via the couriers module). A rider then walks the job through these steps in the Rider
 * app; picked_up and delivered drive the package's own status through the existing order paths.
 */

export const PICKUP_METHODS = ['rider', 'courier'] as const;
export type PickupMethod = (typeof PICKUP_METHODS)[number];

export const RIDER_STATUSES = [
  'assigned',
  'accepted',
  'en_route_to_seller',
  'arrived_at_seller',
  'picked_up',
  'en_route_to_buyer',
  'delivered',
  'failed_delivery',
  'returned',
] as const;
export type RiderStatus = (typeof RIDER_STATUSES)[number];

/** Steps a rider still has work on (their job list and the board's "On the way" column). */
export const RIDER_ACTIVE: RiderStatus[] = [
  'assigned',
  'accepted',
  'en_route_to_seller',
  'arrived_at_seller',
  'picked_up',
  'en_route_to_buyer',
  'failed_delivery',
];

/** Rider-app actions and the step each one moves to. */
/** After pickup and before the parcel is delivered or back with the seller: the board's "Out for delivery" view. */
export const RIDER_ON_THE_ROAD: RiderStatus[] = [
  'picked_up',
  'en_route_to_buyer',
  'failed_delivery',
];
/** Before pickup: a closed (cancelled) order takes the job off the rider's list. */
export const RIDER_BEFORE_PICKUP: RiderStatus[] = [
  'assigned',
  'accepted',
  'en_route_to_seller',
  'arrived_at_seller',
];

export const RIDER_ACTIONS = {
  accept: 'accepted',
  start: 'en_route_to_seller',
  arrive: 'arrived_at_seller',
  pickup: 'picked_up',
  depart: 'en_route_to_buyer',
  deliver: 'delivered',
  fail: 'failed_delivery',
  return: 'returned',
} as const satisfies Record<string, RiderStatus>;
export type RiderAction = keyof typeof RIDER_ACTIONS;

const RIDER_TRANSITIONS: Record<RiderStatus, RiderStatus[]> = {
  assigned: ['accepted'],
  accepted: ['en_route_to_seller', 'arrived_at_seller'],
  en_route_to_seller: ['arrived_at_seller'],
  arrived_at_seller: ['picked_up'],
  picked_up: ['en_route_to_buyer', 'delivered', 'failed_delivery'],
  en_route_to_buyer: ['delivered', 'failed_delivery'],
  // A failed attempt can be retried, or the parcel taken back to the seller.
  failed_delivery: ['en_route_to_buyer', 'delivered', 'returned'],
  delivered: [],
  returned: [],
};
export function riderCanTransition(
  from: RiderStatus | null | undefined,
  to: RiderStatus,
): boolean {
  return !!from && (RIDER_TRANSITIONS[from]?.includes(to) ?? false);
}

/** Before pickup a rider may hand a job back (decline / unassign); after pickup the parcel is with them. */
export function riderCanBeUnassigned(
  status: RiderStatus | null | undefined,
): boolean {
  return (
    !status ||
    [
      'assigned',
      'accepted',
      'en_route_to_seller',
      'arrived_at_seller',
    ].includes(status)
  );
}

/** Dispatch statuses a rider/courier can be assigned on: the seller has accepted the order (or it is ready). */
export function canAssignPickup(
  dispatchStatus: string,
  fulfillmentMode: string,
): string | null {
  if (fulfillmentMode !== 'platform')
    return 'Only packages Edudeen ships get an Edudeen pickup. This seller ships it themselves.';
  if (dispatchStatus === 'new')
    return 'The seller has not accepted this order yet. Accept it for them first, or wait.';
  if (['picked_up', 'closed', 'cannot_fulfil'].includes(dispatchStatus))
    return 'This order is no longer waiting for a pickup.';
  return null;
}

/** 4 digits, from any random integer source (the service passes crypto.randomInt). */
export function makePickupCode(randomInt: (max: number) => number): string {
  return String(randomInt(10_000)).padStart(4, '0');
}
export const isPickupCode = (v: unknown): v is string =>
  typeof v === 'string' && /^\d{4}$/.test(v.trim());

/**
 * Pickup proof: the code the seller reads out, or a photo of the parcel being handed over. Returns null when
 * accepted, or a rider-readable reason.
 */
export function pickupProofProblem(
  expectedCode: string | null,
  body: { code?: unknown; photoUrl?: unknown },
): string | null {
  const code = typeof body.code === 'string' ? body.code.trim() : '';
  if (code) {
    if (!isPickupCode(code)) return 'The pickup code has 4 digits.';
    return expectedCode && code === expectedCode
      ? null
      : 'That pickup code is wrong. Ask the seller to read it again from their order screen.';
  }
  if (isHttpsUrl(body.photoUrl)) return null;
  return 'Enter the 4-digit pickup code from the seller, or take a photo of the parcel.';
}

export function isHttpsUrl(v: unknown): v is string {
  if (typeof v !== 'string' || v.length > 600) return false;
  try {
    return new URL(v).protocol === 'https:';
  } catch {
    return false;
  }
}

/** Optional location snapshot from the phone; anything out of range is dropped. */
export function cleanGeo(body: { lat?: unknown; lng?: unknown }): {
  lat: number | null;
  lng: number | null;
} {
  const lat = Number(body?.lat);
  const lng = Number(body?.lng);
  if (
    body?.lat == null ||
    body?.lng == null ||
    !Number.isFinite(lat) ||
    !Number.isFinite(lng) ||
    Math.abs(lat) > 90 ||
    Math.abs(lng) > 180
  ) {
    return { lat: null, lng: null };
  }
  return { lat: Math.round(lat * 1e6) / 1e6, lng: Math.round(lng * 1e6) / 1e6 };
}

/**
 * Cash the rider collects for this package: the same rule the courier booking uses (one seller on the order: the
 * whole order total; several sellers: this package's own amount). 0 when the order is not unpaid cash on delivery.
 */
export function codDueFor(
  order: {
    paymentType?: string;
    isPaid?: boolean;
    totalAmount?: number;
    sellerOrders?: unknown[];
  },
  so: { isPaid?: boolean; codAmount?: number; subtotal?: number; advancePaid?: number },
): number {
  if (
    order.paymentType !== 'cash_on_delivery' ||
    order.isPaid ||
    so.isPaid === true
  )
    return 0;
  const single = (order.sellerOrders?.length ?? 1) <= 1;
  const v = single
    ? Number(order.totalAmount)
    : Number(so.codAmount) > 0
      ? Number(so.codAmount)
      : Number(so.subtotal);
  // An advance paid online (Trust & Safety) is not collected again at the door.
  return cashAfterAdvance(Math.round(Number.isFinite(v) ? v : 0), so.advancePaid);
}

/** Collected cash matches what was due (rupee rounding tolerance). */
export const codMatches = (due: number, collected: number) =>
  Math.abs(Math.round(due) - Math.round(collected)) <= 1;

export const firstName = (name: string | null | undefined) =>
  String(name ?? '')
    .trim()
    .split(/\s+/)[0] || 'your rider';

/** What the buyer's order page shows for a rider step (first name only, never the rider's phone). */
export function buyerTrackingText(
  status: RiderStatus,
  riderName: string | null,
  note?: string | null,
): string | null {
  const n = firstName(riderName);
  switch (status) {
    case 'assigned':
      return `Edudeen rider ${n} will collect your parcel from the seller`;
    case 'picked_up':
      return `Picked up from the seller by Edudeen rider ${n}`;
    case 'en_route_to_buyer':
      return `Out for delivery with ${n}`;
    case 'delivered':
      return 'Delivered';
    case 'failed_delivery':
      return `Delivery attempt failed${note ? `: ${note}` : ''}. ${n} will try again or contact you`;
    case 'returned':
      return 'The parcel is being returned to the seller';
    default:
      return null;
  }
}

// ── Rider suggestions ────────────────────────────────────────────────────────
export interface RiderCandidate {
  adminId: string;
  name: string;
  city: string | null;
  availability: 'available' | 'busy' | 'offline';
  active: boolean;
}
/** Active riders for a job: same city first, then available before busy before offline, then fewest open jobs. */
export function suggestRiders<T extends RiderCandidate>(
  riders: T[],
  openJobs: Map<string, number>,
  city: string | null,
): (T & { openJobs: number; sameCity: boolean })[] {
  const c = String(city ?? '')
    .trim()
    .toLowerCase();
  const rank = { available: 0, busy: 1, offline: 2 } as const;
  return riders
    .filter((r) => r.active)
    .map((r) => ({
      ...r,
      openJobs: openJobs.get(r.adminId) ?? 0,
      sameCity:
        !!c &&
        String(r.city ?? '')
          .trim()
          .toLowerCase() === c,
    }))
    .sort(
      (a, b) =>
        Number(b.sameCity) - Number(a.sameCity) ||
        rank[a.availability] - rank[b.availability] ||
        a.openJobs - b.openJobs ||
        a.name.localeCompare(b.name),
    );
}

// ── Rider cash wallet ────────────────────────────────────────────────────────
export const WALLET_TYPES = [
  'cod_collected',
  'seller_payment',
  'handover',
  'adjustment',
] as const;
export type WalletType = (typeof WALLET_TYPES)[number];
export const WALLET_STATUSES = ['pending', 'posted', 'rejected'] as const;
export type WalletStatus = (typeof WALLET_STATUSES)[number];

export interface WalletEntryLike {
  type: WalletType;
  amount: number; // always positive
  direction?: 'in' | 'out' | null; // adjustments only
  status: WalletStatus;
  currency?: string | null;
  createdAt?: Date | string;
}

/** Signed effect on the cash the rider holds. */
export function walletDelta(e: WalletEntryLike): number {
  const a = Math.abs(Number(e.amount) || 0);
  if (e.type === 'cod_collected') return a;
  if (e.type === 'seller_payment' || e.type === 'handover') return -a;
  return e.direction === 'in' ? a : -a;
}

const r2 = (n: number) => Math.round(n * 100) / 100;

/** Cash the rider should hold (posted entries) and handovers waiting for the office to confirm. */
export function walletBalance(entries: WalletEntryLike[]): {
  balance: number;
  pendingHandover: number;
} {
  let balance = 0;
  let pendingHandover = 0;
  for (const e of entries) {
    if (e.status === 'posted') balance += walletDelta(e);
    else if (e.status === 'pending' && e.type === 'handover')
      pendingHandover += Math.abs(Number(e.amount) || 0);
  }
  return { balance: r2(balance), pendingHandover: r2(pendingHandover) };
}

/** Pakistan day (UTC+5) of a timestamp, as YYYY-MM-DD. */
export const pktDay = (d: Date | string) =>
  new Date(new Date(d).getTime() + 5 * 3_600_000).toISOString().slice(0, 10);

/** Per-day totals (posted entries) for the wallet screen. Newest day first. */
export function dailySummary(entries: WalletEntryLike[]) {
  const days = new Map<
    string,
    {
      day: string;
      collected: number;
      paidToSellers: number;
      handedOver: number;
      adjustments: number;
      net: number;
    }
  >();
  for (const e of entries) {
    if (e.status !== 'posted' || !e.createdAt) continue;
    const day = pktDay(e.createdAt);
    const row = days.get(day) ?? {
      day,
      collected: 0,
      paidToSellers: 0,
      handedOver: 0,
      adjustments: 0,
      net: 0,
    };
    const a = Math.abs(Number(e.amount) || 0);
    if (e.type === 'cod_collected') row.collected += a;
    else if (e.type === 'seller_payment') row.paidToSellers += a;
    else if (e.type === 'handover') row.handedOver += a;
    else row.adjustments += walletDelta(e);
    row.net += walletDelta(e);
    days.set(day, row);
  }
  return [...days.values()]
    .map((d) => ({
      ...d,
      collected: r2(d.collected),
      paidToSellers: r2(d.paidToSellers),
      handedOver: r2(d.handedOver),
      adjustments: r2(d.adjustments),
      net: r2(d.net),
    }))
    .sort((a, b) => b.day.localeCompare(a.day));
}

export interface PostingContext {
  riderId: string;
  riderName: string | null;
  fxRate: number; // base (PKR) per 1 unit of the entry's currency
  baseCurrency: string;
  customer?: { id: string; name?: string | null } | null;
  store?: { id: string; name?: string | null } | null;
  bankAccount?: string | null; // handover
  contraAccount?: string | null; // adjustment
}

/**
 * Journal lines for a wallet entry (docs/accounting-posting-rules.md section 14):
 *  - cod_collected:  Dr Cash with riders (1130) / Cr COD receivable (1110) — the sale journal debited 1110 for COD orders
 *  - seller_payment: Dr Seller payables (2000) / Cr Cash with riders     — Phase 3 (paying the seller at pickup)
 *  - handover:       Dr Bank (chosen) / Cr Cash with riders
 *  - adjustment out: Dr contra (default Advances to staff 1300) / Cr Cash with riders (cash short)
 *  - adjustment in:  Dr Cash with riders / Cr contra (default Other income 4800) (cash over)
 */
export function walletPostingLines(e: WalletEntryLike, ctx: PostingContext) {
  const cur = String(e.currency || ctx.baseCurrency).toUpperCase();
  const original = r2(Math.abs(Number(e.amount) || 0));
  const base = r2(original * (ctx.fxRate || 1));
  const rider = {
    type: 'employee' as const,
    id: ctx.riderId,
    name: ctx.riderName ?? null,
  };
  const fx = {
    currency: cur,
    amountOriginal: original,
    fxRate: ctx.fxRate || 1,
  };
  const cash = (side: 'debit' | 'credit', description: string) => ({
    accountCode: '1130',
    [side]: base,
    party: rider,
    description,
    ...fx,
  });
  switch (e.type) {
    case 'cod_collected':
      return [
        cash('debit', 'Cash on delivery collected by the rider'),
        {
          accountCode: '1110',
          credit: base,
          party: ctx.customer?.id
            ? {
                type: 'customer' as const,
                id: ctx.customer.id,
                name: ctx.customer.name ?? null,
              }
            : null,
          description: 'COD received from the buyer',
          ...fx,
        },
      ];
    case 'seller_payment':
      return [
        {
          accountCode: '2000',
          debit: base,
          party: ctx.store?.id
            ? {
                type: 'seller' as const,
                id: ctx.store.id,
                name: ctx.store.name ?? null,
              }
            : null,
          storeId: ctx.store?.id ?? null,
          description: 'Paid to the seller in cash at pickup',
          ...fx,
        },
        cash('credit', 'Cash paid to the seller by the rider'),
      ];
    case 'handover':
      return [
        {
          accountCode: ctx.bankAccount || '1010',
          debit: base,
          description: 'Rider cash handed in',
          ...fx,
        },
        cash('credit', 'Cash handed in at the office'),
      ];
    case 'adjustment':
      return e.direction === 'in'
        ? [
            cash('debit', 'Rider cash over'),
            {
              accountCode: ctx.contraAccount || '4800',
              credit: base,
              description: 'Rider cash over',
              ...fx,
            },
          ]
        : [
            {
              accountCode: ctx.contraAccount || '1300',
              debit: base,
              party: rider,
              description: 'Rider cash short',
              ...fx,
            },
            cash('credit', 'Rider cash short'),
          ];
    default:
      return [];
  }
}

export const WALLET_SOURCE: Record<
  WalletType,
  'rider_cod' | 'rider_seller_payment' | 'rider_handover' | 'rider_adjustment'
> = {
  cod_collected: 'rider_cod',
  seller_payment: 'rider_seller_payment',
  handover: 'rider_handover',
  adjustment: 'rider_adjustment',
};
