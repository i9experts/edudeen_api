/* eslint-disable prettier/prettier */
import type { NormalizedStatus } from '../courier.types';

/**
 * PostEx merchant API (guide v4.1.9): pure helpers. PostEx sends no webhooks, so Edudeen reads statuses on a schedule.
 */

export const POSTEX_BASE = 'https://api.postex.pk/services/integration/api/order';

/** PostEx limits: airway bills are generated for at most 10 tracking numbers per call. */
export const AIRWAY_BILL_MAX = 10;
/** Bulk tracking batch (no documented limit; kept small so one slow call never stalls the run). */
export const TRACK_BATCH = 25;
/** A delivered COD parcel still unpaid after this many days is flagged. */
export const PAYOUT_OVERDUE_DAYS = 10;

/** Shipper advice: 1 = return the parcel, 2 = try delivering again. */
export const ADVICE_STATUS_ID = { return: 1, retry: 2 } as const;

/** transactionStatusHistory message codes (guide 3.8.3). */
const CODE_STATUS: Record<string, NormalizedStatus> = {
  '0001': 'booked', // At merchant's warehouse
  '0002': 'returned',
  '0003': 'in_transit', // At PostEx warehouse
  '0004': 'out_for_delivery', // Package on route
  '0005': 'delivered',
  '0006': 'returned',
  '0007': 'returned',
  '0008': 'in_transit', // Delivery under review
  '0013': 'failed', // Attempt made: <reason>
};

/** Order status names (guide 3.15) -> our normalised set. */
export function mapPostexStatus(raw: string | null | undefined): NormalizedStatus {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s) return 'unknown';
  if (s === 'unbooked' || s === 'booked') return 'booked';
  if (s.includes('picked by postex')) return 'picked_up';
  if (s.includes('en-route to postex') || s === 'postex warehouse' || s.includes('delivery under review')) return 'in_transit';
  if (s.includes('out for delivery')) return 'out_for_delivery';
  if (s === 'delivered') return 'delivered';
  if (s.includes('attempt')) return 'failed';
  if (s.includes('return')) return 'returned'; // Returned, Out For Return
  if (s === 'expired' || s.includes('un-assigned')) return 'failed';
  return 'unknown';
}

export function mapPostexCode(code: string | null | undefined): NormalizedStatus {
  return CODE_STATUS[String(code ?? '').trim()] ?? 'unknown';
}

export interface PostexTrack {
  trackingNumber: string;
  transactionStatus: string | null;
  history: { message: string; code: string | null }[];
  orderPickupDate: string | null;
  orderDeliveryDate: string | null;
}

/** One tracking response (single or bulk item) in a tolerant shape. */
export function parseTrack(raw: any, fallbackTn?: string): PostexTrack | null {
  const t = raw?.trackingResponse ?? raw;
  const tn = String(t?.trackingNumber ?? raw?.trackingNumber ?? fallbackTn ?? '').trim();
  if (!tn) return null;
  const hist: any[] = Array.isArray(t?.transactionStatusHistory) ? t.transactionStatusHistory : [];
  return {
    trackingNumber: tn,
    transactionStatus: t?.transactionStatus ? String(t.transactionStatus) : null,
    history: hist.map((h) => ({ message: String(h?.transactionStatusMessage ?? '').trim(), code: h?.transactionStatusMessageCode ? String(h.transactionStatusMessageCode) : null })),
    orderPickupDate: t?.orderPickupDate ? String(t.orderPickupDate) : null,
    orderDeliveryDate: t?.orderDeliveryDate ? String(t.orderDeliveryDate) : null,
  };
}

/** The status to apply now: the current transactionStatus, else the last history code. */
export function currentStatus(t: PostexTrack): { status: NormalizedStatus; description: string; attemptReason: string | null } {
  const last = t.history[t.history.length - 1];
  let status = mapPostexStatus(t.transactionStatus);
  if (status === 'unknown' && last) status = mapPostexCode(last.code);
  const description = (t.transactionStatus || last?.message || 'Status update').slice(0, 300);
  const attemptText = [...t.history].reverse().find((h) => h.code === '0013' || /attempt/i.test(h.message))?.message ?? null;
  const attemptReason = status === 'failed' && attemptText ? attemptText.replace(/^attempt made:?\s*/i, '').trim() || null : null;
  return { status, description, attemptReason };
}

/** Lower-case, letters only, with common short forms ("Khi" = Karachi). */
const CITY_ALIASES: Record<string, string> = {
  khi: 'karachi', lhr: 'lahore', isb: 'islamabad', isl: 'islamabad', rwp: 'rawalpindi', pindi: 'rawalpindi',
  fsd: 'faisalabad', lyallpur: 'faisalabad', mul: 'multan', pew: 'peshawar', hyd: 'hyderabad', qta: 'quetta', skt: 'sialkot', guj: 'gujranwala',
};
export function cityKey(c: unknown): string {
  const k = (typeof c === 'string' ? c : '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z]/g, '');
  return CITY_ALIASES[k] ?? k;
}

/** PostEx's own spelling of the buyer's city (exact key match, else a unique prefix match), or null. */
export function matchPostexCity(city: string | null | undefined, cities: string[]): string | null {
  const k = cityKey(city);
  if (!k || !cities.length) return null;
  const exact = cities.find((c) => cityKey(c) === k);
  if (exact) return exact;
  const pref = cities.filter((c) => { const ck = cityKey(c); return ck.length >= 4 && (ck.startsWith(k) || k.startsWith(ck)); });
  return pref.length === 1 ? pref[0] : null;
}

export function chunk<T>(list: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

export function isOverdue(deliveredAt: Date | string | null | undefined, now = new Date()): boolean {
  if (!deliveredAt) return false;
  return now.getTime() - new Date(deliveredAt).getTime() > PAYOUT_OVERDUE_DAYS * 86_400_000;
}
