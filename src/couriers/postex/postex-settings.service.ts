/* eslint-disable prettier/prettier */
import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { PostexSettingsDoc } from './postex.schemas';
import { PostexClient, PostexError, type FetchLike, type PostexAddress } from './postex.client';
import { matchPostexCity } from './postex.util';

const DAY = 86_400_000;
const clip = (v: unknown, n: number) => (typeof v === 'string' ? v.trim().slice(0, n) : '');

export interface PostexSetup {
  configured: boolean;
  pickupAddressCode: string | null;
  pickupAddress: string | null;
  pickupCity: string | null;
  cities: string[];
  citiesAt: Date | null;
  lastTrackAt: Date | null;
  lastPayoutAt: Date | null;
  lastError: string | null;
}

/**
 * Edudeen's PostEx account setup: the API token (POSTEX_API_TOKEN, Railway only), the warehouse pickup address and
 * PostEx's own city names. No dependency on orders, so the booking code can use it.
 */
@Injectable()
export class PostexSettingsService {
  private readonly logger = new Logger('PostEx');
  private cache: { at: number; value: PostexSetup } | null = null;
  /** Tests swap the network. */
  fetcher: FetchLike | undefined;

  constructor(@InjectModel(PostexSettingsDoc.name) private readonly model: Model<PostexSettingsDoc>) {}

  client(): PostexClient {
    const token = (process.env.POSTEX_API_TOKEN ?? '').trim();
    return this.fetcher ? new PostexClient(token, this.fetcher) : new PostexClient(token);
  }

  async get(): Promise<PostexSetup> {
    if (this.cache && Date.now() - this.cache.at < 30_000) return this.cache.value;
    const d: any = await this.model.findOne({ key: 'default' }).lean().catch(() => null);
    const value: PostexSetup = {
      configured: this.client().configured,
      pickupAddressCode: d?.pickupAddressCode || (process.env.POSTEX_PICKUP_ADDRESS_CODE ?? '').trim() || null,
      pickupAddress: d?.pickupAddress ?? null,
      pickupCity: d?.pickupCity ?? null,
      cities: Array.isArray(d?.cities) ? d.cities : [],
      citiesAt: d?.citiesAt ?? null,
      lastTrackAt: d?.lastTrackAt ?? null,
      lastPayoutAt: d?.lastPayoutAt ?? null,
      lastError: d?.lastError ?? null,
    };
    this.cache = { at: Date.now(), value };
    return value;
  }

  async patch(set: Partial<Record<keyof PostexSettingsDoc, unknown>>) {
    await this.model.updateOne({ key: 'default' }, { $set: set, $setOnInsert: { key: 'default' } }, { upsert: true });
    this.cache = null;
  }

  /** Checks the token by reading the account's pickup addresses. */
  async testConnection() {
    const c = this.client();
    if (!c.configured) return { success: true, data: { ok: false, message: 'POSTEX_API_TOKEN is not set on the server (Railway).' } };
    try {
      const list = await c.addresses();
      return { success: true, data: { ok: true, message: `Connected. PostEx has ${list.length} address${list.length === 1 ? '' : 'es'} on this account.`, addresses: list } };
    } catch (e: any) {
      return { success: true, data: { ok: false, message: e instanceof PostexError ? e.message : 'PostEx could not be reached' } };
    }
  }

  async addresses() {
    try {
      return { success: true, data: await this.client().addresses() };
    } catch (e: any) {
      throw new BadRequestException(e?.message ?? 'PostEx could not be reached');
    }
  }

  /** The warehouse every booking is picked up from (one of the account's PostEx addresses). */
  async setWarehouse(adminId: string, code: unknown) {
    const c = clip(code, 60);
    if (!c) throw new BadRequestException('Choose the warehouse address');
    let list;
    try { list = await this.client().addresses(); } catch (e: any) { throw new BadRequestException(e?.message ?? 'PostEx could not be reached'); }
    const a = list.find((x) => x.addressCode === c);
    if (!a) throw new BadRequestException('That address is not on the PostEx account');
    await this.patch({ pickupAddressCode: a.addressCode, pickupAddress: a.address, pickupCity: a.cityName, updatedBy: adminId });
    return { success: true, data: await this.get() };
  }

  /** Registers the Edudeen warehouse as a PostEx pickup address, then selects it. */
  async createWarehouse(adminId: string, body: any) {
    const a = {
      address: clip(body?.address, 300), cityName: clip(body?.cityName, 60), contactPersonName: clip(body?.contactPersonName, 80),
      phone1: clip(body?.phone1, 20), phone2: clip(body?.phone2, 20) || clip(body?.phone1, 20),
    };
    if (!a.address || !a.cityName || !a.contactPersonName || !a.phone1) throw new BadRequestException('Address, city, contact person and phone are required');
    const client = this.client();
    const none: PostexAddress[] = [];
    const before = new Set((await client.addresses().catch(() => none)).map((x) => x.addressCode));
    try { await client.createPickupAddress(a); } catch (e: any) { throw new BadRequestException(e?.message ?? 'PostEx could not save the address'); }
    const after = await client.addresses().catch(() => none);
    const created = after.find((x) => !before.has(x.addressCode)) ?? after.find((x) => x.address.trim() === a.address);
    if (created) await this.patch({ pickupAddressCode: created.addressCode, pickupAddress: created.address, pickupCity: created.cityName, updatedBy: adminId });
    return { success: true, data: { created: created ?? null, setup: await this.get() } };
  }

  /** PostEx's delivery cities (cached for a day; a failed refresh keeps the last list). */
  /** Admin "Refresh from PostEx": shows PostEx's own error instead of an empty list. */
  async refreshCities(): Promise<string[]> {
    let list: string[];
    try { list = await this.client().deliveryCities(); } catch (e: any) { throw new BadRequestException(`PostEx: ${e?.message ?? 'could not read cities'}`); }
    if (!list.length) throw new BadRequestException('PostEx answered, but its city list was empty. Ask PostEx to enable delivery cities on this account.');
    await this.patch({ cities: list, citiesAt: new Date() });
    return list;
  }

  async cities(force = false): Promise<string[]> {
    const s = await this.get();
    const fresh = s.citiesAt && Date.now() - new Date(s.citiesAt).getTime() < DAY;
    if (!force && fresh && s.cities.length) return s.cities;
    if (!this.client().configured) return s.cities;
    try {
      const list = await this.client().deliveryCities();
      if (list.length) await this.patch({ cities: list, citiesAt: new Date() });
      return list.length ? list : s.cities;
    } catch (e: any) {
      this.logger.warn(`PostEx city list refresh failed: ${e?.message}`);
      return s.cities;
    }
  }

  /**
   * PostEx's spelling of the buyer's city. `known: false` = PostEx does not list this city (booking must stop);
   * with no city list at all (PostEx unreachable) the buyer's own spelling is used.
   */
  async cityFor(city: string): Promise<{ city: string; known: boolean; listed: boolean }> {
    const list = await this.cities();
    if (!list.length) return { city, known: true, listed: false };
    const m = matchPostexCity(city, list);
    return m ? { city: m, known: true, listed: true } : { city, known: false, listed: true };
  }
}
