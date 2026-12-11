/* eslint-disable prettier/prettier */
/**
 * Free delivery offer (pure rules): in the admin's cities (Karachi to start), an order of at least PKR 1,000 gets free
 * delivery when the buyer pays 40% online first (rest cash on delivery) or pays everything online. Edudeen pays the
 * delivery: the seller is still credited the fee.
 */

export interface DeliveryOfferSettings {
  enabled: boolean;
  /** City names as buyers type them ("Karachi"); compared without case, spaces or accents. */
  cities: string[];
  /** Items after discounts, before delivery, in PKR. */
  minOrderPKR: number;
  /** Share paid online first when the rest is cash on delivery. */
  advancePercent: number;
  /** After this the order goes ahead as normal cash on delivery and the delivery fee is charged. */
  payWithinHours: number;
}

export const DEFAULT_DELIVERY_OFFER: DeliveryOfferSettings = { enabled: false, cities: ['Karachi'], minOrderPKR: 1000, advancePercent: 40, payWithinHours: 24 };

export type OfferChoice = 'advance' | 'online';
export const ONLINE_METHODS = ['stripe', 'jazzcash', 'easypaisa', 'manual_bank_transfer', 'free', 'wallet'] as const;

const round2 = (n: number) => Math.round(n * 100) / 100;
const clamp = (n: unknown, lo: number, hi: number, dflt: number) => {
  const v = Number(n);
  return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : dflt;
};

/** Known spellings of a city (lower-case, no spaces) → its canonical key. */
const CITY_ALIASES: Record<string, string> = { khi: 'karachi', karachii: 'karachi', karachicity: 'karachi' };

export function cityKey(city: unknown): string {
  const k = (typeof city === 'string' ? city : '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z]/g, '');
  return CITY_ALIASES[k] ?? k;
}

export function cityIn(city: unknown, cities: string[]): boolean {
  const k = cityKey(city);
  return !!k && cities.some((c) => cityKey(c) === k);
}

export function normaliseSettings(raw: any): DeliveryOfferSettings {
  const d = DEFAULT_DELIVERY_OFFER;
  const cities = Array.isArray(raw?.cities)
    ? [...new Set((raw.cities as unknown[]).map((c) => (typeof c === 'string' ? c : '').trim().slice(0, 60)).filter((c) => cityKey(c).length >= 3))].slice(0, 30)
    : d.cities;
  return {
    enabled: raw?.enabled === true,
    cities,
    minOrderPKR: Math.round(clamp(raw?.minOrderPKR, 0, 1_000_000, d.minOrderPKR)),
    advancePercent: Math.round(clamp(raw?.advancePercent, 10, 100, d.advancePercent)),
    payWithinHours: Math.round(clamp(raw?.payWithinHours, 1, 168, d.payWithinHours)),
  };
}

export interface Eligibility {
  eligible: boolean;
  /** Why not (shown to the buyer), null when eligible. */
  reason: 'off' | 'city' | 'minimum' | 'no_delivery' | null;
  /** How much more (PKR) to reach the minimum; 0 when reached. */
  shortByPKR: number;
}

export function eligibility(s: DeliveryOfferSettings, input: { city: string | null | undefined; subtotalPKR: number; hasPhysical: boolean }): Eligibility {
  if (!s.enabled) return { eligible: false, reason: 'off', shortByPKR: 0 };
  if (!input.hasPhysical) return { eligible: false, reason: 'no_delivery', shortByPKR: 0 };
  if (!cityIn(input.city, s.cities)) return { eligible: false, reason: 'city', shortByPKR: 0 };
  const short = Math.max(0, Math.ceil(s.minOrderPKR - (Number(input.subtotalPKR) || 0)));
  if (short > 0) return { eligible: false, reason: 'minimum', shortByPKR: short };
  return { eligible: true, reason: null, shortByPKR: 0 };
}

export interface ShipLine { storeId: string; fee: number; giftWrapFee?: number; offerWaived?: number; [k: string]: unknown }

/** The delivery part of a line (gift wrapping is never free). */
export const deliveryPart = (l: ShipLine) => round2(Math.max(0, (Number(l.fee) || 0) - (Number(l.giftWrapFee) || 0)));

/** Makes every line's delivery free and remembers what was waived. Lines already waived stay as they are. */
export function waiveLines<T extends ShipLine>(lines: T[]): T[] {
  return lines.map((l) => {
    if ((Number(l.offerWaived) || 0) > 0) return l;
    const waived = deliveryPart(l);
    return waived > 0 ? { ...l, fee: round2((Number(l.fee) || 0) - waived), offerWaived: waived } : l;
  });
}

/** Puts the waived delivery back on every line. */
export function restoreLines<T extends ShipLine>(lines: T[]): T[] {
  return lines.map((l) => {
    const w = Number(l.offerWaived) || 0;
    if (!(w > 0)) return l;
    const { offerWaived: _w, ...rest } = l;
    void _w;
    return { ...rest, fee: round2((Number(l.fee) || 0) + w) } as T;
  });
}

export function lineTotals(lines: ShipLine[], subtotal: number) {
  const shippingFee = round2(lines.reduce((s, l) => s + (Number(l.fee) || 0), 0));
  const waived = round2(lines.reduce((s, l) => s + (Number(l.offerWaived) || 0), 0));
  return { shippingFee, waived, totalAmount: round2((Number(subtotal) || 0) + shippingFee) };
}

/** Which payment methods keep the free delivery for a choice. */
export function methodAllowed(choice: OfferChoice, method: string): boolean {
  if ((ONLINE_METHODS as readonly string[]).includes(method)) return true;
  return choice === 'advance' && method === 'cash_on_delivery';
}

/** The part paid online first (whole rupees in PKR, else 2 decimals). */
export function advanceAmount(total: number, percent: number, currency: string): number {
  const v = (Number(total) || 0) * (Math.min(100, Math.max(0, percent)) / 100);
  return String(currency).toUpperCase() === 'PKR' ? Math.round(v) : round2(v);
}
