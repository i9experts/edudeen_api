/* eslint-disable prettier/prettier */
import { POSTEX_BASE, parseTrack, type PostexTrack } from './postex.util';

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{
  status: number; ok: boolean; headers: { get(name: string): string | null };
  json(): Promise<any>; arrayBuffer(): Promise<ArrayBuffer>;
}>;

export interface PostexAddress { addressCode: string; address: string; cityName: string; contactPersonName: string; phone1: string; phone2: string }
export interface PostexPayout { settled: boolean; settlementDate: string | null; upfrontPaymentDate: string | null; cprNumber1: string | null; reservePaymentDate: string | null; cprNumber2: string | null }

const TIMEOUT_MS = 20_000;

export class PostexError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

/**
 * PostEx merchant API client (one Edudeen account, token from POSTEX_API_TOKEN). Every call sends the `token` header.
 * Errors come back as PostexError with PostEx's own message.
 */
export class PostexClient {
  constructor(private readonly token: string, private readonly fetcher: FetchLike = fetch as unknown as FetchLike) {}

  get configured() { return !!this.token; }

  private async call(method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown, binary = false): Promise<any> {
    if (!this.token) throw new PostexError('PostEx is not set up (POSTEX_API_TOKEN missing)', 0);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    try {
      const url = path.startsWith('http') ? path : `${POSTEX_BASE}${path}`;
      const res = await this.fetcher(url, {
        method,
        headers: { token: this.token, Accept: binary ? 'application/pdf, application/json' : 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: ctrl.signal,
      });
      const type = res.headers.get('content-type') ?? '';
      if (binary && res.ok && !type.includes('json')) return Buffer.from(await res.arrayBuffer());
      const j = await res.json().catch(() => ({}));
      const code = String(j?.statusCode ?? res.status);
      if (!res.ok || code !== '200') throw new PostexError(String(j?.statusMessage ?? j?.message ?? `PostEx error ${res.status}`).slice(0, 200), res.status);
      return j;
    } catch (e: any) {
      if (e instanceof PostexError) throw e;
      throw new PostexError(e?.name === 'AbortError' ? 'PostEx did not answer in time' : `PostEx could not be reached: ${e?.message ?? 'error'}`, 0);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Cities PostEx delivers to (guide 3.1). */
  async deliveryCities(): Promise<string[]> {
    const read = (j: any): string[] => {
      const raw = j?.dist ?? j?.data ?? j;
      const list: any[] = Array.isArray(raw) ? raw : Array.isArray(raw?.cities) ? raw.cities : [];
      return [...new Set(list
        .filter((c) => typeof c === 'string' || (c?.isDeliveryCity !== false && String(c?.isDeliveryCity) !== 'false'))
        .map((c) => (typeof c === 'string' ? c : String(c?.operationalCityName ?? c?.cityName ?? c?.name ?? '')).trim())
        .filter(Boolean))].sort();
    };
    const typed = read(await this.call('GET', '/v2/get-operational-city?operationalCityType=Delivery'));
    // Some accounts answer the filtered call with an empty list: ask for every operational city instead.
    return typed.length ? typed : read(await this.call('GET', '/v2/get-operational-city'));
  }

  /** Pickup / return addresses on the account (guide 3.2). */
  async addresses(): Promise<PostexAddress[]> {
    const j = await this.call('GET', '/v1/get-merchant-address');
    const list: any[] = Array.isArray(j?.dist) ? j.dist : [];
    return list.map((a) => ({
      addressCode: String(a?.addressCode ?? ''), address: String(a?.address ?? ''), cityName: String(a?.cityName ?? ''),
      contactPersonName: String(a?.contactPersonName ?? ''), phone1: String(a?.phone1 ?? ''), phone2: String(a?.phone2 ?? ''),
    })).filter((a) => a.addressCode);
  }

  /** Registers a pickup address (guide 3.3, addressTypeId 2 = pickup). */
  async createPickupAddress(a: { address: string; cityName: string; contactPersonName: string; phone1: string; phone2: string }): Promise<void> {
    await this.call('POST', '/v2/create-merchant-address', { ...a, addressTypeId: 2 });
  }

  /** Bulk tracking (guide 3.9). */
  async track(trackingNumbers: string[]): Promise<PostexTrack[]> {
    if (!trackingNumbers.length) return [];
    const q = trackingNumbers.map((t) => encodeURIComponent(t)).join(',');
    const j = await this.call('GET', `/v1/track-bulk-order?trackingNumber=${q}`);
    const list: any[] = Array.isArray(j?.dist) ? j.dist : [];
    return list.map((r) => parseTrack(r)).filter((t): t is PostexTrack => !!t);
  }

  /** Airway bills PDF, at most 10 (guide 3.10). */
  async airwayBills(trackingNumbers: string[]): Promise<Buffer> {
    return this.call('GET', `/v1/get-invoice?trackingNumbers=${trackingNumbers.map((t) => encodeURIComponent(t)).join(',')}`, undefined, true);
  }

  /** Load sheet PDF for the rider handover (guide 3.7). */
  async loadSheet(trackingNumbers: string[], pickupAddress?: string | null): Promise<Buffer> {
    return this.call('POST', '/v2/generate-load-sheet', { trackingNumbers, ...(pickupAddress ? { pickupAddress } : {}) }, true);
  }

  /** Cancels a booking that has not been picked up (guide 3.13). */
  async cancel(trackingNumber: string): Promise<void> {
    await this.call('PUT', '/v1/cancel-order', { trackingNumber });
  }

  /** After a failed attempt: 1 = return, 2 = retry (guide 3.11; note the documented path is /service/, not /services/). */
  async shipperAdvice(trackingNumber: string, statusId: 1 | 2, remarks: string): Promise<void> {
    await this.call('PUT', 'https://api.postex.pk/service/integration/api/order/v2/save-shipper-advice', { trackingNumber, statusId, remarks });
  }

  /** Whether PostEx has paid out the COD cash of a parcel (guide 3.14). */
  async payout(trackingNumber: string): Promise<PostexPayout> {
    const j = await this.call('GET', `/v1/payment-status/${encodeURIComponent(trackingNumber)}`);
    const d = j?.dist ?? {};
    const s = (v: unknown) => ((typeof v === 'string' || typeof v === 'number') && String(v).trim() !== '' ? String(v) : null);
    return {
      settled: d?.settle === true || String(d?.settle) === 'true',
      settlementDate: s(d?.settlementDate), upfrontPaymentDate: s(d?.upfrontPaymentDate), cprNumber1: s(d?.cprNumber_1),
      reservePaymentDate: s(d?.reservePaymentDate), cprNumber2: s(d?.cprNumber_2),
    };
  }
}
