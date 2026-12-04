/* eslint-disable prettier/prettier */
import { Injectable, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, isValidObjectId } from 'mongoose';
import { DatabaseService } from '../database/databaseservice';
import { ExchangeRateService } from '../exchange-rate/exchange-rate.service';
import { PremiumPayment } from '../premium/premium.schemas';
import { ArProject } from '../ar/ar.schemas';
import { StripeBalanceTxn } from '../accounting/schemas/settlement.schemas';
import { GrowthAcquisition, GrowthEvent, GrowthSearchDaily, GrowthSettings, GrowthSpend, GrowthTarget } from './growth.schemas';
import {
  CHANNELS, CHANNEL_LABEL, Channel, FUNNEL_STEPS, FunnelStep, addMonths, dayStart, funnelRows, isMonth, monthStart, monthsBetween, pktDay, pktMonth,
  ragStatus, retentionMatrix, round2, windowFrom,
} from './growth.util';

const TZ = '+05:00';
const monthOf = (field: string) => ({ $dateToString: { format: '%Y-%m', date: field, timezone: TZ } });
const CARD_PAYMENT_TYPES = ['stripe', 'card'];

/** What the cockpit shows, how it adds up over a month, and which way is good. */
export const COCKPIT_METRICS = {
  gmv: { label: 'GMV (net of refunds)', unit: 'usd', cumulative: true, lowerIsBetter: false },
  platform_revenue: { label: 'Edudeen revenue', unit: 'usd', cumulative: true, lowerIsBetter: false },
  orders: { label: 'Orders', unit: 'count', cumulative: true, lowerIsBetter: false },
  new_buyers: { label: 'New buyers', unit: 'count', cumulative: true, lowerIsBetter: false },
  returning_buyers: { label: 'Returning buyers', unit: 'count', cumulative: true, lowerIsBetter: false },
  new_sellers: { label: 'New live stores', unit: 'count', cumulative: true, lowerIsBetter: false },
  selling_stores: { label: 'Stores with a sale', unit: 'count', cumulative: true, lowerIsBetter: false },
  conversion_rate: { label: 'Visit-to-order conversion', unit: 'percent', cumulative: false, lowerIsBetter: false },
  aov: { label: 'Average order value', unit: 'usd', cumulative: false, lowerIsBetter: false },
  cost_per_buyer: { label: 'Cost per new buyer', unit: 'usd', cumulative: false, lowerIsBetter: true },
} as const;
export type CockpitMetric = keyof typeof COCKPIT_METRICS;

export interface PeriodSummary {
  gmvGross: number; refunds: number; gmv: number; orders: number; buyers: number; newBuyers: number; returningBuyers: number; aov: number;
  cardGmv: number; offlineGmv: number;
  commission: number; plans: number; addons: number; premium: number; promotions: number; ar: number; platformRevenue: number;
  platformDiscounts: number; paymentCosts: number; paymentCostsEstimated: boolean; contribution: number; takeRate: number;
  sessions: number; purchaseSessions: number; conversionRate: number | null;
  newLiveStores: number; sellingStores: number; spend: number; costPerBuyer: number | null;
  unconverted: string[];
}

@Injectable()
export class GrowthAnalyticsService {
  constructor(
    @InjectModel(GrowthEvent.name) private readonly events: Model<GrowthEvent>,
    @InjectModel(GrowthSearchDaily.name) private readonly searches: Model<GrowthSearchDaily>,
    @InjectModel(GrowthAcquisition.name) private readonly acquisitions: Model<GrowthAcquisition>,
    @InjectModel(GrowthTarget.name) private readonly targets: Model<GrowthTarget>,
    @InjectModel(GrowthSpend.name) private readonly spend: Model<GrowthSpend>,
    @InjectModel(GrowthSettings.name) private readonly settingsModel: Model<GrowthSettings>,
    @InjectModel(PremiumPayment.name) private readonly premiumPayments: Model<PremiumPayment>,
    @InjectModel(ArProject.name) private readonly arProjects: Model<ArProject>,
    @InjectModel(StripeBalanceTxn.name) private readonly stripeTxns: Model<StripeBalanceTxn>,
    private readonly db: DatabaseService,
    @Optional() private readonly fx?: ExchangeRateService,
  ) {}

  private get r() { return this.db.repositories; }

  /** A converter to USD that asks for each currency's rate once per report. */
  private usd() {
    const cache = new Map<string, number | null>();
    const unconverted = new Set<string>();
    const fx = this.fx;
    const conv = async (amount: number, currency: string | null | undefined): Promise<number> => {
      const cur = (currency || 'USD').toUpperCase();
      if (!amount) return 0;
      if (cur === 'USD') return amount;
      if (!cache.has(cur)) {
        try { cache.set(cur, fx ? await fx.convert(1, cur, 'USD') : null); } catch { cache.set(cur, null); }
      }
      const rate = cache.get(cur);
      if (rate === null || rate === undefined) { unconverted.add(cur); return 0; }
      return amount * rate;
    };
    return { conv, unconverted };
  }

  async getSettings(): Promise<any> {
    const s = await this.settingsModel.findOne({ key: 'default' }).lean();
    return s ?? { key: 'default', reportRecipients: [], alertRecipients: [], weeklyReport: true, alertsEnabled: true, alertEmails: true, offlinePaymentCostPercent: 0, cardPaymentCostPercent: 3.5, thresholds: {}, mutedUntil: {} };
  }

  /** When behaviour tracking started (the first stored event), so reports can say "collecting since". */
  async trackingSince(): Promise<string | null> {
    const first: any = await this.events.findOne({}).sort({ at: 1 }).select('day').lean();
    return first?.day ?? null;
  }

  // ── buyer funnel ──────────────────────────────────────────────────────

  private sessionStages(match: Record<string, any>, dim: string | null): any[] {
    const flag = (t: string) => ({ $max: { $cond: [{ $eq: ['$type', t] }, 1, 0] } });
    return [
      { $match: match },
      { $group: { _id: '$sid', dim: { $first: dim ? `$${dim}` : null }, firstDay: { $min: '$day' }, pv: flag('product_view'), atc: flag('add_to_cart'), co: flag('checkout_start'), pu: flag('purchase') } },
      // A session that reached a later step passed the earlier ones (e.g. Buy Now skips the cart).
      { $project: { dim: 1, firstDay: 1, pu: 1, co: { $max: ['$co', '$pu'] }, atc: { $max: ['$atc', '$co', '$pu'] }, pv: { $max: ['$pv', '$atc', '$co', '$pu'] } } },
    ];
  }

  async funnel(q: any) {
    const w = windowFrom(q, 30, 90);
    const match: Record<string, any> = { day: { $gte: w.from, $lte: w.to } };
    if (typeof q?.device === 'string' && q.device) match.device = q.device;
    if (typeof q?.channel === 'string' && (CHANNELS as readonly string[]).includes(q.channel)) match.channel = q.channel;
    if (typeof q?.city === 'string' && q.city) match.city = q.city.slice(0, 60);
    const dims: Record<string, string> = { device: 'device', channel: 'channel', city: 'city' };
    const dim = dims[q?.by] ?? 'channel';
    const sum = { visit: { $sum: 1 }, product_view: { $sum: '$pv' }, add_to_cart: { $sum: '$atc' }, checkout_start: { $sum: '$co' }, purchase: { $sum: '$pu' } };
    const [total, byDim, byDay, since] = await Promise.all([
      this.events.aggregate([...this.sessionStages(match, null), { $group: { _id: null, ...sum } }]),
      this.events.aggregate([...this.sessionStages(match, dim), { $group: { _id: '$dim', ...sum } }, { $sort: { visit: -1 } }, { $limit: 15 }]),
      this.events.aggregate([...this.sessionStages(match, null), { $group: { _id: '$firstDay', visit: { $sum: 1 }, purchase: { $sum: '$pu' } } }, { $sort: { _id: 1 } }]),
      this.trackingSince(),
    ]);
    const counts = (row: any): Record<FunnelStep, number> => Object.fromEntries(FUNNEL_STEPS.map((s) => [s, row?.[s] ?? 0])) as Record<FunnelStep, number>;
    return {
      success: true,
      data: {
        from: w.from, to: w.to, trackingSince: since, by: dim,
        steps: funnelRows(counts(total[0])),
        breakdown: byDim.map((r: any) => ({
          key: r._id || 'unknown', label: dim === 'channel' ? CHANNEL_LABEL[r._id as Channel] ?? r._id : r._id || 'Unknown',
          steps: funnelRows(counts(r)),
        })),
        byDay: byDay.map((r: any) => ({ day: r._id, sessions: r.visit, orders: r.purchase, rate: r.visit ? r.purchase / r.visit : 0 })),
      },
    };
  }

  // ── seller funnel (full history, by sign-up month) ────────────────────

  async sellerFunnel(q: any) {
    const months = Math.min(24, Math.max(1, Number(q?.months) || 12));
    const fromMonth = addMonths(pktMonth(), -(months - 1));
    const start = monthStart(fromMonth);
    const sellers: any[] = await this.r.sellerModel.find({ isDelete: { $ne: true }, createdAt: { $gte: start } }).select('_id createdAt').lean();
    const ids = sellers.map((s) => String(s._id));
    const stores: any[] = ids.length ? await this.r.storeModel.find({ sellerId: { $in: ids }, isDelete: { $ne: true } }).select('_id sellerId status').lean() : [];
    const storeIds = stores.map((s) => String(s._id));
    const [firstProducts, sales] = storeIds.length ? await Promise.all([
      this.r.productModel.aggregate([{ $match: { storeId: { $in: storeIds }, isDelete: { $ne: true } } }, { $group: { _id: '$storeId' } }]),
      this.r.orderModel.aggregate([
        { $match: { isDelete: false, isFreeClaim: { $ne: true }, 'sellerOrders.storeId': { $in: storeIds } } },
        { $unwind: '$sellerOrders' },
        { $match: { 'sellerOrders.storeId': { $in: storeIds }, 'sellerOrders.status': { $ne: 'cancelled' } } },
        { $group: { _id: '$sellerOrders.storeId', last: { $max: '$createdAt' } } },
      ]),
    ]) : [[], []];
    const hasProduct = new Set(firstProducts.map((r: any) => String(r._id)));
    const lastSale = new Map(sales.map((r: any) => [String(r._id), new Date(r.last).getTime()]));
    const recent = Date.now() - 30 * 86400000;
    const storesBySeller = new Map<string, any[]>();
    for (const s of stores) { const k = String(s.sellerId); if (!storesBySeller.has(k)) storesBySeller.set(k, []); storesBySeller.get(k)!.push(s); }
    const STEPS = ['signed_up', 'store_created', 'store_approved', 'first_product', 'first_sale', 'active_30d'] as const;
    const blank = () => Object.fromEntries(STEPS.map((s) => [s, 0])) as Record<(typeof STEPS)[number], number>;
    const total = blank();
    const byMonth = new Map<string, Record<string, number>>();
    for (const s of sellers) {
      const own = storesBySeller.get(String(s._id)) ?? [];
      const reached = {
        signed_up: true,
        store_created: own.length > 0,
        store_approved: own.some((x) => x.status === 'active'),
        first_product: own.some((x) => hasProduct.has(String(x._id))),
        first_sale: own.some((x) => lastSale.has(String(x._id))),
        active_30d: own.some((x) => (lastSale.get(String(x._id)) ?? 0) >= recent),
      };
      const m = pktMonth(new Date(s.createdAt));
      if (!byMonth.has(m)) byMonth.set(m, blank());
      for (const k of STEPS) if (reached[k]) { total[k]++; byMonth.get(m)![k]++; }
    }
    const labels: Record<string, string> = { signed_up: 'Signed up', store_created: 'Store created', store_approved: 'Store approved', first_product: 'First product', first_sale: 'First sale', active_30d: 'Sold in the last 30 days' };
    const rows = (c: Record<string, number>) => STEPS.map((k, i) => ({ step: k, label: labels[k], count: c[k], fromPrevious: i === 0 ? 1 : c[STEPS[i - 1]] ? c[k] / c[STEPS[i - 1]] : 0, fromStart: c.signed_up ? c[k] / c.signed_up : 0 }));
    return {
      success: true,
      data: {
        fromMonth, steps: rows(total),
        byMonth: [...byMonth.keys()].sort().reverse().map((m) => ({ month: m, steps: rows(byMonth.get(m)!) })),
      },
    };
  }

  // ── cohorts ───────────────────────────────────────────────────────────

  private orderBase() {
    return { isDelete: false, isFreeClaim: { $ne: true }, orderStatus: { $ne: 'cancelled' } };
  }

  async cohorts(q: any) {
    const kind = q?.kind === 'sellers' ? 'sellers' : 'buyers';
    const months = Math.min(24, Math.max(3, Number(q?.months) || 12));
    const now = pktMonth();
    const fromMonth = addMonths(now, -(months - 1));
    const activity = new Map<string, Set<string>>();
    if (kind === 'buyers') {
      const rows: any[] = await this.r.orderModel.aggregate([
        { $match: this.orderBase() },
        { $group: { _id: '$userId', months: { $addToSet: monthOf('$createdAt') } } },
      ]);
      for (const r of rows) if (r._id) activity.set(String(r._id), new Set(r.months));
    } else {
      const rows: any[] = await this.r.orderModel.aggregate([
        { $match: { isDelete: false, isFreeClaim: { $ne: true } } },
        { $unwind: '$sellerOrders' },
        { $match: { 'sellerOrders.status': { $ne: 'cancelled' } } },
        { $group: { _id: '$sellerOrders.storeId', months: { $addToSet: monthOf('$createdAt') } } },
      ]);
      for (const r of rows) if (r._id) activity.set(String(r._id), new Set(r.months));
    }
    const matrix = retentionMatrix(activity, now, Math.min(11, months - 1)).filter((r) => r.cohort >= fromMonth);

    // Lifetime value per buyer: cumulative revenue (USD) of each buyer cohort after 1, 3, 6 and 12 months.
    let ltv: any[] = [];
    if (kind === 'buyers') {
      const { conv } = this.usd();
      const firstMonth = new Map<string, string>();
      for (const [id, ms] of activity) firstMonth.set(id, [...ms].sort()[0]);
      const rev: any[] = await this.r.orderModel.aggregate([
        { $match: { ...this.orderBase(), createdAt: { $gte: monthStart(fromMonth) } } },
        { $group: { _id: { u: '$userId', m: monthOf('$createdAt'), c: '$currency' }, amount: { $sum: '$totalAmount' } } },
      ]);
      const byCohort = new Map<string, number[]>();
      for (const r of rev) {
        const cohort = firstMonth.get(String(r._id.u));
        if (!cohort || cohort < fromMonth) continue;
        const k = monthsBetween(cohort, r._id.m);
        if (k < 0 || k > 11) continue;
        if (!byCohort.has(cohort)) byCohort.set(cohort, Array(12).fill(0));
        byCohort.get(cohort)![k] += await conv(r.amount, r._id.c);
      }
      ltv = matrix.map((row) => {
        const per = byCohort.get(row.cohort) ?? Array(12).fill(0);
        const cum = (n: number) => (monthsBetween(row.cohort, now) + 1 >= n ? round2(per.slice(0, n).reduce((s, v) => s + v, 0) / (row.size || 1)) : null);
        return { cohort: row.cohort, size: row.size, m1: cum(1), m3: cum(3), m6: cum(6), m12: cum(12) };
      });
    }
    const avg = (k: number) => {
      const vals = matrix.map((r) => r.cells[k]).filter((v): v is number => v !== null && v !== undefined);
      return vals.length ? vals.reduce((s, v) => s + v, 0) / vals.length : null;
    };
    return { success: true, data: { kind, months, matrix, average: { m1: avg(1), m3: avg(3), m6: avg(6) }, ltv } };
  }

  /** Stores that sold before but have gone quiet, or whose sales fell by half or more. */
  async churnRisk() {
    const now = Date.now();
    const d30 = new Date(now - 30 * 86400000), d90 = new Date(now - 90 * 86400000);
    const rows: any[] = await this.r.orderModel.aggregate([
      { $match: { isDelete: false, isFreeClaim: { $ne: true }, createdAt: { $gte: d90 } } },
      { $unwind: '$sellerOrders' },
      { $match: { 'sellerOrders.status': { $ne: 'cancelled' } } },
      { $group: {
        _id: { s: '$sellerOrders.storeId', c: '$currency' },
        recentOrders: { $sum: { $cond: [{ $gte: ['$createdAt', d30] }, 1, 0] } },
        priorOrders: { $sum: { $cond: [{ $lt: ['$createdAt', d30] }, 1, 0] } },
        recent: { $sum: { $cond: [{ $gte: ['$createdAt', d30] }, '$sellerOrders.subtotal', 0] } },
        prior: { $sum: { $cond: [{ $lt: ['$createdAt', d30] }, '$sellerOrders.subtotal', 0] } },
        last: { $max: '$createdAt' },
      } },
    ]);
    const { conv } = this.usd();
    const byStore = new Map<string, { recentOrders: number; priorOrders: number; recent: number; prior: number; last: number }>();
    for (const r of rows) {
      const k = String(r._id.s);
      const cur = byStore.get(k) ?? { recentOrders: 0, priorOrders: 0, recent: 0, prior: 0, last: 0 };
      cur.recentOrders += r.recentOrders; cur.priorOrders += r.priorOrders;
      cur.recent += await conv(r.recent, r._id.c); cur.prior += await conv(r.prior, r._id.c);
      cur.last = Math.max(cur.last, new Date(r.last).getTime());
      byStore.set(k, cur);
    }
    const flagged: any[] = [];
    for (const [storeId, v] of byStore) {
      const priorMonthly = v.prior / 2; // days 31-90 = two months
      if (v.priorOrders >= 2 && v.recentOrders === 0) flagged.push({ storeId, reason: 'quiet', ...v, priorMonthly });
      else if (priorMonthly >= 20 && v.recent < priorMonthly * 0.5) flagged.push({ storeId, reason: 'down', ...v, priorMonthly });
    }
    const stores: any[] = flagged.length ? await this.r.storeModel.find({ _id: { $in: flagged.map((f) => f.storeId) } }).select('name slug').lean() : [];
    const name = new Map(stores.map((s) => [String(s._id), s]));
    return {
      success: true,
      data: flagged
        .map((f) => ({
          storeId: f.storeId, storeName: name.get(f.storeId)?.name ?? 'Store', slug: name.get(f.storeId)?.slug ?? null,
          reason: f.reason, lastSaleAt: new Date(f.last).toISOString(),
          last30USD: round2(f.recent), monthlyBeforeUSD: round2(f.priorMonthly), ordersLast30: f.recentOrders, ordersBefore: f.priorOrders,
        }))
        .sort((a, b) => b.monthlyBeforeUSD - a.monthlyBeforeUSD),
    };
  }

  // ── money: one period, every stream ───────────────────────────────────

  /** Finished periods change rarely (a late refund): cached 6 hours; a period that includes today, 5 minutes. */
  private readonly summaryCache = new Map<string, { at: number; ttl: number; value: Promise<PeriodSummary> }>();

  async periodSummary(start: Date, end: Date, opts: { includeBehaviour?: boolean } = {}): Promise<PeriodSummary> {
    const key = `${start.getTime()}|${Math.floor(end.getTime() / 60000)}|${opts.includeBehaviour !== false}`;
    const hit = this.summaryCache.get(key);
    if (hit && Date.now() - hit.at < hit.ttl) return hit.value;
    const ttl = end.getTime() < Date.now() - 86400000 ? 6 * 3600_000 : 5 * 60_000;
    const value = this.computeSummary(start, end, opts);
    this.summaryCache.set(key, { at: Date.now(), ttl, value });
    value.catch(() => this.summaryCache.delete(key));
    if (this.summaryCache.size > 300) for (const [k, v] of this.summaryCache) if (Date.now() - v.at > v.ttl) this.summaryCache.delete(k);
    return value;
  }

  /** Forget cached numbers (after targets, spend or settings change). */
  clearCache() { this.summaryCache.clear(); }

  private async computeSummary(start: Date, end: Date, opts: { includeBehaviour?: boolean } = {}): Promise<PeriodSummary> {
    const { conv, unconverted } = this.usd();
    const settings = await this.getSettings();
    const range = { $gte: start, $lte: end };
    const [orderRows, buyerRows, txRows, planRows, addonRows, premiumRows, promoRows, arRows, feeRows, liveStores, spendRows] = await Promise.all([
      this.r.orderModel.aggregate([
        { $match: { isDelete: false, isFreeClaim: { $ne: true }, createdAt: range } },
        { $unwind: '$sellerOrders' },
        { $match: { 'sellerOrders.status': { $ne: 'cancelled' } } },
        { $group: {
          _id: { c: '$currency', card: { $in: ['$paymentType', CARD_PAYMENT_TYPES] } },
          gross: { $sum: '$sellerOrders.subtotal' },
          refunds: { $sum: { $sum: '$sellerOrders.items.refundedAmount' } },
          platformDiscountsUSD: { $sum: { $ifNull: ['$sellerOrders.platformSponsoredDiscountUSD', 0] } },
          orders: { $addToSet: '$_id' },
          stores: { $addToSet: '$sellerOrders.storeId' },
        } },
      ]),
      this.r.orderModel.aggregate([
        { $match: { ...this.orderBase(), createdAt: range } },
        { $group: { _id: '$userId', first: { $min: '$createdAt' } } },
        { $lookup: { from: this.r.orderModel.collection.name, let: { u: '$_id' }, pipeline: [
          { $match: { $expr: { $and: [{ $eq: ['$userId', '$$u'] }, { $lt: ['$createdAt', start] }, { $ne: ['$isDelete', true] }, { $ne: ['$isFreeClaim', true] }, { $ne: ['$orderStatus', 'cancelled'] }] } } },
          { $limit: 1 }, { $project: { _id: 1 } },
        ], as: 'before' } },
        { $group: { _id: null, buyers: { $sum: 1 }, returning: { $sum: { $cond: [{ $gt: [{ $size: '$before' }, 0] }, 1, 0] } } } },
      ]),
      this.r.transactionModel.aggregate([
        { $match: { type: 'sale', status: { $ne: 'failed' }, createdAt: range } },
        { $group: { _id: '$currency', commission: { $sum: { $ifNull: ['$metadata.platformFee', 0] } } } },
      ]),
      this.r.platformPlanInvoiceModel.aggregate([
        { $match: { status: { $in: ['paid', 'partially_refunded', 'refunded'] }, paidAt: range } },
        { $group: { _id: null, usd: { $sum: { $subtract: ['$amountUSD', { $ifNull: ['$refundedAmountUSD', 0] }] } } } },
      ]),
      this.r.platformAddonPurchaseModel.aggregate([{ $match: { createdAt: range, $nor: [{ paymentMethodType: 'bank_transfer', status: 'canceled' }] } }, { $group: { _id: null, usd: { $sum: '$priceUSD' } } }]),
      this.premiumPayments.aggregate([{ $match: { status: 'approved', reviewedAt: range } }, { $group: { _id: null, usd: { $sum: '$amountUSD' } } }]),
      this.r.promotionRequestModel.aggregate([{ $match: { paymentStatus: 'paid', createdAt: range } }, { $group: { _id: null, usd: { $sum: '$priceUSD' } } }]),
      this.arProjects.aggregate([
        { $unwind: '$payments' },
        { $match: { 'payments.status': 'paid', 'payments.paidAt': range } },
        { $group: { _id: '$payments.currency', amount: { $sum: '$payments.amount' } } },
      ]),
      this.stripeTxns.aggregate([{ $match: { created: range, fee: { $gt: 0 } } }, { $group: { _id: '$currency', fee: { $sum: '$fee' } } }]),
      this.r.storeModel.countDocuments({ status: 'active', isDelete: { $ne: true }, reviewedAt: range }),
      this.spend.aggregate([{ $match: { month: { $gte: pktMonth(start), $lte: pktMonth(end) } } }, { $group: { _id: '$month', usd: { $sum: '$amountUSD' } } }]),
    ]);

    let gmvGross = 0, refunds = 0, cardGmv = 0, offlineGmv = 0, platformDiscounts = 0;
    const orderIds = new Set<string>(), sellingStores = new Set<string>();
    for (const r of orderRows) {
      const g = await conv(r.gross, r._id.c), rf = await conv(r.refunds, r._id.c);
      gmvGross += g; refunds += rf;
      if (r._id.card) cardGmv += g - rf; else offlineGmv += g - rf;
      platformDiscounts += r.platformDiscountsUSD ?? 0;
      for (const o of r.orders) orderIds.add(String(o));
      for (const s of r.stores) sellingStores.add(String(s));
    }
    let commission = 0;
    for (const r of txRows) commission += await conv(r.commission, r._id);
    let ar = 0;
    for (const r of arRows) ar += await conv(r.amount, r._id);
    let stripeFees = 0;
    for (const r of feeRows) stripeFees += await conv(r.fee, r._id);
    const paymentCostsEstimated = !feeRows.length && cardGmv > 0;
    const cardCost = feeRows.length ? stripeFees : cardGmv * (Number(settings.cardPaymentCostPercent) || 0) / 100;
    const paymentCosts = cardCost + offlineGmv * (Number(settings.offlinePaymentCostPercent) || 0) / 100;

    const plans = planRows[0]?.usd ?? 0, addons = addonRows[0]?.usd ?? 0, premium = premiumRows[0]?.usd ?? 0, promotions = promoRows[0]?.usd ?? 0;
    const platformRevenue = commission + plans + addons + premium + promotions + ar;
    const gmv = gmvGross - refunds;
    const orders = orderIds.size;
    const buyers = buyerRows[0]?.buyers ?? 0, returningBuyers = buyerRows[0]?.returning ?? 0;
    const newBuyers = buyers - returningBuyers;
    // Spend for the months this period touches, pro-rated to the days covered (a week gets a quarter of its month).
    let spendUSD = 0;
    for (const s of spendRows) {
      const ms = monthStart(s._id), me = monthStart(addMonths(s._id, 1));
      const overlap = Math.max(0, Math.min(end.getTime(), me.getTime()) - Math.max(start.getTime(), ms.getTime()));
      spendUSD += s.usd * overlap / (me.getTime() - ms.getTime());
    }

    let sessions = 0, purchaseSessions = 0;
    if (opts.includeBehaviour !== false) {
      const beh: any[] = await this.events.aggregate([
        { $match: { at: range } },
        { $group: { _id: '$sid', pu: { $max: { $cond: [{ $eq: ['$type', 'purchase'] }, 1, 0] } } } },
        { $group: { _id: null, sessions: { $sum: 1 }, purchases: { $sum: '$pu' } } },
      ]);
      sessions = beh[0]?.sessions ?? 0; purchaseSessions = beh[0]?.purchases ?? 0;
    }
    return {
      gmvGross: round2(gmvGross), refunds: round2(refunds), gmv: round2(gmv), orders, buyers, newBuyers, returningBuyers,
      aov: orders ? round2(gmv / orders) : 0, cardGmv: round2(cardGmv), offlineGmv: round2(offlineGmv),
      commission: round2(commission), plans: round2(plans), addons: round2(addons), premium: round2(premium), promotions: round2(promotions), ar: round2(ar),
      platformRevenue: round2(platformRevenue), platformDiscounts: round2(platformDiscounts), paymentCosts: round2(paymentCosts), paymentCostsEstimated,
      contribution: round2(platformRevenue - platformDiscounts - paymentCosts), takeRate: gmv > 0 ? platformRevenue / gmv : 0,
      sessions, purchaseSessions, conversionRate: sessions ? purchaseSessions / sessions : null,
      newLiveStores: liveStores, sellingStores: sellingStores.size, spend: round2(spendUSD),
      costPerBuyer: spendUSD > 0 && newBuyers > 0 ? round2(spendUSD / newBuyers) : null,
      unconverted: [...unconverted],
    };
  }

  /** Monthly unit economics for the last N months (the current month to date). */
  async economics(q: any) {
    const months = Math.min(24, Math.max(1, Number(q?.months) || 12));
    const now = pktMonth();
    const list = Array.from({ length: months }, (_, i) => addMonths(now, -(months - 1 - i)));
    const rows: any[] = await Promise.all(list.map(async (m) => {
      const end = m === now ? new Date() : new Date(monthStart(addMonths(m, 1)).getTime() - 1);
      return { month: m, partial: m === now, ...(await this.periodSummary(monthStart(m), end, { includeBehaviour: false })) };
    }));
    const s = await this.getSettings();
    return { success: true, data: { currency: 'USD', rows, assumptions: { cardPaymentCostPercent: s.cardPaymentCostPercent, offlinePaymentCostPercent: s.offlinePaymentCostPercent } } };
  }

  // ── demand and search gaps ────────────────────────────────────────────

  async demand(q: any) {
    const w = windowFrom(q, 30, 366);
    const [terms, zero, cities, catViews, supply, since] = await Promise.all([
      this.searches.aggregate([
        { $match: { day: { $gte: w.from, $lte: w.to } } },
        { $group: { _id: '$term', searches: { $sum: '$searches' }, zero: { $sum: '$zeroResults' } } },
        { $sort: { searches: -1 } }, { $limit: 50 },
      ]),
      this.searches.aggregate([
        { $match: { day: { $gte: w.from, $lte: w.to }, zeroResults: { $gt: 0 } } },
        { $group: { _id: '$term', searches: { $sum: '$searches' }, zero: { $sum: '$zeroResults' } } },
        { $sort: { zero: -1 } }, { $limit: 50 },
      ]),
      this.events.aggregate([
        { $match: { type: 'search', day: { $gte: w.from, $lte: w.to }, city: { $ne: '' }, term: { $ne: '' } } },
        { $group: { _id: { city: '$city', term: '$term' }, n: { $sum: 1 } } },
        { $sort: { n: -1 } },
        { $group: { _id: '$_id.city', searches: { $sum: '$n' }, terms: { $push: { term: '$_id.term', n: '$n' } } } },
        { $sort: { searches: -1 } }, { $limit: 15 },
      ]),
      this.events.aggregate([
        { $match: { day: { $gte: w.from, $lte: w.to }, type: { $in: ['product_view', 'add_to_cart'] }, categoryId: { $ne: null } } },
        { $group: { _id: '$categoryId', views: { $sum: { $cond: [{ $eq: ['$type', 'product_view'] }, 1, 0] } }, carts: { $sum: { $cond: [{ $eq: ['$type', 'add_to_cart'] }, 1, 0] } } } },
      ]),
      this.r.productModel.aggregate([
        { $match: { status: 'active', isDelete: { $ne: true }, isTest: { $ne: true } } },
        { $group: { _id: '$categoryId', products: { $sum: 1 }, stores: { $addToSet: '$storeId' } } },
      ]),
      this.trackingSince(),
    ]);
    const catIds = [...new Set([...catViews.map((c: any) => c._id), ...supply.map((s: any) => s._id)].filter((x) => isValidObjectId(x)))];
    const cats: any[] = catIds.length ? await this.r.categoryModel.find({ _id: { $in: catIds } }).select('name').lean() : [];
    const catName = new Map(cats.map((c) => [String(c._id), c.name]));
    const supplyBy = new Map(supply.map((s: any) => [String(s._id), { products: s.products, stores: (s.stores ?? []).length }]));
    const categories = catViews
      .map((c: any) => {
        const sup = supplyBy.get(String(c._id)) ?? { products: 0, stores: 0 };
        return {
          categoryId: String(c._id), name: catName.get(String(c._id)) ?? 'Category', views: c.views, carts: c.carts,
          products: sup.products, stores: sup.stores, viewsPerProduct: sup.products ? round2(c.views / sup.products) : c.views,
          cartRate: c.views ? c.carts / c.views : 0,
        };
      })
      .sort((a: any, b: any) => b.viewsPerProduct - a.viewsPerProduct);
    return {
      success: true,
      data: {
        from: w.from, to: w.to, trackingSince: since,
        topSearches: terms.map((t: any) => ({ term: t._id, searches: t.searches, zeroResults: t.zero, zeroShare: t.searches ? t.zero / t.searches : 0 })),
        zeroResultSearches: zero.map((t: any) => ({ term: t._id, searches: t.searches, zeroResults: t.zero })),
        cities: cities.map((c: any) => ({ city: c._id, searches: c.searches, topTerms: (c.terms ?? []).slice(0, 5) })),
        categories,
      },
    };
  }

  // ── marketing: channels, campaigns, spend, cost per buyer, return on spend ──

  async marketing(q: any) {
    const month = isMonth(q?.month) ? q.month : pktMonth();
    const start = monthStart(month), end = month === pktMonth() ? new Date() : new Date(monthStart(addMonths(month, 1)).getTime() - 1);
    const range = { $gte: start, $lte: end };
    const [sessions, purchases, signups, spendRows, campaigns] = await Promise.all([
      this.events.aggregate([{ $match: { at: range } }, { $group: { _id: { s: '$sid', c: '$channel' } } }, { $group: { _id: '$_id.c', sessions: { $sum: 1 } } }]),
      this.events.aggregate([{ $match: { at: range, type: 'purchase' } }, { $group: { _id: '$channel', orders: { $sum: 1 }, revenue: { $sum: '$valueUSD' } } }]),
      this.events.aggregate([{ $match: { at: range, type: 'signup' } }, { $group: { _id: '$channel', n: { $sum: 1 } } }]),
      this.spend.find({ month }).lean(),
      this.events.aggregate([
        { $match: { at: range, campaign: { $ne: '' } } },
        { $group: { _id: { s: '$sid', c: '$campaign', ch: '$channel' }, pu: { $max: { $cond: [{ $eq: ['$type', 'purchase'] }, 1, 0] } }, rev: { $sum: '$valueUSD' } } },
        { $group: { _id: { c: '$_id.c', ch: '$_id.ch' }, sessions: { $sum: 1 }, orders: { $sum: '$pu' }, revenue: { $sum: '$rev' } } },
        { $sort: { sessions: -1 } }, { $limit: 30 },
      ]),
    ]);
    // New buyers this month = first-ever order this month; credited to the channel that first brought them.
    const firsts: any[] = await this.r.orderModel.aggregate([
      { $match: this.orderBase() },
      { $group: { _id: '$userId', first: { $min: '$createdAt' } } },
      { $match: { first: range } },
    ]);
    const acq: any[] = firsts.length ? await this.acquisitions.find({ role: 'user', accountId: { $in: firsts.map((f) => String(f._id)) } }).select('accountId channel').lean() : [];
    const chanOf = new Map(acq.map((a: any) => [String(a.accountId), a.channel]));
    const newBuyers = new Map<string, number>();
    for (const f of firsts) { const c = chanOf.get(String(f._id)) ?? 'unattributed'; newBuyers.set(c, (newBuyers.get(c) ?? 0) + 1); }
    const by = <T extends { _id: string }>(rows: T[]) => new Map(rows.map((r) => [r._id, r]));
    const sess = by(sessions as any[]), pur = by(purchases as any[]), sig = by(signups as any[]);
    const spendBy = new Map<string, number>();
    for (const s of spendRows as any[]) spendBy.set(s.channel, (spendBy.get(s.channel) ?? 0) + s.amountUSD);
    const keys = new Set<string>([...sess.keys(), ...pur.keys(), ...spendBy.keys(), ...[...newBuyers.keys()].filter((k) => k !== 'unattributed')]);
    const channels = [...keys].map((k) => {
      const spend = spendBy.get(k) ?? 0, revenue = (pur.get(k) as any)?.revenue ?? 0, nb = newBuyers.get(k) ?? 0;
      const s = (sess.get(k) as any)?.sessions ?? 0, o = (pur.get(k) as any)?.orders ?? 0;
      return {
        channel: k, label: CHANNEL_LABEL[k as Channel] ?? k, sessions: s, signups: (sig.get(k) as any)?.n ?? 0, orders: o,
        conversion: s ? o / s : 0, revenueUSD: round2(revenue), newBuyers: nb, spendUSD: round2(spend),
        costPerBuyer: spend > 0 && nb > 0 ? round2(spend / nb) : null, roas: spend > 0 ? round2(revenue / spend) : null,
      };
    }).sort((a, b) => b.sessions - a.sessions);
    const totalSpend = [...spendBy.values()].reduce((s, v) => s + v, 0);
    const totalNew = firsts.length;
    return {
      success: true,
      data: {
        month, trackingSince: await this.trackingSince(), channels,
        unattributedNewBuyers: newBuyers.get('unattributed') ?? 0,
        totals: { spendUSD: round2(totalSpend), newBuyers: totalNew, costPerBuyer: totalSpend > 0 && totalNew ? round2(totalSpend / totalNew) : null,
          revenueUSD: round2((purchases as any[]).reduce((s, r) => s + r.revenue, 0)) },
        campaigns: (campaigns as any[]).map((c) => ({ campaign: c._id.c, channel: c._id.ch, label: CHANNEL_LABEL[c._id.ch as Channel] ?? c._id.ch, sessions: c.sessions, orders: c.orders, revenueUSD: round2(c.revenue) })),
        spend: (spendRows as any[]).map((s) => ({ _id: String(s._id), channel: s.channel, label: CHANNEL_LABEL[s.channel as Channel] ?? s.channel, campaign: s.campaign, amount: s.amount, currency: s.currency, amountUSD: s.amountUSD, note: s.note })),
      },
    };
  }

  // ── cockpit ───────────────────────────────────────────────────────────

  metricValue(s: PeriodSummary, m: CockpitMetric): number | null {
    switch (m) {
      case 'gmv': return s.gmv;
      case 'platform_revenue': return s.platformRevenue;
      case 'orders': return s.orders;
      case 'new_buyers': return s.newBuyers;
      case 'returning_buyers': return s.returningBuyers;
      case 'new_sellers': return s.newLiveStores;
      case 'selling_stores': return s.sellingStores;
      case 'conversion_rate': return s.conversionRate;
      case 'aov': return s.orders ? s.aov : null;
      case 'cost_per_buyer': return s.costPerBuyer;
    }
  }

  async cockpit(q: any) {
    const month = isMonth(q?.month) ? q.month : pktMonth();
    const current = pktMonth();
    const isCurrent = month === current;
    const start = monthStart(month);
    const monthEnd = new Date(monthStart(addMonths(month, 1)).getTime() - 1);
    const end = isCurrent ? new Date() : monthEnd;
    const elapsed = isCurrent ? (end.getTime() - start.getTime()) / (monthEnd.getTime() - start.getTime() + 1) : 1;
    // Same stretch of the previous month (1st to the same day) for a fair comparison.
    const prevStart = monthStart(addMonths(month, -1));
    const prevEnd = new Date(prevStart.getTime() + (end.getTime() - start.getTime()));
    const [now, prev, targetRows, since] = await Promise.all([
      this.periodSummary(start, end),
      this.periodSummary(prevStart, prevEnd),
      this.targets.find({ month }).lean(),
      this.trackingSince(),
    ]);
    const past = [5, 4, 3, 2, 1].map((i) => addMonths(month, -i));
    const trend: { month: string; summary: PeriodSummary }[] = await Promise.all(
      past.map(async (m) => ({ month: m, summary: await this.periodSummary(monthStart(m), new Date(monthStart(addMonths(m, 1)).getTime() - 1)) })),
    );
    trend.push({ month, summary: now });
    const target = new Map(targetRows.map((t: any) => [t.metric, t.value]));
    const kpis = (Object.keys(COCKPIT_METRICS) as CockpitMetric[]).map((m) => {
      const def = COCKPIT_METRICS[m];
      const value = this.metricValue(now, m), before = this.metricValue(prev, m), t = target.get(m) ?? null;
      const behavioural = m === 'conversion_rate';
      return {
        metric: m, label: def.label, unit: def.unit, lowerIsBetter: def.lowerIsBetter, cumulative: def.cumulative,
        value, previous: before, change: value !== null && before ? (value - before) / Math.abs(before) : null,
        target: t, rag: ragStatus(value, t, elapsed, def.lowerIsBetter, def.cumulative),
        projected: def.cumulative && value !== null && isCurrent && elapsed > 0.05 ? round2(value / elapsed) : null,
        trend: trend.map((p) => ({ month: p.month, value: this.metricValue(p.summary, m) })),
        note: behavioural && since && since > pktDay(start) ? `Tracking since ${since}` : null,
      };
    });
    const movers = await this.storeMovers(start, end, prevStart, prevEnd);
    return {
      success: true,
      data: {
        month, isCurrent, elapsed, asOf: end.toISOString(), trackingSince: since, kpis, summary: now, previousSummary: prev, movers,
        unconverted: [...new Set([...now.unconverted, ...prev.unconverted])],
      },
    };
  }

  /** Stores whose GMV moved the most against the same stretch last month. */
  async storeMovers(start: Date, end: Date, prevStart: Date, prevEnd: Date) {
    const { conv } = this.usd();
    const agg = (a: Date, b: Date) => this.r.orderModel.aggregate([
      { $match: { isDelete: false, isFreeClaim: { $ne: true }, createdAt: { $gte: a, $lte: b } } },
      { $unwind: '$sellerOrders' },
      { $match: { 'sellerOrders.status': { $ne: 'cancelled' } } },
      { $group: { _id: { s: '$sellerOrders.storeId', c: '$currency' }, gmv: { $sum: '$sellerOrders.subtotal' } } },
    ]);
    const [a, b] = await Promise.all([agg(start, end), agg(prevStart, prevEnd)]);
    const sum = async (rows: any[]) => { const m = new Map<string, number>(); for (const r of rows) m.set(String(r._id.s), (m.get(String(r._id.s)) ?? 0) + await conv(r.gmv, r._id.c)); return m; };
    const [now, before] = await Promise.all([sum(a), sum(b)]);
    const ids = new Set([...now.keys(), ...before.keys()]);
    const rows = [...ids].map((id) => ({ storeId: id, now: round2(now.get(id) ?? 0), before: round2(before.get(id) ?? 0), change: round2((now.get(id) ?? 0) - (before.get(id) ?? 0)) }));
    rows.sort((x, y) => Math.abs(y.change) - Math.abs(x.change));
    const top = rows.slice(0, 8);
    const stores: any[] = top.length ? await this.r.storeModel.find({ _id: { $in: top.map((t) => t.storeId).filter((x) => isValidObjectId(x)) } }).select('name').lean() : [];
    const name = new Map(stores.map((s) => [String(s._id), s.name]));
    return top.map((t) => ({ ...t, storeName: name.get(t.storeId) ?? 'Store' }));
  }

  /** A week (Mon to Sun, Pakistan time) as UTC instants. `weeksAgo` 1 = last full week. */
  static weekRange(weeksAgo = 1, now = new Date()) {
    const today = pktDay(now);
    const dow = (new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7; // Monday = 0
    const thisMonday = new Date(Date.parse(`${today}T00:00:00Z`) - dow * 86400000).toISOString().slice(0, 10);
    const startDay = new Date(Date.parse(`${thisMonday}T00:00:00Z`) - weeksAgo * 7 * 86400000).toISOString().slice(0, 10);
    const start = dayStart(startDay);
    return { startDay, start, end: new Date(start.getTime() + 7 * 86400000 - 1) };
  }
}
