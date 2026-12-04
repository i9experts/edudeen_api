/* eslint-disable prettier/prettier */
import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Cron } from '@nestjs/schedule';
import { Model } from 'mongoose';
import { VisitDaily, VisitDailyDocument, TermDaily, TermDailyDocument } from '../analytics-visits/visit-daily.schema';
import { AlertProductEvent, AlertProductEventDocument } from './email-alerts.schemas';
import { AlertSettingsService } from './alert-settings.service';
import { AlertOutboxService } from './alert-outbox.service';
import { DatabaseService } from '../database/databaseservice';
import { RedisService } from '../redis/redis.service';
import { alertEmailHtml } from './alert-email.template';
import { escapeHtml } from '../notifications/templates/notification-email.template';
import { listUnsubscribeHeaders, unsubscribeUrl } from './unsubscribe-token.util';
import { formatAlertPrice, isMeaningfulQuery } from './search-match.util';
import { pktDateKey } from './digest.service';
import { buildAllWordsFilter } from '../search/search-terms.util';

const DAY = 24 * 3600_000;
const MIN_DEMAND_USERS = 3;     // a search counts as "demand" only when this many different buyers made it
const MAX_OPPORTUNITIES = 3;

export interface StoreWeek {
  visits: number;
  orders: number;
  value: number;
  reach: number;
  topTerms: { term: string; visits: number }[];
}

/** The stats block of the seller mail (all text escaped). Pure, so it can be tested without a database. */
export function sellerStatsHtml(w: StoreWeek, currency: string | null | undefined, opportunities: string[]): string {
  const cell = (label: string, value: string) =>
    `<td align="center" style="padding:10px 6px;"><div style="font-size:22px;font-weight:700;color:#174771;">${escapeHtml(value)}</div><div style="font-size:12px;color:#6b7686;margin-top:2px;">${escapeHtml(label)}</div></td>`;
  const parts: string[] = [
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:6px 0 4px;background:#f4f8fb;border-radius:10px;"><tr>${cell('Store visits', String(w.visits))}${cell('Orders', String(w.orders))}${cell('Order value', w.orders > 0 ? formatAlertPrice(w.value, currency) : '-')}</tr></table>`,
  ];
  if (w.reach > 0) parts.push(`<p style="margin:14px 0 0;font-size:14px;color:#1a2433;"><strong>${w.reach}</strong> buyer${w.reach === 1 ? '' : 's'} who searched for something similar ${w.reach === 1 ? 'was' : 'were'} e-mailed about your new listing${w.reach === 1 ? '' : 's'}.</p>`);
  if (w.topTerms.length > 0) {
    parts.push(`<p style="margin:14px 0 4px;font-size:14px;font-weight:600;color:#1a2433;">What brought visitors to your store</p><ul style="margin:0;padding-left:18px;font-size:13.5px;color:#4a5566;line-height:1.7;">${w.topTerms.map((t) => `<li>${escapeHtml(t.term)} <span style="color:#8a94a3;">(${t.visits})</span></li>`).join('')}</ul>`);
  }
  if (opportunities.length > 0) {
    parts.push(`<p style="margin:16px 0 4px;font-size:14px;font-weight:600;color:#1a2433;">Buyers are searching for these - nobody has them yet</p><ul style="margin:0;padding-left:18px;font-size:13.5px;color:#4a5566;line-height:1.7;">${opportunities.map((t) => `<li>${escapeHtml(t)}</li>`).join('')}</ul><p style="margin:6px 0 0;font-size:12.5px;color:#8a94a3;">Based on what at least ${MIN_DEMAND_USERS} different buyers searched this week. No buyer is identified.</p>`);
  }
  return parts.join('');
}

/**
 * Weekly seller summary, Friday 10:05 Pakistan time: visits, orders, what brought visitors, how many buyers were e-mailed
 * about their new listings, plus platform-wide searches that found nothing (a real reason to add a product). All numbers
 * are read in a handful of grouped queries for ALL stores at once, never one query per store.
 */
@Injectable()
export class SellerDigestService {
  private readonly logger = new Logger(SellerDigestService.name);

  constructor(
    @InjectModel(VisitDaily.name) private readonly visits: Model<VisitDailyDocument>,
    @InjectModel(TermDaily.name) private readonly terms: Model<TermDailyDocument>,
    @InjectModel(AlertProductEvent.name) private readonly events: Model<AlertProductEventDocument>,
    private readonly settings: AlertSettingsService,
    private readonly outbox: AlertOutboxService,
    private readonly db: DatabaseService,
    private readonly redis: RedisService,
  ) {}

  /** Searches by >= 3 different buyers in the last 7 days that match NO live product on the whole platform. */
  async unmetDemand(now: Date): Promise<string[]> {
    const r = this.db.repositories;
    const since = new Date(now.getTime() - 7 * DAY);
    const rows: any[] = await r.recentSearchModel.aggregate([
      { $match: { updatedAt: { $gte: since } } },
      { $group: { _id: '$query', users: { $addToSet: '$userId' } } },
      { $project: { users: { $size: '$users' } } },
      { $match: { users: { $gte: MIN_DEMAND_USERS } } },
      { $sort: { users: -1 } },
      { $limit: 40 },
    ]);
    const out: string[] = [];
    for (const row of rows) {
      const q = String(row._id ?? '');
      if (!isMeaningfulQuery(q)) continue;
      const found = await r.productModel.countDocuments({ ...buildAllWordsFilter(q), status: 'active', isDelete: { $ne: true }, isTest: { $ne: true } });
      if (found === 0) out.push(q);
      if (out.length >= MAX_OPPORTUNITIES) break;
    }
    return out;
  }

  /** Per-store numbers for the last 7 days, for every store at once. */
  async weekStats(now: Date): Promise<Map<string, StoreWeek>> {
    const r = this.db.repositories;
    const since = new Date(now.getTime() - 7 * DAY);
    const sinceKey = pktDateKey(since);
    const out = new Map<string, StoreWeek>();
    const get = (id: string) => { let w = out.get(id); if (!w) { w = { visits: 0, orders: 0, value: 0, reach: 0, topTerms: [] }; out.set(id, w); } return w; };

    const [vis, ord, term, ev]: [any[], any[], any[], any[]] = await Promise.all([
      this.visits.aggregate([{ $match: { pktDate: { $gte: sinceKey }, productId: '' } }, { $group: { _id: '$storeId', n: { $sum: '$visits' } } }]),
      r.orderModel.aggregate([
        { $match: { createdAt: { $gte: since }, isFreeClaim: { $ne: true } } },
        { $unwind: '$sellerOrders' },
        { $match: { 'sellerOrders.status': { $nin: ['cancelled', 'refunded'] } } },
        { $group: { _id: '$sellerOrders.storeId', orders: { $sum: 1 }, value: { $sum: '$sellerOrders.subtotal' } } },
      ]),
      this.terms.aggregate([{ $match: { pktDate: { $gte: sinceKey } } }, { $group: { _id: { s: '$storeId', t: '$term' }, n: { $sum: '$visits' } } }, { $sort: { n: -1 } }]),
      this.events.find({ status: 'done', notified: { $gt: 0 }, processedAt: { $gte: since } }).select('productId notified').lean(),
    ]);
    for (const v of vis) get(String(v._id)).visits = v.n;
    for (const o of ord) { const w = get(String(o._id)); w.orders = o.orders; w.value = o.value ?? 0; }
    for (const t of term) { const w = get(String(t._id.s)); if (w.topTerms.length < 3) w.topTerms.push({ term: String(t._id.t), visits: t.n }); }
    if (ev.length) {
      const prods: any[] = await r.productModel.find({ _id: { $in: ev.map((e: any) => e.productId) } }).select('storeId').lean();
      const storeOf = new Map(prods.map((p) => [String(p._id), String(p.storeId)]));
      for (const e of ev) { const s = storeOf.get(String(e.productId)); if (s) get(s).reach += e.notified; }
    }
    return out;
  }

  @Cron('5 10 * * 5', { timeZone: 'Asia/Karachi' })
  async cron() {
    try {
      const r = await this.redis.withLock('cron-lock:seller-digest', 30 * 60_000, async () => { await this.run(); });
      if (r === 'lock_not_acquired') this.logger.debug('seller digest skipped (lock held or Redis down)');
    } catch (err: any) {
      this.logger.error(`seller digest failed: ${err?.message}`);
    }
  }

  async run(now = new Date()): Promise<{ queued: number; skipped: string | null }> {
    const settings = await this.settings.get(true);
    if (!settings.sellerDigest) return { queued: 0, skipped: 'switched off' };
    const r = this.db.repositories;
    const [stats, opportunities] = await Promise.all([this.weekStats(now), this.unmetDemand(now)]);
    const week = pktDateKey(now);
    const start = new Date(now.getTime() - 7 * DAY).toISOString().slice(0, 10);
    let queued = 0;

    const cursor = r.storeModel.find({ status: 'active' }).select('name sellerId baseCurrency').lean().cursor();
    let batch: any[] = [];
    const flush = async () => {
      if (!batch.length) return;
      const storeIds = batch.map((s) => String(s._id));
      const liveCounts: any[] = await r.productModel.aggregate([{ $match: { storeId: { $in: storeIds }, status: 'active', isDelete: { $ne: true }, isTest: { $ne: true } } }, { $group: { _id: '$storeId', n: { $sum: 1 } } }]);
      const hasLive = new Set(liveCounts.map((c) => String(c._id)));
      const sellerIds = [...new Set(batch.map((s) => String(s.sellerId)))];
      const sellers: any[] = await r.sellerModel.find({ _id: { $in: sellerIds }, isDelete: { $ne: true }, status: { $nin: ['deleted', 'suspended'] }, email: { $exists: true, $ne: '' } }).select('email').lean();
      const sellerById = new Map(sellers.map((s) => [String(s._id), s]));
      const prefs: any[] = await r.notificationPreferenceModel.find({ userId: { $in: [...sellerById.keys()] } }).select('userId prefs.emailAlerts emailEnabled').lean();
      const off = new Set(prefs.filter((p) => p.prefs?.emailAlerts === false || p.emailEnabled === false).map((p) => String(p.userId)));
      for (const store of batch) {
        const sid = String(store._id);
        const seller = sellerById.get(String(store.sellerId));
        if (!seller || off.has(String(seller._id)) || !hasLive.has(sid)) continue;
        const w = stats.get(sid) ?? { visits: 0, orders: 0, value: 0, reach: 0, topTerms: [] };
        if (w.visits === 0 && w.orders === 0 && w.reach === 0 && opportunities.length === 0) continue; // nothing to say
        const url = unsubscribeUrl(String(seller._id), 'seller');
        const html = alertEmailHtml({
          preheader: `${w.visits} visits and ${w.orders} orders this week`,
          title: 'Your store this week',
          intro: `Here is how ${store.name} did from ${start} to ${week} (Pakistan time).`,
          extraHtml: sellerStatsHtml(w, store.baseCurrency, opportunities),
          cta: { label: 'Open my dashboard', path: `/store/${sid}` },
          campaign: 'seller_digest',
          unsubscribeUrl: url,
          reason: 'You are getting this weekly summary because you sell on Edudeen.',
        });
        const res = await this.outbox.enqueue({
          kind: 'seller_digest', to: String(seller.email), userId: String(seller._id), role: 'seller',
          subject: `Your Edudeen store this week: ${w.visits} visit${w.visits === 1 ? '' : 's'}, ${w.orders} order${w.orders === 1 ? '' : 's'}`,
          html, headers: listUnsubscribeHeaders(url), dedupeKey: `seller-digest:${week}:${sid}`,
        });
        if (res === 'queued') queued++;
      }
      batch = [];
    };
    for await (const s of cursor as any) { batch.push(s); if (batch.length >= 300) await flush(); }
    await flush();
    this.logger.log(`seller digest ${week}: ${queued} e-mail(s) queued`);
    return { queued, skipped: null };
  }
}
