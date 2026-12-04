/* eslint-disable prettier/prettier */
import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { AlertSettings, AlertSettingsDocument } from './email-alerts.schemas';
import { clampSetting } from './alert-queue.util';

export interface AlertSettingsView {
  buyerSearchAlerts: boolean;
  subscriberDigest: boolean;
  sellerDigest: boolean;
  dailyCap: number;
  transactionalReserve: number;
  maxPerUserPerDay: number;
  maxProductsPerEmail: number;
  searchWindowDays: number;
}

export const ALERT_DEFAULTS: AlertSettingsView = {
  buyerSearchAlerts: true,
  subscriberDigest: true,
  sellerDigest: true,
  dailyCap: 300,
  transactionalReserve: 100,
  maxPerUserPerDay: 1,
  maxProductsPerEmail: 5,
  searchWindowDays: 14,
};

const CACHE_MS = 30_000;

/** Admin-editable switches + limits for alert e-mails. Defaults are ON (owner decision); the owner flips them in Admin. */
@Injectable()
export class AlertSettingsService {
  private cache: { at: number; value: AlertSettingsView } | null = null;

  constructor(@InjectModel(AlertSettings.name) private readonly model: Model<AlertSettingsDocument>) {}

  private normalise(raw: any): AlertSettingsView {
    const d = ALERT_DEFAULTS;
    const cap = clampSetting(raw?.dailyCap, 1, 100_000, d.dailyCap);
    return {
      buyerSearchAlerts: raw?.buyerSearchAlerts !== false,
      subscriberDigest: raw?.subscriberDigest !== false,
      sellerDigest: raw?.sellerDigest !== false,
      dailyCap: cap,
      transactionalReserve: Math.min(cap, clampSetting(raw?.transactionalReserve, 0, 100_000, d.transactionalReserve)),
      maxPerUserPerDay: clampSetting(raw?.maxPerUserPerDay, 1, 5, d.maxPerUserPerDay),
      maxProductsPerEmail: clampSetting(raw?.maxProductsPerEmail, 1, 10, d.maxProductsPerEmail),
      searchWindowDays: clampSetting(raw?.searchWindowDays, 1, 60, d.searchWindowDays),
    };
  }

  async get(fresh = false): Promise<AlertSettingsView> {
    if (!fresh && this.cache && Date.now() - this.cache.at < CACHE_MS) return this.cache.value;
    let value = ALERT_DEFAULTS;
    try {
      const doc = await this.model.findOne({ key: 'default' }).lean();
      value = this.normalise(doc);
    } catch { /* a failed read never blocks mail: fall back to the defaults */ }
    this.cache = { at: Date.now(), value };
    return value;
  }

  /** Partial update. Unknown keys are ignored, bad types/ranges are refused (400). */
  async update(patch: Record<string, unknown>): Promise<AlertSettingsView> {
    const set: Record<string, unknown> = {};
    for (const k of ['buyerSearchAlerts', 'subscriberDigest', 'sellerDigest'] as const) {
      if (patch[k] === undefined) continue;
      if (typeof patch[k] !== 'boolean') throw new BadRequestException(`${k} must be true or false`);
      set[k] = patch[k];
    }
    const ranges: Record<string, [number, number]> = {
      dailyCap: [1, 100_000], transactionalReserve: [0, 100_000], maxPerUserPerDay: [1, 5], maxProductsPerEmail: [1, 10], searchWindowDays: [1, 60],
    };
    for (const [k, [min, max]] of Object.entries(ranges)) {
      if (patch[k] === undefined) continue;
      const v = Number(patch[k]);
      if (!Number.isInteger(v) || v < min || v > max) throw new BadRequestException(`${k} must be a whole number from ${min} to ${max}`);
      set[k] = v;
    }
    const current = await this.get(true);
    const cap = (set.dailyCap as number | undefined) ?? current.dailyCap;
    const reserve = (set.transactionalReserve as number | undefined) ?? current.transactionalReserve;
    if (reserve > cap) throw new BadRequestException('The e-mail reserve cannot be larger than the daily limit');
    if (Object.keys(set).length > 0) {
      await this.model.updateOne({ key: 'default' }, { $set: set, $setOnInsert: { key: 'default' } }, { upsert: true });
    }
    this.cache = null;
    return this.get(true);
  }
}
