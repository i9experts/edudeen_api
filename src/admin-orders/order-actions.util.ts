/**
 * Pure rules for the admin order console actions (hold, address edit, reopen, delivery problems) and the order
 * timeline. Kept free of Nest / Mongo so every rule is unit-tested on its own.
 */

const SHIPPED_ON = ['shipped', 'delivered', 'completed'];

export const FLAG_KINDS = ['suspicious', 'fraud', 'cod_risk', 'other'] as const;
export const COD_OUTCOMES = [
  'confirmed',
  'no_answer',
  'refused',
  'wrong_number',
] as const;
export const MANUAL_REFUND_METHODS = [
  'cash',
  'bank_transfer',
  'jazzcash',
  'easypaisa',
  'other',
] as const;

/** Why an order can't be put on hold, or null. */
export function holdBlockedReason(order: any): string | null {
  if (!order) return 'Order not found';
  if (order.orderStatus === 'cancelled') return 'This order is cancelled';
  if (order.orderStatus === 'completed') return 'This order is completed';
  if (order.adminHold?.onHold) return 'This order is already on hold';
  const open = (order.sellerOrders ?? []).filter(
    (so: any) => !['cancelled', 'completed'].includes(so.status),
  );
  if (!open.length) return 'Nothing left to hold on this order';
  return null;
}

// ── Shipping address ────────────────────────────────────────────────────────────
export interface AddressInput {
  recipientName?: unknown;
  phoneNumber?: unknown;
  addressLine1?: unknown;
  addressLine2?: unknown;
  city?: unknown;
  state?: unknown;
  zipCode?: unknown;
  country?: unknown;
}
export interface CleanAddress {
  recipientName: string;
  phoneNumber: string;
  addressLine1: string;
  addressLine2: string | null;
  city: string;
  state: string;
  zipCode: string;
  country: string | null;
}

/** Why the shipping address can no longer be changed, or null. */
export function addressEditBlockedReason(order: any): string | null {
  if (!order) return 'Order not found';
  if (['cancelled', 'completed'].includes(order.orderStatus))
    return `This order is ${order.orderStatus}`;
  const physical = (order.sellerOrders ?? []).filter(
    (so: any) => so.fulfillmentType !== 'digital' && so.status !== 'cancelled',
  );
  if (!physical.length) return 'This order has nothing to ship';
  if (physical.some((so: any) => SHIPPED_ON.includes(so.status)))
    return 'A package has already shipped — the courier has the old address';
  if (physical.some((so: any) => so.shipment?.trackingNumber))
    return 'A courier is already booked with the old address — cancel that booking first';
  return null;
}

const text = (v: unknown, max: number) =>
  typeof v === 'string' ? v.trim().replace(/\s+/g, ' ').slice(0, max) : '';

/** Cleans and validates a new shipping address; throws a plain Error with a user-facing message. */
export function cleanAddress(
  input: AddressInput,
  current: Partial<CleanAddress> | null,
): CleanAddress {
  const pick = (k: keyof AddressInput, max: number) =>
    input[k] === undefined
      ? text((current as any)?.[k] ?? '', max)
      : text(input[k], max);
  const out: CleanAddress = {
    recipientName: pick('recipientName', 80),
    phoneNumber: pick('phoneNumber', 24),
    addressLine1: pick('addressLine1', 160),
    addressLine2: pick('addressLine2', 160) || null,
    city: pick('city', 60),
    state: pick('state', 60),
    zipCode: pick('zipCode', 16),
    country: (pick('country', 3) || '').toUpperCase() || null,
  };
  if (out.recipientName.length < 2) throw new Error('Enter the recipient name');
  if (!/^\+?[0-9][0-9 -]{6,22}$/.test(out.phoneNumber))
    throw new Error('Enter a valid phone number');
  if (out.addressLine1.length < 5) throw new Error('Enter the street address');
  if (out.city.length < 2) throw new Error('Enter the city');
  if (!out.state) throw new Error('Enter the province / state');
  if (!out.zipCode) throw new Error('Enter the postal code');
  if (out.country && !/^[A-Z]{2}$/.test(out.country))
    throw new Error('Country must be a 2-letter code, e.g. PK');
  return out;
}

/** "field: old → new" lines for the timeline. */
export function addressChanges(
  before: Partial<CleanAddress> | null,
  after: CleanAddress,
): string[] {
  const label: Record<keyof CleanAddress, string> = {
    recipientName: 'Recipient',
    phoneNumber: 'Phone',
    addressLine1: 'Address',
    addressLine2: 'Address line 2',
    city: 'City',
    state: 'Province',
    zipCode: 'Postal code',
    country: 'Country',
  };
  return (Object.keys(label) as (keyof CleanAddress)[])
    .filter(
      (k) => String((before as any)?.[k] ?? '') !== String(after[k] ?? ''),
    )
    .map(
      (k) =>
        `${label[k]}: ${String((before as any)?.[k] ?? '—') || '—'} → ${String(after[k] ?? '—') || '—'}`,
    );
}

// ── Reopen a cancelled order ────────────────────────────────────────────────────
export const REOPEN_WINDOW_DAYS = 30;

/** Why a cancelled order can't be reopened, or null. Reopening is only safe while no money has moved. */
export function reopenBlockedReason(
  order: any,
  now = new Date(),
): string | null {
  if (!order) return 'Order not found';
  if (order.orderStatus !== 'cancelled')
    return 'Only a cancelled order can be reopened';
  if (order.paymentType === 'free')
    return 'Free orders are not reopened — the buyer can claim again';
  if (
    order.isPaid ||
    (order.sellerOrders ?? []).some((so: any) => so.isPaid === true)
  )
    return 'This order was paid — create a new order instead of reopening it';
  if (['paid', 'refunded', 'partially_paid'].includes(order.paymentStatus))
    return 'Money moved on this order — create a new order instead';
  if (order.giftCardCode)
    return 'A gift card was used and has been given back — create a new order instead';
  const items = (order.sellerOrders ?? []).flatMap((so: any) => so.items ?? []);
  if (
    items.some(
      (i: any) => i.status === 'refunded' || (i.refundedAmount ?? 0) > 0,
    )
  )
    return 'Part of this order was refunded — create a new order instead';
  if (
    (order.sellerOrders ?? []).some((so: any) =>
      (so.deliveryIssues ?? []).some(
        (d: any) => d.kind === 'returned_to_sender',
      ),
    )
  )
    return 'A package came back to the seller — create a new order instead';
  const cancelledAt = Math.max(
    0,
    ...(order.sellerOrders ?? []).map((so: any) =>
      so.cancelledAt ? new Date(so.cancelledAt).getTime() : 0,
    ),
  );
  const ref =
    cancelledAt || (order.updatedAt ? new Date(order.updatedAt).getTime() : 0);
  if (ref && now.getTime() - ref > REOPEN_WINDOW_DAYS * 86_400_000)
    return `Cancelled more than ${REOPEN_WINDOW_DAYS} days ago — create a new order instead`;
  return null;
}

// ── Delivery problems ───────────────────────────────────────────────────────────
export function deliveryIssueBlockedReason(
  so: any,
  kind: 'failed_attempt' | 'rescheduled' | 'returned_to_sender',
): string | null {
  if (!so) return 'Package not found';
  if (so.fulfillmentType === 'digital')
    return 'Digital packages are not delivered by courier';
  if (so.status !== 'shipped')
    return kind === 'returned_to_sender'
      ? 'Only a package that is out with the courier can come back to the seller'
      : 'Only a shipped package can have a delivery problem';
  return null;
}

/** Status of the whole order once its packages changed (same derivation as the seller status update). */
export function deriveOrderStatus(statuses: string[], current: string): string {
  const live = statuses.filter((s) => s !== 'cancelled');
  if (!statuses.length) return current;
  if (!live.length) return 'cancelled';
  if (live.every((s) => s === 'completed')) return 'completed';
  if (live.some((s) => ['shipped', 'delivered'].includes(s)))
    return 'partially_shipped';
  if (live.every((s) => s === 'processing')) return 'processing';
  if (live.every((s) => s === 'pending')) return 'pending';
  return current;
}

// ── Timeline ────────────────────────────────────────────────────────────────────
export interface TimelineEntry {
  at: string;
  kind: string;
  title: string;
  detail?: string | null;
  actor?: string | null;
  internal?: boolean;
  storeId?: string | null;
}

const iso = (d: unknown): string | null => {
  if (!d) return null;
  const t = new Date(d as any);
  return Number.isNaN(t.getTime()) ? null : t.toISOString();
};

/**
 * One time-ordered list of everything that happened to an order: lifecycle dates stored on the order, courier
 * scans, team actions, holds, flags, COD calls, delivery problems, refunds, staff notes, console actions and the
 * activity log. `names` maps actor ids to display names.
 */
export function buildTimeline(input: {
  order: any;
  storeNames?: Map<string, string>;
  events?: any[];
  refunds?: any[];
  notes?: any[];
  activity?: any[];
  names?: Map<string, string>;
}): TimelineEntry[] {
  const { order } = input;
  const who = (id: unknown) =>
    id ? (input.names?.get(String(id as string)) ?? null) : null;
  const store = (id: unknown) => input.storeNames?.get(String(id)) ?? 'Store';
  const out: TimelineEntry[] = [];
  const push = (e: Omit<TimelineEntry, 'at'> & { at: unknown }) => {
    const at = iso(e.at);
    if (at) out.push({ ...e, at });
  };

  push({
    at: order.createdAt,
    kind: 'created',
    title: 'Order placed',
    detail: `${order.currency ?? ''} ${order.totalAmount ?? ''}`.trim(),
  });
  if (order.paidAt)
    push({ at: order.paidAt, kind: 'paid', title: 'Payment received' });
  for (const so of order.sellerOrders ?? []) {
    const s = store(so.storeId);
    if (so.shippedAt)
      push({
        at: so.shippedAt,
        kind: 'shipped',
        title: `${s}: shipped`,
        detail: so.tracking?.trackingNumber
          ? `${so.tracking.carrier ?? 'Courier'} ${so.tracking.trackingNumber}`
          : null,
        storeId: so.storeId,
      });
    if (so.deliveredAt)
      push({
        at: so.deliveredAt,
        kind: 'delivered',
        title: `${s}: delivered`,
        storeId: so.storeId,
      });
    if (so.buyerConfirmedAt)
      push({ at: so.buyerConfirmedAt, kind: 'buyer_confirmed', title: `${s}: buyer confirmed receipt`, storeId: so.storeId });
    if (so.notReceivedAt)
      push({
        at: so.notReceivedAt,
        kind: 'not_received',
        title: `${s}: buyer reported NOT received${so.notReceivedResolvedAt ? ' (later resolved)' : ''}`,
        detail: so.notReceivedReason ?? null,
        storeId: so.storeId,
      });
    if (so.cancelledAt)
      push({
        at: so.cancelledAt,
        kind: 'cancelled',
        title: `${s}: cancelled`,
        detail: so.cancelReason ?? null,
        storeId: so.storeId,
      });
    for (const t of so.trackingEvents ?? [])
      push({
        at: t.at,
        kind: 'courier',
        title: `${s}: courier — ${t.status ?? 'update'}`,
        detail: [t.description, t.location].filter(Boolean).join(' · ') || null,
        storeId: so.storeId,
      });
    for (const a of so.staffActions ?? [])
      push({
        at: a.at,
        kind: 'team',
        title: `${s}: ${String(a.action ?? '')
          .replace(/^status:/, 'status → ')
          .replace(/_/g, ' ')}`,
        actor: who(a.staffId),
        internal: true,
        storeId: so.storeId,
      });
    for (const d of so.deliveryIssues ?? []) {
      const label =
        d.kind === 'failed_attempt'
          ? 'delivery attempt failed'
          : d.kind === 'rescheduled'
            ? 'delivery rescheduled'
            : 'returned to sender';
      push({
        at: d.at,
        kind: 'delivery',
        title: `${s}: ${label}`,
        detail:
          [
            d.reason,
            d.rescheduledFor
              ? `new date ${iso(d.rescheduledFor)?.slice(0, 10)}`
              : null,
            d.note,
          ]
            .filter(Boolean)
            .join(' · ') || null,
        actor: who(d.by),
        storeId: so.storeId,
      });
    }
  }
  if (order.adminHold?.heldAt)
    push({
      at: order.adminHold.heldAt,
      kind: 'hold',
      title: 'Put on hold',
      detail: order.adminHold.reason ?? null,
      actor: who(order.adminHold.heldBy),
      internal: true,
    });
  if (order.adminHold?.releasedAt)
    push({
      at: order.adminHold.releasedAt,
      kind: 'hold',
      title: 'Hold released',
      actor: who(order.adminHold.releasedBy),
      internal: true,
    });
  for (const f of order.adminFlags ?? [])
    push({
      at: f.at,
      kind: 'flag',
      title: `Flagged: ${String(f.kind).replace('_', ' ')}`,
      detail: f.note ?? null,
      actor: who(f.by),
      internal: true,
    });
  for (const c of order.codConfirmations ?? [])
    push({
      at: c.at,
      kind: 'cod_call',
      title: `COD call: ${String(c.outcome).replace('_', ' ')}`,
      detail: c.note ?? null,
      actor: who(c.by),
      internal: true,
    });
  for (const r of input.refunds ?? []) {
    for (const h of r.history ?? []) {
      const step = String(h.status ?? 'update').replace(/_/g, ' ');
      const money =
        h.status === 'approved' && r.buyerRefundAmount != null
          ? `${r.buyerRefundAmount} ${r.buyerRefundCurrency ?? ''}`.trim()
          : null;
      push({
        at: h.at,
        kind: 'refund',
        title: `Refund ${step}`,
        detail:
          [money, h.status === 'requested' ? r.reason : h.note]
            .filter(Boolean)
            .join(' · ') || null,
        actor: who(h.by),
        storeId: r.storeId,
      });
    }
  }
  for (const n of input.notes ?? [])
    push({
      at: n.createdAt,
      kind: 'note',
      title: 'Staff note',
      detail: n.text ?? null,
      actor: n.authorName ?? who(n.authorId),
      internal: true,
    });
  // Hold / flag / COD call / delivery entries above come from the order itself, so console events for those are skipped.
  const fromOrder = new Set([
    'hold',
    'release',
    'flag',
    'cod_call',
    'failed_attempt',
    'rescheduled',
    'returned_to_sender',
  ]);
  for (const e of input.events ?? []) {
    if (fromOrder.has(e.type)) continue;
    push({
      at: e.createdAt,
      kind: e.type,
      title: e.message ?? e.type,
      detail: e.data?.detail ?? null,
      actor: who(e.actorId),
      internal: e.internal !== false,
    });
  }
  for (const a of input.activity ?? []) {
    if (String(a.action ?? '').startsWith('admin_order_')) continue; // already in the console events
    push({
      at: a.createdAt,
      kind: 'activity',
      title: a.description ?? a.action,
      actor: a.actorName ?? who(a.actorId),
      internal: true,
      storeId: a.storeId && a.storeId !== 'platform' ? a.storeId : null,
    });
  }
  return out.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
}
