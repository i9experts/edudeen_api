/* eslint-disable prettier/prettier */
import { Injectable, Logger, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, isValidObjectId } from 'mongoose';
import { DatabaseService } from '../database/databaseservice';
import { ExchangeRateService } from '../exchange-rate/exchange-rate.service';
import { GrowthAcquisition, GrowthEvent, GrowthSearchDaily } from './growth.schemas';
import {
  EVENT_TYPES, GrowthEventType, classifyChannel, cleanPlace, deviceOf, isClientId, isId, normaliseTerm, pktDay, referrerHost, round2,
} from './growth.util';

const MAX_EVENTS_PER_CALL = 25;
const KEEP_DAYS = 90;
const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** Session context the browser sends with every batch (set once when the session starts). */
export interface TrackContext { source?: string; medium?: string; campaign?: string; referrer?: string; gclid?: string; fbclid?: string; landing?: string; city?: string; country?: string }

/**
 * Takes in what visitors do on the site (anonymous), counts every marketplace search on the server, and records
 * which channel first brought each account. Never throws to its callers: analytics must not break a page or a search.
 */
@Injectable()
export class GrowthTrackingService {
  private readonly logger = new Logger('GrowthTracking');

  constructor(
    @InjectModel(GrowthEvent.name) private readonly events: Model<GrowthEvent>,
    @InjectModel(GrowthSearchDaily.name) private readonly searches: Model<GrowthSearchDaily>,
    @InjectModel(GrowthAcquisition.name) private readonly acquisitions: Model<GrowthAcquisition>,
    private readonly db: DatabaseService,
    @Optional() private readonly fx?: ExchangeRateService,
  ) {}

  /** Session-level fields shared by every event of a batch. */
  sessionFields(ctx: TrackContext | undefined, ua: unknown) {
    const c = ctx ?? {};
    return {
      channel: classifyChannel({ source: c.source, medium: c.medium, campaign: c.campaign, referrer: c.referrer, gclid: c.gclid, fbclid: c.fbclid }),
      source: str(c.source, 60).toLowerCase(), medium: str(c.medium, 60).toLowerCase(), campaign: str(c.campaign, 80).toLowerCase(),
      referrerHost: referrerHost(c.referrer), device: deviceOf(ua),
      city: cleanPlace(c.city), country: cleanPlace(c.country, 2).toUpperCase(),
    };
  }

  /** POST /api/growth/events. Returns how many events were stored (bad ones are dropped, not refused). */
  async ingest(body: any, ua: unknown, accountId: string | null): Promise<number> {
    const vid = body?.vid, sid = body?.sid;
    if (!isClientId(vid) || !isClientId(sid)) return 0;
    const list: any[] = Array.isArray(body?.events) ? body.events.slice(0, MAX_EVENTS_PER_CALL) : [];
    if (!list.length) return 0;
    const shared = this.sessionFields(body?.ctx, ua);
    const now = Date.now();
    const docs: any[] = [];
    for (const e of list) {
      const type = e?.type as GrowthEventType;
      if (!EVENT_TYPES.includes(type)) continue;
      // The browser's clock: accepted within the last hour only (a queued event sent late), else "now".
      const t = typeof e?.at === 'number' && e.at <= now && e.at > now - 3600_000 ? e.at : now;
      const at = new Date(t);
      const doc: any = {
        at, day: pktDay(at), type, vid, sid, uid: accountId, path: str(e?.path, 200),
        productId: isId(e?.productId) ? e.productId : null, storeId: isId(e?.storeId) ? e.storeId : null,
        categoryId: isId(e?.categoryId) ? e.categoryId : null,
        term: type === 'search' ? normaliseTerm(e?.term) : '',
        results: type === 'search' && Number.isFinite(Number(e?.results)) ? Math.max(0, Math.min(100000, Math.round(Number(e.results)))) : null,
        orderId: null, valueUSD: 0, ...shared,
        expireAt: new Date(t + KEEP_DAYS * 86400000),
      };
      if (type === 'purchase') {
        const p = await this.purchaseValue(e?.orderId);
        if (!p) continue; // not a real, recent order: not counted
        doc.orderId = p.orderId; doc.valueUSD = p.valueUSD; doc.uid = p.userId ?? doc.uid;
      }
      docs.push(doc);
    }
    if (!docs.length) return 0;
    // Category and store come from the product itself (the cart button does not know the category).
    const need = [...new Set(docs.filter((d) => d.productId && (!d.categoryId || !d.storeId)).map((d) => d.productId))];
    if (need.length) {
      const prods: any[] = await this.db.repositories.productModel.find({ _id: { $in: need } }).select('categoryId storeId').lean().catch(() => []);
      const by = new Map(prods.map((p) => [String(p._id), p]));
      for (const d of docs) {
        const p = d.productId ? by.get(d.productId) : null;
        if (!p) continue;
        if (!d.categoryId && isId(p.categoryId)) d.categoryId = String(p.categoryId);
        if (!d.storeId && isId(p.storeId)) d.storeId = String(p.storeId);
      }
    }
    try {
      const res: any = await this.events.insertMany(docs, { ordered: false });
      return Array.isArray(res) ? res.length : docs.length;
    } catch (err: any) {
      // A repeated purchase event hits the unique order index: the rest of the batch is still stored.
      const inserted = err?.insertedDocs?.length ?? err?.result?.insertedCount ?? 0;
      if (err?.code !== 11000 && !(err?.writeErrors ?? []).every((w: any) => w?.code === 11000)) this.logger.warn(`events not stored: ${err?.message}`);
      return inserted;
    }
  }

  /** A purchase is only counted for an order that exists and was placed in the last day; its value comes from the order. */
  private async purchaseValue(orderId: unknown): Promise<{ orderId: string; valueUSD: number; userId: string | null } | null> {
    if (!isValidObjectId(orderId)) return null;
    const o: any = await this.db.repositories.orderModel.findOne({ _id: String(orderId), isDelete: false }).select('totalAmount currency userId createdAt isFreeClaim').lean();
    if (!o || !o.createdAt || Date.now() - new Date(o.createdAt).getTime() > 86400000) return null;
    let valueUSD = 0;
    if (!o.isFreeClaim && o.totalAmount > 0) {
      try { valueUSD = this.fx ? await this.fx.convert(o.totalAmount, o.currency || 'USD', 'USD') : o.totalAmount; } catch { valueUSD = 0; }
    }
    return { orderId: String(o._id), valueUSD: round2(valueUSD), userId: o.userId ?? null };
  }

  /** Every marketplace search (first results page), counted on the server so "nothing found" is exact. */
  async logSearch(q: unknown, total: number): Promise<void> {
    const term = normaliseTerm(q);
    if (term.length < 2) return;
    try {
      await this.searches.updateOne({ day: pktDay(), term }, { $inc: { searches: 1, zeroResults: total === 0 ? 1 : 0 } }, { upsert: true });
    } catch (err: any) {
      if (err?.code !== 11000) this.logger.warn(`search not counted: ${err?.message}`);
    }
  }

  /** Remembers which channel first brought this account (only the first call counts). */
  async recordAcquisition(accountId: string, role: string, body: any, ua: unknown): Promise<boolean> {
    if (!accountId || (role !== 'user' && role !== 'seller')) return false;
    const f = this.sessionFields(body?.ctx, ua);
    const first = typeof body?.firstSeenAt === 'number' && body.firstSeenAt < Date.now() ? new Date(body.firstSeenAt) : null;
    try {
      const res = await this.acquisitions.updateOne(
        { accountId, role },
        { $setOnInsert: {
          accountId, role, channel: f.channel, source: f.source, medium: f.medium, campaign: f.campaign,
          landingPath: str(body?.ctx?.landing, 200), firstSeenAt: first, vid: isClientId(body?.vid) ? body.vid : null,
        } },
        { upsert: true },
      );
      return !!res.upsertedCount;
    } catch (err: any) {
      if (err?.code !== 11000) this.logger.warn(`acquisition not stored: ${err?.message}`);
      return false;
    }
  }
}
