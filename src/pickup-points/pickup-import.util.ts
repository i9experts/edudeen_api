import { PICKUP_COURIERS, PICKUP_FEE_MAX_PKR, type PickupCourier } from './schemas/pickup-point.schema';

/** One cleaned row ready to save. */
export interface CleanPickupRow {
  courier: PickupCourier | null;
  name: string;
  city: string;
  province: string;
  address: string;
  phone: string;
  hours: string;
  fee: number;
  notes: string;
  externalCode: string;
  lat: number | null;
  lng: number | null;
}

export const IMPORT_MAX_ROWS = 1000;

const strip = (v: unknown, max: number) =>
  (typeof v === 'string' || typeof v === 'number' ? String(v) : '')
    .replace(/<[^>]*>/g, '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

/** Accepts "TCS", "Leopards", "Leopard Courier", "PostEx", "Post Ex" ... */
export function parseCourier(v: unknown): PickupCourier | null | 'invalid' {
  const t = strip(v, 40).toLowerCase().replace(/[^a-z]/g, '');
  if (!t || t === 'edudeen' || t === 'partner' || t === 'own') return null;
  if (t.startsWith('tcs')) return 'tcs';
  if (t.startsWith('leopard')) return 'leopards';
  if (t.startsWith('postex')) return 'postex';
  return 'invalid';
}

const num = (v: unknown): number | null | 'bad' => {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : 'bad';
};

/**
 * Validates one imported row. Returns the cleaned row or a short reason. Never throws.
 * `defaultCourier` is used when the row has no courier column value.
 */
export function cleanImportRow(raw: Record<string, unknown>, defaultCourier: PickupCourier | null): { row?: CleanPickupRow; error?: string } {
  const courierRaw = raw.courier;
  const courier = courierRaw === undefined || courierRaw === null || courierRaw === '' ? defaultCourier : parseCourier(courierRaw);
  if (courier === 'invalid') return { error: 'Courier must be TCS, Leopards or PostEx' };

  const name = strip(raw.name, 80);
  const city = strip(raw.city, 60);
  const address = strip(raw.address, 200);
  if (name.length < 2) return { error: 'Name is missing' };
  if (city.length < 2) return { error: 'City is missing' };
  if (address.length < 5) return { error: 'Address is missing or too short' };

  const feeN = num(raw.fee);
  if (feeN === 'bad' || (feeN !== null && (!Number.isInteger(feeN) || feeN < 0 || feeN > PICKUP_FEE_MAX_PKR))) {
    return { error: `Fee must be a whole number from 0 to ${PICKUP_FEE_MAX_PKR}` };
  }
  const lat = num(raw.lat);
  const lng = num(raw.lng);
  if (lat === 'bad' || lng === 'bad') return { error: 'Latitude / longitude must be numbers' };
  if ((lat === null) !== (lng === null)) return { error: 'Give both latitude and longitude, or neither' };
  if (lat !== null && (lat < -90 || lat > 90)) return { error: 'Latitude must be between -90 and 90' };
  if (lng !== null && (lng < -180 || lng > 180)) return { error: 'Longitude must be between -180 and 180' };

  return {
    row: {
      courier,
      name,
      city,
      province: strip(raw.province, 60),
      address,
      phone: strip(raw.phone, 30),
      hours: strip(raw.hours, 120),
      fee: feeN ?? 0,
      notes: strip(raw.notes, 300),
      externalCode: strip(raw.externalCode ?? raw.code, 40),
      lat,
      lng,
    },
  };
}

/** Same office imported twice = one record: courier + code when a code exists, else courier + name + city. */
export function importKey(r: Pick<CleanPickupRow, 'courier' | 'externalCode' | 'name' | 'city'>): string {
  const c = r.courier ?? 'edudeen';
  return r.externalCode
    ? `${c}|code|${r.externalCode.toLowerCase()}`
    : `${c}|name|${r.name.toLowerCase()}|${r.city.toLowerCase()}`;
}

export { PICKUP_COURIERS };
