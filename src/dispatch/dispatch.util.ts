/**
 * Dispatch (seller "new order" alert → acknowledge → ready → pickup): pure rules, no I/O, so they are easy to test.
 *
 * One dispatch job per physical package (order + sellerOrder). Every store gets the ringing alert and the accept
 * step; packages Edudeen ships (fulfillmentMode 'platform') then go on to "ready for pickup" and a rider/courier
 * pickup (Phase 2 sets picked_up). Seller-shipped packages leave the flow when the seller ships them.
 */

export const DISPATCH_STATUSES = [
  'new',
  'acknowledged',
  'preparing',
  'ready',
  'picked_up',
  'cannot_fulfil',
  'closed',
] as const;
export type DispatchStatus = (typeof DISPATCH_STATUSES)[number];

/** Statuses a seller still has to act on (the alarm / board columns). */
export const OPEN_STATUSES: DispatchStatus[] = [
  'new',
  'acknowledged',
  'preparing',
  'ready',
  'cannot_fulfil',
];

export const CANNOT_FULFIL_REASONS = [
  'out_of_stock',
  'closed',
  'price_issue',
  'other',
] as const;
export type CannotFulfilReason = (typeof CANNOT_FULFIL_REASONS)[number];

export const READY_PRESETS = [
  '15',
  '30',
  '45',
  '60',
  '120',
  'tomorrow',
  'custom',
] as const;
export type ReadyPreset = (typeof READY_PRESETS)[number];

/** How many times a seller may move the ready time after accepting. */
export const MAX_READY_CHANGES = 3;
/** Furthest a custom ready time may be. */
export const MAX_READY_DAYS = 7;
/** Pakistan Standard Time: UTC+5, no daylight saving. Stores have no timezone field, so PKT is the store day. */
export const PKT_OFFSET_MIN = 5 * 60;
/** "Tomorrow" means the next store day at this local hour. */
export const TOMORROW_LOCAL_HOUR = 10;

export interface DispatchSettings {
  /** Minutes without acceptance before a second alert to the seller. */
  ackReminderMin: number;
  /** Minutes without acceptance before the account manager and dispatch team are alerted. */
  ackEscalateMin: number;
  /** Minutes past the promised ready time before the team is alerted. */
  readyLateMin: number;
}
export const DEFAULT_SETTINGS: DispatchSettings = {
  ackReminderMin: 5,
  ackEscalateMin: 10,
  readyLateMin: 15,
};

export function cleanSettings(
  input: Partial<Record<keyof DispatchSettings, unknown>>,
  base: DispatchSettings = DEFAULT_SETTINGS,
): DispatchSettings {
  const n = (v: unknown, fallback: number, min: number, max: number) => {
    const x = Math.round(Number(v));
    return Number.isFinite(x) && v !== null && v !== '' && v !== undefined
      ? Math.min(max, Math.max(min, x))
      : fallback;
  };
  const ackReminderMin = n(input.ackReminderMin, base.ackReminderMin, 1, 120);
  const ackEscalateMin = Math.max(
    ackReminderMin + 1,
    n(input.ackEscalateMin, base.ackEscalateMin, 2, 240),
  );
  const readyLateMin = n(input.readyLateMin, base.readyLateMin, 0, 240);
  return { ackReminderMin, ackEscalateMin, readyLateMin };
}

/** Which packages get a dispatch job: physical, not cancelled/refunded, and ready to be worked on. */
export function packageNeedsJob(
  order: {
    paymentType?: string;
    isPaid?: boolean;
    orderStatus?: string;
    isDelete?: boolean;
  },
  so: {
    fulfillmentType?: string;
    status?: string;
    isPaid?: boolean;
    items?: { type?: string }[];
  },
): boolean {
  if (order.isDelete) return false;
  if (order.orderStatus === 'cancelled') return false;
  const physical =
    so.fulfillmentType === 'physical' ||
    (so.items ?? []).some((i) => i?.type === 'physical');
  if (!physical) return false;
  if (!['pending', 'processing'].includes(String(so.status ?? 'pending')))
    return false;
  // Cash on delivery is worked on straight away; everything else once the money (or this package) is confirmed.
  return (
    order.paymentType === 'cash_on_delivery' || !!order.isPaid || !!so.isPaid
  );
}

/** The job a package should be closed to when the order moved on outside the dispatch flow (or null = leave it). */
export function closeStatusFor(
  job: { status: DispatchStatus; fulfillmentMode: string },
  so: { status?: string } | null,
): DispatchStatus | null {
  if (job.status === 'closed' || job.status === 'picked_up') return null;
  const s = String(so?.status ?? 'missing');
  if (s === 'cancelled' || s === 'refunded' || s === 'missing') return 'closed';
  if (['shipped', 'delivered', 'completed', 'partially_shipped'].includes(s)) {
    // Edudeen-shipped parcels that left are picked up (a courier booking / admin ship); seller-shipped ones are done.
    return job.fulfillmentMode === 'platform' ? 'picked_up' : 'closed';
  }
  return null;
}

const TRANSITIONS: Record<DispatchStatus, DispatchStatus[]> = {
  new: ['acknowledged', 'preparing', 'cannot_fulfil', 'closed'],
  acknowledged: ['preparing', 'ready', 'cannot_fulfil', 'closed', 'picked_up'],
  preparing: ['preparing', 'ready', 'cannot_fulfil', 'closed', 'picked_up'],
  ready: ['preparing', 'picked_up', 'closed'],
  cannot_fulfil: ['acknowledged', 'preparing', 'closed'],
  picked_up: [],
  closed: [],
};
export function canTransition(
  from: DispatchStatus,
  to: DispatchStatus,
): boolean {
  return TRANSITIONS[from]?.includes(to) ?? false;
}

/** Start of the next PKT day at TOMORROW_LOCAL_HOUR, as a UTC Date. */
export function tomorrowAt(
  now: Date,
  localHour = TOMORROW_LOCAL_HOUR,
  offsetMin = PKT_OFFSET_MIN,
): Date {
  const local = new Date(now.getTime() + offsetMin * 60_000);
  const y = local.getUTCFullYear();
  const m = local.getUTCMonth();
  const d = local.getUTCDate() + 1;
  return new Date(Date.UTC(y, m, d, localHour, 0, 0) - offsetMin * 60_000);
}

/**
 * Turns the seller's choice into a ready time. Presets are minutes from now; 'tomorrow' is the next day 10:00 PKT;
 * 'custom' must be in the future and within MAX_READY_DAYS. Throws a plain Error with a seller-readable message.
 */
export function resolveReadyBy(
  preset: string,
  custom: string | null | undefined,
  now: Date,
): Date {
  if (!(READY_PRESETS as readonly string[]).includes(preset))
    throw new Error('Choose when the order will be ready.');
  if (preset === 'tomorrow') return tomorrowAt(now);
  if (preset === 'custom') {
    const t = custom ? new Date(custom) : null;
    if (!t || Number.isNaN(t.getTime()))
      throw new Error('Choose a valid ready time.');
    if (t.getTime() < now.getTime() + 60_000)
      throw new Error('The ready time must be in the future.');
    if (t.getTime() > now.getTime() + MAX_READY_DAYS * 86_400_000)
      throw new Error(`The ready time must be within ${MAX_READY_DAYS} days.`);
    return t;
  }
  return new Date(now.getTime() + Number(preset) * 60_000);
}

export interface EscalationState {
  status: DispatchStatus;
  createdAt: Date | string;
  readyBy?: Date | string | null;
  remindedAt?: Date | string | null;
  escalatedAt?: Date | string | null;
  lateAlertAt?: Date | string | null;
}
export type EscalationAction = 'remind' | 'escalate' | 'late_ready';

/** What the minute job should do for a job now. Each action fires at most once (the service claims the field). */
export function escalationActions(
  job: EscalationState,
  now: Date,
  s: DispatchSettings = DEFAULT_SETTINGS,
): EscalationAction[] {
  const out: EscalationAction[] = [];
  const t = now.getTime();
  const age = (t - new Date(job.createdAt).getTime()) / 60_000;
  if (job.status === 'new') {
    if (!job.remindedAt && age >= s.ackReminderMin) out.push('remind');
    if (!job.escalatedAt && age >= s.ackEscalateMin) out.push('escalate');
  }
  if (
    (job.status === 'preparing' || job.status === 'acknowledged') &&
    job.readyBy &&
    !job.lateAlertAt
  ) {
    if (t >= new Date(job.readyBy).getTime() + s.readyLateMin * 60_000)
      out.push('late_ready');
  }
  return out;
}

/** Board column for a job. */
export function boardColumn(
  status: DispatchStatus,
): 'new' | 'preparing' | 'ready' | 'problem' | 'done' {
  if (status === 'new') return 'new';
  if (status === 'acknowledged' || status === 'preparing') return 'preparing';
  if (status === 'ready') return 'ready';
  if (status === 'cannot_fulfil') return 'problem';
  return 'done';
}

export const REASON_LABEL: Record<CannotFulfilReason, string> = {
  out_of_stock: 'Out of stock',
  closed: 'Shop closed',
  price_issue: 'Price problem',
  other: 'Other reason',
};
