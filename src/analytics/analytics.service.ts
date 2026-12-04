/* eslint-disable prettier/prettier */
import { BadRequestException, Injectable, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { EntitlementsService } from '../platform-plans/entitlements.service';
import { VisitDaily } from '../analytics-visits/visit-daily.schema';
import { conversionRate, pktDateOf, pktDayStartOf } from '../analytics-visits/visit-tracking.util';
import { toExportCsv } from '../common/csv-export.util';
import { FREE_TO_PAID_WINDOWS, PRODUCT_TABLE_SORTS, freeToPaid, productSalesRows, productTypeOf } from './utils/product-performance.util';
import { DatabaseService } from '../database/databaseservice';
import { RedisService } from '../redis/redis.service';
import { verifyStoreOwnershipOrForbidden } from '../common/store-ownership.util';
import {
  BucketGranularity,
  absoluteChange,
  PKT_OFFSET_MS,
  enumerateBuckets,
  nextBucket as nextBucketUtil,
  percentChange,
  resolveDateRange,
  trendFor,
} from './utils/analytics-date.util';
import { round } from './utils/analytics-number.util';
import { buildAnalyticsCacheKey, withAnalyticsCache } from './utils/analytics-cache.util';
import {
  aggregateProductSales as aggregateProductSalesUtil,
  allTimeCustomerAggregate as allTimeCustomerAggregateUtil,
  itemRefundSumField,
  notCancelledCond,
  paidPeriodTotals,
  pktDayStart,
  periodTotals as periodTotalsUtil,
  customerSplit,
  repeatBuyerPercent as repeatBuyerPercentUtil,
  repeatBuyerStats as repeatBuyerStatsUtil,
  sellerOrderMatchStage,
  sellerOverviewStats,
} from './utils/order-aggregation.util';
import { toCsv } from './utils/csv.util';
import { PdfReportBuilder } from './utils/pdf-report.util';

import { clampInt } from 'src/common/query-safety.util';
const ATTRIBUTION_SOURCES = ['marketplace_search', 'direct_link', 'social_media', 'email', 'other'] as const;
const CACHE_TTL_SECONDS = 600; // 10 minutes

@Injectable()
export class AnalyticsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly redis: RedisService,
    @Optional() private readonly entitlements?: EntitlementsService,
    @Optional() @InjectModel(VisitDaily.name) private readonly visitModel?: Model<VisitDaily>,
  ) {}

  /** Advanced analytics (customers, product performance, traffic, payments, exports…) is a plan feature. */
  async assertAdvancedAnalytics(sellerId: string, storeId?: string | null): Promise<void> {
    if (!this.entitlements) return;
    const { storeIds } = await this.resolveScope(sellerId, storeId);
    for (const id of storeIds) await this.entitlements.assertFeatureAllowed(id, 'advancedAnalyticsAllowed', 'Advanced analytics');
  }

  private get r() {
    return this.databaseService.repositories;
  }

  private round(n: number) {
    return round(n);
  }

  // ─── Ownership + scope + caching ───────────────────────────────────────
  // Every seller analytics method below (except `today` and export/PDF, which
  // stay single-store) accepts `storeId: string | null | undefined` — a real
  // id scopes to that one store (ownership verified); omitting it scopes
  // across every store the seller owns instead, powering the cross-store
  // seller dashboard/analytics view with the exact same aggregation logic.

  private async verifyStoreOwnership(storeId: string, sellerId: string) {
    return verifyStoreOwnershipOrForbidden(this.r.storeModel, storeId, sellerId);
  }

  private async getOwnedStoreIds(sellerId: string): Promise<string[]> {
    const stores = await this.r.storeModel.find({ sellerId, isDelete: false }).select('_id').lean();
    return stores.map((s: any) => s._id.toString());
  }

  /** Resolves the `sellerOrders.storeId` match for either one verified store or every store the seller owns. */
  private async resolveScope(sellerId: string, storeId?: string | null): Promise<{ scope: Record<string, any>; storeIds: string[] }> {
    if (storeId) {
      await this.verifyStoreOwnership(storeId, sellerId);
      return { scope: { 'sellerOrders.storeId': storeId }, storeIds: [storeId] };
    }
    const storeIds = await this.getOwnedStoreIds(sellerId);
    return { scope: { 'sellerOrders.storeId': { $in: storeIds } }, storeIds };
  }

  /** Every revenue/order-value figure below is denominated in each order's own
   *  `Order.currency`, which is fixed per store (Store.baseCurrency). A single-
   *  store scope is always unambiguous. A cross-store ("all stores") scope is
   *  too UNLESS the seller happens to run stores in more than one currency —
   *  in that case a blended sum would silently mix PKR and USD into one
   *  meaningless number, so this resolves to `null` instead and callers must
   *  not label the aggregate with any one currency's symbol. */
  private async resolveScopeCurrency(storeIds: string[]): Promise<string | null> {
    if (storeIds.length === 0) return null;
    const stores = await this.r.storeModel.find({ _id: { $in: storeIds } }).select('baseCurrency').lean();
    const currencies = new Set(stores.map((s: any) => s.baseCurrency ?? 'PKR'));
    return currencies.size === 1 ? [...currencies][0] : null;
  }

  private async cached<T>(cacheKey: string, compute: () => Promise<T>): Promise<T> {
    return withAnalyticsCache(this.redis, cacheKey, CACHE_TTL_SECONDS, compute);
  }

  /** `scopeLabel` is the real storeId for a single-store call, or `seller:<sellerId>` for the cross-store one — keeps their cache entries distinct. */
  private key(section: string, scopeLabel: string, query: Record<string, any>) {
    return buildAnalyticsCacheKey('analytics', scopeLabel, section, query);
  }

  private scopeLabel(sellerId: string, storeId?: string | null) {
    return storeId ?? `seller:${sellerId}`;
  }

  // ─── Shared aggregation building blocks ────────────────────────────────
  // Every seller-scoped Order aggregation starts the same way: unwind the
  // embedded `sellerOrders` array (there's no top-level storeId on Order —
  // an order can span multiple sellers) and match the resolved scope.
  // Cancelled sellerOrders are excluded from every revenue/order metric —
  // they represent no completed business activity by convention. This
  // scoping logic (and the aggregations below) is shared with
  // `AdminAnalyticsService` via `./utils/order-aggregation.util`.

  private matchStage(scope: Record<string, any>, from: Date, to: Date) {
    return sellerOrderMatchStage(from, to, scope);
  }

  private notCancelled() {
    return notCancelledCond();
  }

  /** Sum of item-level refunds for the current sellerOrder — `$sum` over an array field works as an array accumulator outside `$group`. */
  private itemRefundField() {
    return itemRefundSumField();
  }

  /** Chart bucket in Pakistan time (weeks start Monday, matching enumerateBuckets). */
  private pktBucket(granularity: BucketGranularity) {
    const spec: Record<string, any> = { date: '$createdAt', unit: granularity, timezone: 'Asia/Karachi' };
    if (granularity === 'week') spec.startOfWeek = 'monday';
    return { $dateTrunc: spec };
  }

  private async periodTotals(scope: Record<string, any>, from: Date, to: Date) {
    return periodTotalsUtil(this.r.orderModel, from, to, scope);
  }

  private async repeatBuyerStats(scope: Record<string, any>, from: Date, to: Date) {
    return repeatBuyerStatsUtil(this.r.orderModel, from, to, scope);
  }

  private async repeatBuyerPercent(scope: Record<string, any>, from: Date, to: Date): Promise<number> {
    return repeatBuyerPercentUtil(this.r.orderModel, from, to, scope);
  }


  // ═══════════════════════════════════════════════════════════════════════
  // TODAY SUMMARY — store dashboard's "Today's Revenue" live card. Compares
  // today-so-far against the *same elapsed window* yesterday (not all of
  // yesterday) so the percent change is apples-to-apples regardless of what
  // time of day it's checked. Deliberately omits "visitors"/"conversion
  // rate" — there is no storefront visit/session tracking anywhere in this
  // codebase to compute them from (see subscriptions.service.ts's identical
  // disclaimer for subscriber conversion rate); inventing those numbers
  // would violate the app's "no fake data" rule, so the app hides those
  // stat cells instead of receiving placeholder values. Single-store only —
  // this is the per-store dashboard's widget, not the cross-store one.
  // ═══════════════════════════════════════════════════════════════════════

  private readonly TODAY_CACHE_TTL_SECONDS = 30; // short — card is labeled "Live"

  async getTodaySummary(sellerId: string, storeIdInput: string | null | undefined) {
    const storeId = this.requireStoreId(storeIdInput);
    await this.verifyStoreOwnership(storeId, sellerId);
    const scope = { 'sellerOrders.storeId': storeId };

    const now = new Date();
    const todayStart = pktDayStart(now); // Pakistan day (UTC+5), not UTC midnight
    const elapsedMs = now.getTime() - todayStart.getTime();
    const yesterdayStart = new Date(todayStart.getTime() - 24 * 60 * 60 * 1000);
    const yesterdaySameTime = new Date(yesterdayStart.getTime() + elapsedMs);

    return withAnalyticsCache(this.redis, this.key('today', storeId, {}), this.TODAY_CACHE_TTL_SECONDS, async () => {
      const [today, yesterday] = await Promise.all([
        paidPeriodTotals(this.r.orderModel, todayStart, now, scope),
        paidPeriodTotals(this.r.orderModel, yesterdayStart, yesterdaySameTime, scope),
      ]);

      return {
        success: true,
        data: {
          revenue: today.netRevenue,
          revenueChangePercent: percentChange(today.netRevenue, yesterday.netRevenue),
          ordersCount: today.orderCount,
          avgOrderValue: today.avgOrderValue,
          freeClaims: today.freeClaims,
        },
      };
    });
  }

  // ═══════════════════════════════════════════════════════════════════════
  // A. OVERVIEW
  // ═══════════════════════════════════════════════════════════════════════

  async getOverview(sellerId: string, storeId: string | null | undefined, query: any) {
    const { scope, storeIds } = await this.resolveScope(sellerId, storeId);
    const { from, to, previousFrom, previousTo } = resolveDateRange(query, { pkt: true });
    const compare = query.compareToPreviousPeriod === true || query.compareToPreviousPeriod === 'true';

    return this.cached(this.key('overview', this.scopeLabel(sellerId, storeId), { from, to, compare }), async () => {
      // Free claims are excluded from every number below except the separate `freeClaims` count.
      const claimOpts = { excludeFreeClaims: true };
      const forPeriod = async (f: Date, t: Date) => {
        const [stats, repeat, split] = await Promise.all([
          sellerOverviewStats(this.r.orderModel, f, t, scope),
          repeatBuyerStatsUtil(this.r.orderModel, f, t, scope, claimOpts),
          customerSplit(this.r.orderModel, f, t, scope),
        ]);
        return { stats, repeatPercent: repeat.percent, newCustomers: split.newCustomers, returningCustomers: split.returningCustomers };
      };

      const [cur, prev, currency] = await Promise.all([
        forPeriod(from, to),
        compare ? forPeriod(previousFrom, previousTo) : Promise.resolve(null),
        this.resolveScopeCurrency(storeIds),
      ]);
      const s = cur.stats;
      const refundRatePercent = s.bookedValue > 0 ? this.round((s.refunds / s.bookedValue) * 100) : 0;

      const data: Record<string, any> = {
        period: { from, to },
        timezone: 'Asia/Karachi',
        storeCount: storeIds.length,
        currency,
        bookedValue: s.bookedValue,
        collected: s.collected,
        grossRevenue: s.bookedValue, // legacy alias of bookedValue (seller dashboard card still reads these two)
        totalRevenue: this.round(s.bookedValue - s.refunds), // legacy: booked value net of refunds
        totalOrders: s.bookedCount,
        freeClaims: s.freeClaims,
        avgOrderValue: s.avgOrderValue,
        repeatBuyerPercent: cur.repeatPercent,
        totalRefunds: s.refunds,
        refundRatePercent,
        cancelledOrders: s.cancelledCount,
        newCustomersCount: cur.newCustomers,
        returningCustomersCount: cur.returningCustomers,
      };

      if (prev) {
        const p = prev.stats;
        data.repeatBuyerTrend = trendFor(cur.repeatPercent, prev.repeatPercent);
        data.bookedValueChangePercent = percentChange(s.bookedValue, p.bookedValue);
        data.collectedChangePercent = percentChange(s.collected, p.collected);
        data.totalOrdersChange = absoluteChange(s.bookedCount, p.bookedCount);
        data.freeClaimsChange = absoluteChange(s.freeClaims, p.freeClaims);
        data.avgOrderValueChangePercent = percentChange(s.avgOrderValue, p.avgOrderValue);
        data.previousPeriod = {
          period: { from: previousFrom, to: previousTo },
          bookedValue: p.bookedValue,
          collected: p.collected,
          grossRevenue: p.bookedValue,
          totalRevenue: this.round(p.bookedValue - p.refunds),
          totalOrders: p.bookedCount,
          freeClaims: p.freeClaims,
          avgOrderValue: p.avgOrderValue,
          repeatBuyerPercent: prev.repeatPercent,
          totalRefunds: p.refunds,
          cancelledOrders: p.cancelledCount,
          newCustomersCount: prev.newCustomers,
          returningCustomersCount: prev.returningCustomers,
        };
      }

      return { success: true, data };
    });
  }

  // ═══════════════════════════════════════════════════════════════════════
  // B. REVENUE OVER TIME
  // ═══════════════════════════════════════════════════════════════════════

  async getRevenueOverTime(sellerId: string, storeId: string | null | undefined, query: any) {
    const { scope, storeIds } = await this.resolveScope(sellerId, storeId);
    const { from, to, granularity } = resolveDateRange(query, { pkt: true });

    return this.cached(this.key('revenue-over-time', this.scopeLabel(sellerId, storeId), { from, to }), async () => {
      const currency = await this.resolveScopeCurrency(storeIds);
      const rows = await this.r.orderModel.aggregate([
        ...this.matchStage(scope, from, to),
        {
          $addFields: {
            itemRefund: this.itemRefundField(),
            bucket: this.pktBucket(granularity),
            booked: { $and: [this.notCancelled(), { $ne: ['$isFreeClaim', true] }] },
          },
        },
        {
          $group: {
            _id: '$bucket',
            grossRevenue: { $sum: { $cond: ['$booked', '$sellerOrders.subtotal', 0] } },
            refundAmount: { $sum: { $cond: ['$booked', '$itemRefund', 0] } },
          },
        },
      ]);

      const byBucket = new Map(rows.map((r: any) => [r._id.getTime(), r]));
      const series = enumerateBuckets(from, to, granularity, PKT_OFFSET_MS).map((bucket) => {
        const row = byBucket.get(bucket.getTime());
        const gross = this.round(row?.grossRevenue ?? 0);
        const refund = this.round(row?.refundAmount ?? 0);
        return { date: bucket, grossRevenue: gross, netRevenue: this.round(gross - refund) };
      });

      return { success: true, data: { granularity, currency, series } };
    });
  }

  // ═══════════════════════════════════════════════════════════════════════
  // C. ORDERS OVER TIME
  // ═══════════════════════════════════════════════════════════════════════

  async getOrdersOverTime(sellerId: string, storeId: string | null | undefined, query: any) {
    const { scope } = await this.resolveScope(sellerId, storeId);
    const { from, to, granularity } = resolveDateRange(query, { pkt: true });

    return this.cached(this.key('orders-over-time', this.scopeLabel(sellerId, storeId), { from, to }), async () => {
      const rows = await this.r.orderModel.aggregate([
        ...this.matchStage(scope, from, to),
        { $match: { isFreeClaim: { $ne: true } } }, // free claims are not orders for the chart
        { $addFields: { bucket: this.pktBucket(granularity) } },
        {
          $group: {
            _id: '$bucket',
            orderCount: { $sum: { $cond: [this.notCancelled(), 1, 0] } },
            cancelledOrdersCount: { $sum: { $cond: [{ $eq: ['$sellerOrders.status', 'cancelled'] }, 1, 0] } },
            refundedOrdersCount: { $sum: { $cond: [{ $eq: ['$sellerOrders.status', 'refunded'] }, 1, 0] } },
          },
        },
      ]);

      const byBucket = new Map(rows.map((r: any) => [r._id.getTime(), r]));
      const series = enumerateBuckets(from, to, granularity, PKT_OFFSET_MS).map((bucket) => {
        const row = byBucket.get(bucket.getTime());
        return {
          date: bucket,
          orderCount: row?.orderCount ?? 0,
          cancelledOrdersCount: row?.cancelledOrdersCount ?? 0,
          refundedOrdersCount: row?.refundedOrdersCount ?? 0,
        };
      });

      return { success: true, data: { granularity, series } };
    });
  }

  // ═══════════════════════════════════════════════════════════════════════
  // D. TRAFFIC SOURCES
  // ═══════════════════════════════════════════════════════════════════════

  async getTrafficSources(sellerId: string, storeId: string | null | undefined, query: any) {
    const { scope } = await this.resolveScope(sellerId, storeId);
    const { from, to } = resolveDateRange(query, { pkt: true });

    return this.cached(this.key('traffic-sources', this.scopeLabel(sellerId, storeId), { from, to }), async () => {
      const rows = await this.r.orderModel.aggregate([
        ...this.matchStage(scope, from, to),
        { $match: { 'sellerOrders.status': { $ne: 'cancelled' } } },
        {
          $group: {
            _id: { $ifNull: ['$attributionSource', 'other'] },
            count: { $sum: 1 },
            revenue: { $sum: '$sellerOrders.subtotal' },
          },
        },
      ]);

      const bysource = new Map(rows.map((r: any) => [r._id, r]));
      const totalCount = rows.reduce((sum: number, r: any) => sum + r.count, 0);

      const breakdown = ATTRIBUTION_SOURCES.map((source) => {
        const row = bysource.get(source);
        const count = row?.count ?? 0;
        return {
          source,
          count,
          revenue: this.round(row?.revenue ?? 0),
          percent: totalCount > 0 ? this.round((count / totalCount) * 100) : 0,
        };
      });

      return { success: true, data: { total: totalCount, breakdown } };
    });
  }

  // ═══════════════════════════════════════════════════════════════════════
  // E. TOP PRODUCTS
  // ═══════════════════════════════════════════════════════════════════════

  async getTopProducts(sellerId: string, storeId: string | null | undefined, query: any) {
    const { scope } = await this.resolveScope(sellerId, storeId);
    const { from, to } = resolveDateRange(query, { pkt: true });
    const limit = clampInt(query.limit, 10, 1, 100);
    const sort = query.sort === 'units_sold' ? 'units_sold' : 'revenue';

    return this.cached(this.key('top-products', this.scopeLabel(sellerId, storeId), { from, to, limit, sort }), async () => {
      const rows = await this.aggregateProductSales(scope, from, to);
      rows.sort((a, b) => (sort === 'units_sold' ? b.unitsSold - a.unitsSold : b.netRevenue - a.netRevenue));

      return {
        success: true,
        data: rows.slice(0, limit).map((r) => ({
          productId: r.productId,
          name: r.name,
          orderCount: r.orderCount,
          unitsSold: r.unitsSold,
          revenue: r.netRevenue,
        })),
      };
    });
  }

  /** Shared item-level sales aggregation reused by top-products and product-performance (and by admin analytics, platform-wide). */
  private async aggregateProductSales(scope: Record<string, any>, from: Date, to: Date) {
    return aggregateProductSalesUtil(this.r.orderModel, from, to, scope);
  }

  // ═══════════════════════════════════════════════════════════════════════
  // F. CUSTOMER ANALYTICS
  // ═══════════════════════════════════════════════════════════════════════

  /** All-time per-customer aggregate for this scope — the base for LTV, and for classifying new vs returning within any period. */
  private async allTimeCustomerAggregate(scope: Record<string, any>) {
    return allTimeCustomerAggregateUtil(this.r.orderModel, scope);
  }

  async getCustomerAnalytics(sellerId: string, storeId: string | null | undefined, query: any) {
    const { scope } = await this.resolveScope(sellerId, storeId);
    const { from, to, granularity } = resolveDateRange(query, { pkt: true });

    return this.cached(this.key('customers', this.scopeLabel(sellerId, storeId), { from, to }), async () => {
      const allTime = await this.allTimeCustomerAggregate(scope);
      const firstOrderMap = new Map(allTime.map((c) => [c.userId, c.firstOrderAt]));

      // New vs returning per bucket, using each buyer's all-time first order date within this scope.
      const periodRows = await this.r.orderModel.aggregate([
        ...this.matchStage(scope, from, to),
        { $match: { 'sellerOrders.status': { $ne: 'cancelled' } } },
        { $addFields: { bucket: this.pktBucket(granularity) } },
        { $group: { _id: { bucket: '$bucket', userId: '$userId' } } },
      ]);

      const bucketTotals = new Map<number, { newCustomers: number; returningCustomers: number }>();
      for (const row of periodRows) {
        const bucketTime = row._id.bucket.getTime();
        const firstOrderAt = firstOrderMap.get(row._id.userId);
        // "New" in this bucket = their all-time first order within this scope falls within it.
        const isNew = !!firstOrderAt && firstOrderAt >= row._id.bucket && firstOrderAt < this.nextBucket(row._id.bucket, granularity);
        const entry = bucketTotals.get(bucketTime) ?? { newCustomers: 0, returningCustomers: 0 };
        if (isNew) entry.newCustomers += 1; else entry.returningCustomers += 1;
        bucketTotals.set(bucketTime, entry);
      }

      const series = enumerateBuckets(from, to, granularity, PKT_OFFSET_MS).map((bucket) => {
        const totals =bucketTotals.get(bucket.getTime()) ?? { newCustomers: 0, returningCustomers: 0 };
        return { date: bucket, ...totals };
      });

      // Lifetime value summary + top customers (all-time LTV within this scope).
      const avgLifetimeValue = allTime.length > 0
        ? this.round(allTime.reduce((sum, c) => sum + c.lifetimeValue, 0) / allTime.length)
        : 0;

      const topByLtv = [...allTime].sort((a, b) => b.lifetimeValue - a.lifetimeValue).slice(0, 10);
      const users = await this.r.userModel
        .find({ _id: { $in: topByLtv.map((c) => c.userId) } })
        .select('name email')
        .lean();
      const userMap = new Map(users.map((u: any) => [u._id.toString(), u]));

      const topCustomers = topByLtv.map((c) => ({
        userId: c.userId,
        name: userMap.get(c.userId)?.name ?? 'Unknown',
        email: userMap.get(c.userId)?.email ?? '',
        totalOrders: c.totalOrders,
        lifetimeValue: c.lifetimeValue,
      }));

      // Geographic breakdown — physical orders only (digital orders have no shippingAddress).
      const geoRows = await this.r.orderModel.aggregate([
        ...this.matchStage(scope, from, to),
        { $match: { 'sellerOrders.status': { $ne: 'cancelled' }, shippingAddress: { $ne: null } } },
        { $group: { _id: '$shippingAddress.state', orders: { $sum: 1 }, revenue: { $sum: '$sellerOrders.subtotal' } } },
        { $sort: { revenue: -1 } },
      ]);

      return {
        success: true,
        data: {
          granularity,
          newVsReturning: series,
          averageLifetimeValue: avgLifetimeValue,
          topCustomersByLtv: topCustomers,
          geographicBreakdown: geoRows.map((r: any) => ({
            state: r._id ?? 'Unknown',
            orders: r.orders,
            revenue: this.round(r.revenue),
          })),
        },
      };
    });
  }

  private nextBucket(bucket: Date, granularity: BucketGranularity): Date {
    return nextBucketUtil(bucket, granularity, PKT_OFFSET_MS);
  }

  // ═══════════════════════════════════════════════════════════════════════
  // F2. PRODUCT PERFORMANCE (paginated, beyond top-N)
  // ═══════════════════════════════════════════════════════════════════════

  async getProductPerformance(sellerId: string, storeId: string | null | undefined, query: any) {
    const { scope, storeIds } = await this.resolveScope(sellerId, storeId);
    const { from, to } = resolveDateRange(query, { pkt: true });
    const page = clampInt(query.page, 1, 1, 100000);
    const limit = clampInt(query.limit, 20, 1, 100);

    return this.cached(this.key('product-performance', this.scopeLabel(sellerId, storeId), { from, to, page, limit }), async () => {
      const [sales, products] = await Promise.all([
        this.aggregateProductSales(scope, from, to),
        this.r.productModel.find({ storeId: { $in: storeIds }, isDelete: false }).select('name').lean(),
      ]);

      const salesMap = new Map(sales.map((s) => [s.productId, s]));
      const productIds = products.map((p: any) => p._id.toString());

      const stockRows = await this.r.productVariantModel.aggregate([
        { $match: { productId: { $in: productIds }, isDelete: false } },
        { $group: { _id: '$productId', stock: { $sum: '$stock' } } },
      ]);
      const stockMap = new Map(stockRows.map((r: any) => [r._id, r.stock]));

      const merged = products.map((p: any) => {
        const id = p._id.toString();
        const sale = salesMap.get(id);
        const stock = stockMap.get(id) ?? 0;
        const unitsSold = sale?.unitsSold ?? 0;
        const revenue = sale?.netRevenue ?? 0;
        const refundedAmount = sale?.refundedAmount ?? 0;
        return {
          productId: id,
          name: p.name,
          unitsSold,
          revenue,
          refundRatePercent: sale && sale.grossRevenue > 0 ? this.round((refundedAmount / sale.grossRevenue) * 100) : 0,
          currentStock: stock,
          isLowPerformer: unitsSold === 0 && stock > 0,
        };
      });

      merged.sort((a, b) => b.revenue - a.revenue);
      const total = merged.length;
      const start = (page - 1) * limit;
      const pageItems = merged.slice(start, start + limit);

      return {
        success: true,
        data: {
          pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
          products: pageItems,
        },
      };
    });
  }

  // ═══════════════════════════════════════════════════════════════════════
  // F2b. PRODUCT TABLE (views, orders, revenue, conversion, free claims) + FREE -> PAID
  // ═══════════════════════════════════════════════════════════════════════

  /** Full table (all matching products, sorted) for ONE owned store; paging/CSV slice it. */
  private async buildProductTable(sellerId: string, storeId: string, query: any) {
    await this.verifyStoreOwnership(storeId, sellerId);
    const { from, to } = resolveDateRange(query, { pkt: true });
    const q = typeof query.q === 'string' ? query.q.trim().slice(0, 100).toLowerCase() : '';
    const sort = (PRODUCT_TABLE_SORTS as readonly string[]).includes(query.sort) ? (query.sort as string) : 'revenue';

    return this.cached(this.key('product-table', storeId, { from, to, q, sort }), async () => {
      const fromDate = pktDateOf(from), toDate = pktDateOf(to);
      let trackingSince: string | null = null;
      const viewMap = new Map<string, number>();
      if (this.visitModel) {
        const first: any = await this.visitModel.findOne({ storeId }).sort({ pktDate: 1 }).select('pktDate').lean();
        trackingSince = first?.pktDate ?? null;
        const views = await this.visitModel.aggregate([
          { $match: { storeId, productId: { $ne: '' }, pktDate: { $gte: fromDate, $lte: toDate } } },
          { $group: { _id: '$productId', visits: { $sum: '$visits' } } },
        ]);
        for (const v of views as any[]) viewMap.set(v._id, v.visits);
      }
      const trackingFrom = trackingSince ? pktDayStartOf(trackingSince) : null;

      const { rows, totalRevenue } = await productSalesRows(this.r.orderModel, from, to, { 'sellerOrders.storeId': storeId }, trackingFrom);
      const salesMap = new Map(rows.filter((r) => r.productId).map((r) => [r.productId as string, r]));

      // every live product of the store + any product that sold (even if deleted since)
      const live = await this.r.productModel.find({ storeId, isDelete: false }).select('name productType deliveryFormat').lean();
      const seen = new Set(live.map((p: any) => String(p._id)));
      const extraIds = [...salesMap.keys(), ...viewMap.keys()].filter((id) => !seen.has(id) && /^[0-9a-f]{24}$/i.test(id));
      const extra = extraIds.length ? await this.r.productModel.find({ _id: { $in: extraIds }, storeId }).select('name productType deliveryFormat').lean() : [];

      let products = [...live, ...extra].map((p: any) => {
        const id = String(p._id);
        const s = salesMap.get(id);
        const views = viewMap.get(id) ?? 0;
        return {
          productId: id,
          name: p.name as string,
          type: productTypeOf(p),
          views: trackingSince ? views : null,
          orders: s?.orders ?? 0,
          revenue: round(s?.revenue ?? 0),
          conversionPercent: trackingSince ? conversionRate(s?.trackedOrders ?? 0, views) : null,
          freeClaims: s?.freeClaims ?? 0,
        };
      });
      if (q) products = products.filter((p) => p.name?.toLowerCase().includes(q));

      const num = (v: number | null) => (v === null ? -1 : v);
      const cmp: Record<string, (a: any, b: any) => number> = {
        revenue: (a, b) => b.revenue - a.revenue,
        orders: (a, b) => b.orders - a.orders,
        views: (a, b) => num(b.views) - num(a.views),
        conversion: (a, b) => num(b.conversionPercent) - num(a.conversionPercent),
        claims: (a, b) => b.freeClaims - a.freeClaims,
        name: (a, b) => String(a.name).localeCompare(String(b.name)),
      };
      products.sort((a, b) => cmp[sort](a, b) || String(a.name).localeCompare(String(b.name)));

      return { range: { from, to }, timezone: 'Asia/Karachi', trackingSince, viewsAvailable: !!trackingSince, totalRevenue, products };
    });
  }

  async getProductTable(sellerId: string, storeId: string, query: any) {
    const t = await this.buildProductTable(sellerId, storeId, query);
    const page = clampInt(query.page, 1, 1, 100000);
    const limit = clampInt(query.limit, 20, 1, 100);
    const total = t.products.length;
    return {
      success: true,
      data: {
        range: t.range, timezone: t.timezone, trackingSince: t.trackingSince, viewsAvailable: t.viewsAvailable,
        totalRevenue: t.totalRevenue, // = Overview "Order value (booked)" for the same range, including products not on this page
        pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
        products: t.products.slice((page - 1) * limit, page * limit),
      },
    };
  }

  async exportProductTableCsv(sellerId: string, storeId: string, query: any): Promise<string> {
    const t = await this.buildProductTable(sellerId, storeId, query);
    const header = ['Product', 'Type', 'Views', 'Orders', 'Revenue', 'Conversion %', 'Free claims'];
    const rows = t.products.map((p) => [p.name, p.type, p.views ?? '', p.orders, p.revenue, p.conversionPercent ?? '', p.freeClaims]);
    return toExportCsv(header, rows, { label: 'products' }).csv;
  }

  async getFreeToPaid(sellerId: string, storeId: string, query: any) {
    await this.verifyStoreOwnership(storeId, sellerId);
    const { from, to } = resolveDateRange(query, { pkt: true });
    const days = (FREE_TO_PAID_WINDOWS as readonly number[]).includes(Number(query.days)) ? Number(query.days) : 30;
    const data = await this.cached(this.key('free-to-paid', storeId, { from, to, days }), () =>
      freeToPaid(this.r.orderModel, from, to, { 'sellerOrders.storeId': storeId }, days));
    return { success: true, data: { range: { from, to }, timezone: 'Asia/Karachi', ...data } };
  }

  // ═══════════════════════════════════════════════════════════════════════
  // F3. INVENTORY INSIGHTS
  // ═══════════════════════════════════════════════════════════════════════

  async getInventoryInsights(sellerId: string, storeId: string | null | undefined) {
    const { scope, storeIds } = await this.resolveScope(sellerId, storeId);

    return this.cached(this.key('inventory-insights', this.scopeLabel(sellerId, storeId), {}), async () => {
      // Sell-through measured over the trailing 30 days — a fixed, well-understood window for a store-wide inventory snapshot (this endpoint has no range param).
      const to = new Date();
      const from = new Date();
      from.setDate(from.getDate() - 30);

      const [products, sales30d] = await Promise.all([
        this.r.productModel.find({ storeId: { $in: storeIds }, isDelete: false, status: 'active' }).select('name').lean(),
        this.aggregateProductSales(scope, from, to),
      ]);

      const productIds = products.map((p: any) => p._id.toString());
      const salesMap = new Map(sales30d.map((s) => [s.productId, s.unitsSold]));

      const variants = await this.r.productVariantModel
        .find({ productId: { $in: productIds }, isDelete: false })
        .select('productId stock')
        .lean();
      const stockByProduct = new Map<string, number>();
      for (const v of variants as any[]) {
        stockByProduct.set(v.productId, (stockByProduct.get(v.productId) ?? 0) + v.stock);
      }

      const outOfStock: any[] = [];
      const fastMoving: any[] = [];
      const slowMoving: any[] = [];
      const reorderSuggestions: any[] = [];

      for (const p of products as any[]) {
        const id = p._id.toString();
        const stock = stockByProduct.get(id) ?? 0;
        const unitsSold30d = salesMap.get(id) ?? 0;
        const sellThroughRate = unitsSold30d + stock > 0 ? this.round((unitsSold30d / (unitsSold30d + stock)) * 100) : 0;

        if (stock <= 0) {
          outOfStock.push({ productId: id, name: p.name, unitsSoldLast30Days: unitsSold30d });
          continue;
        }

        const entry = { productId: id, name: p.name, currentStock: stock, unitsSoldLast30Days: unitsSold30d, sellThroughRatePercent: sellThroughRate };
        if (sellThroughRate >= 50) fastMoving.push(entry);
        else if (unitsSold30d > 0) slowMoving.push(entry);

        // Simple reorder heuristic: selling faster than 2 weeks of stock remaining at the current 30-day pace.
        const weeklyRate = unitsSold30d / (30 / 7);
        if (weeklyRate > 0 && stock < weeklyRate * 2) {
          reorderSuggestions.push({ productId: id, name: p.name, currentStock: stock, estimatedWeeksRemaining: this.round(stock / weeklyRate) });
        }
      }

      fastMoving.sort((a, b) => b.sellThroughRatePercent - a.sellThroughRatePercent);
      slowMoving.sort((a, b) => a.sellThroughRatePercent - b.sellThroughRatePercent);

      return {
        success: true,
        data: {
          note: 'Sell-through and reorder suggestions are based on the trailing 30 days. Lost-sales-from-search cross-referencing is not available — this codebase has no search/view-event tracking to correlate against out-of-stock products.',
          outOfStock,
          fastMoving: fastMoving.slice(0, 20),
          slowMoving: slowMoving.slice(0, 20),
          reorderSuggestions: reorderSuggestions.slice(0, 20),
        },
      };
    });
  }

  // ═══════════════════════════════════════════════════════════════════════
  // F4. PAYMENT METHOD BREAKDOWN
  // ═══════════════════════════════════════════════════════════════════════

  async getPaymentMethods(sellerId: string, storeId: string | null | undefined, query: any) {
    const { scope } = await this.resolveScope(sellerId, storeId);
    const { from, to } = resolveDateRange(query, { pkt: true });

    return this.cached(this.key('payment-methods', this.scopeLabel(sellerId, storeId), { from, to }), async () => {
      const rows = await this.r.orderModel.aggregate([
        ...this.matchStage(scope, from, to),
        { $match: { 'sellerOrders.status': { $ne: 'cancelled' } } },
        { $group: { _id: '$paymentType', count: { $sum: 1 }, revenue: { $sum: '$sellerOrders.subtotal' } } },
      ]);

      const labels: Record<string, string> = { cash_on_delivery: 'Cash on Delivery', stripe: 'Card (Stripe)' };
      return {
        success: true,
        data: rows.map((r: any) => ({
          paymentType: r._id,
          label: labels[r._id] ?? r._id,
          orderCount: r.count,
          revenue: this.round(r.revenue),
        })),
      };
    });
  }

  // ═══════════════════════════════════════════════════════════════════════
  // F5. REVENUE BREAKDOWN — orders vs subscriptions
  // ═══════════════════════════════════════════════════════════════════════

  async getRevenueBreakdown(sellerId: string, storeId: string | null | undefined, query: any) {
    const { scope } = await this.resolveScope(sellerId, storeId);
    const { from, to } = resolveDateRange(query, { pkt: true });

    return this.cached(this.key('revenue-breakdown', this.scopeLabel(sellerId, storeId), { from, to }), async () => {
      const orderTotals = await this.periodTotals(scope, from, to);

      // Store memberships no longer exist; the field is kept (0) so the response shape stays stable.
      const recurringRevenue = 0;

      return {
        success: true,
        data: {
          oneTimeOrderRevenue: orderTotals.netRevenue,
          recurringSubscriptionRevenue: recurringRevenue,
          totalRevenue: this.round(orderTotals.netRevenue + recurringRevenue),
        },
      };
    });
  }

  // ═══════════════════════════════════════════════════════════════════════
  // G. EXPORT — single-store only for now; not part of the cross-store view.
  // ═══════════════════════════════════════════════════════════════════════

  private requireStoreId(storeId: string | null | undefined): string {
    if (!storeId) throw new BadRequestException('storeId is required');
    return storeId;
  }

  async exportCsv(sellerId: string, storeIdInput: string | null | undefined, query: any): Promise<string> {
    const storeId = this.requireStoreId(storeIdInput);
    await this.verifyStoreOwnership(storeId, sellerId);
    const scope = { 'sellerOrders.storeId': storeId };
    const { from, to } = resolveDateRange(query, { pkt: true });
    const section = query.section ?? 'revenue';

    switch (section) {
      case 'orders': {
        const rows = await this.r.orderModel.aggregate([
          ...this.matchStage(scope, from, to),
          { $project: { _id: 0, orderNumber: 1, createdAt: 1, status: '$sellerOrders.status', subtotal: '$sellerOrders.subtotal', paymentType: 1 } },
          { $sort: { createdAt: -1 } },
          { $limit: 5000 },
        ]);
        return toCsv(
          ['Order Number', 'Date', 'Status', 'Subtotal', 'Payment Type'],
          rows.map((r: any) => [r.orderNumber, new Date(r.createdAt).toISOString().split('T')[0], r.status, r.subtotal.toFixed(2), r.paymentType ?? '']),
        );
      }
      case 'products': {
        const rows = await this.aggregateProductSales(scope, from, to);
        rows.sort((a, b) => b.netRevenue - a.netRevenue);
        return toCsv(
          ['Product ID', 'Name', 'Order Count', 'Units Sold', 'Gross Revenue', 'Refunded', 'Net Revenue'],
          rows.map((r) => [r.productId, r.name, r.orderCount, r.unitsSold, r.grossRevenue.toFixed(2), r.refundedAmount.toFixed(2), r.netRevenue.toFixed(2)]),
        );
      }
      case 'customers': {
        const allTime = await this.allTimeCustomerAggregate(scope);
        const users = await this.r.userModel.find({ _id: { $in: allTime.map((c) => c.userId) } }).select('name email').lean();
        const userMap = new Map(users.map((u: any) => [u._id.toString(), u]));
        return toCsv(
          ['Customer', 'Email', 'Total Orders', 'Lifetime Value'],
          allTime
            .sort((a, b) => b.lifetimeValue - a.lifetimeValue)
            .map((c) => [userMap.get(c.userId)?.name ?? 'Unknown', userMap.get(c.userId)?.email ?? '', c.totalOrders, c.lifetimeValue.toFixed(2)]),
        );
      }
      case 'revenue':
      default: {
        const revenueData = await this.getRevenueOverTime(sellerId, storeId, query);
        return toCsv(
          ['Date', 'Gross Revenue', 'Net Revenue'],
          revenueData.data.series.map((s: any) => [new Date(s.date).toISOString().split('T')[0], s.grossRevenue.toFixed(2), s.netRevenue.toFixed(2)]),
        );
      }
    }
  }

  async exportPdf(sellerId: string, storeIdInput: string | null | undefined, query: any): Promise<Buffer> {
    const storeId = this.requireStoreId(storeIdInput);
    const store = await this.verifyStoreOwnership(storeId, sellerId);
    const { from, to } = resolveDateRange(query, { pkt: true });

    const [overview, revenue, traffic, topProducts] = await Promise.all([
      this.getOverview(sellerId, storeId, query),
      this.getRevenueOverTime(sellerId, storeId, query),
      this.getTrafficSources(sellerId, storeId, query),
      this.getTopProducts(sellerId, storeId, { ...query, limit: 10 }),
    ]);

    const rangeLabel = `${from.toISOString().split('T')[0]} to ${to.toISOString().split('T')[0]}`;
    const pdf = await PdfReportBuilder.create(`${store.name} — Analytics Report`, `Period: ${rangeLabel}`);

    pdf.addSectionHeading('Overview');
    pdf.addKeyValueGrid([
      { label: 'Total Revenue (net)', value: `$${overview.data.totalRevenue.toFixed(2)}` },
      { label: 'Gross Revenue', value: `$${overview.data.grossRevenue.toFixed(2)}` },
      { label: 'Total Orders', value: `${overview.data.totalOrders}` },
      { label: 'Avg Order Value', value: `$${overview.data.avgOrderValue.toFixed(2)}` },
      { label: 'Repeat Buyers', value: `${overview.data.repeatBuyerPercent}%` },
      { label: 'Refund Rate', value: `${overview.data.refundRatePercent}%` },
    ]);

    pdf.addSectionHeading('Revenue Over Time');
    if (revenue.data.series.length > 0) {
      pdf.addTable(
        ['Date', 'Gross', 'Net'],
        revenue.data.series.map((s: any) => [new Date(s.date).toISOString().split('T')[0], `$${s.grossRevenue.toFixed(2)}`, `$${s.netRevenue.toFixed(2)}`]),
      );
    } else {
      pdf.addEmptyNote('No revenue recorded in this period.');
    }

    pdf.addSectionHeading('Traffic Sources');
    pdf.addTable(
      ['Source', 'Orders', 'Revenue', '%'],
      traffic.data.breakdown.map((b: any) => [b.source, b.count, `$${b.revenue.toFixed(2)}`, `${b.percent}%`]),
    );

    pdf.addSectionHeading('Top Products by Revenue');
    if (topProducts.data.length > 0) {
      pdf.addTable(
        ['Product', 'Orders', 'Units', 'Revenue'],
        topProducts.data.map((p: any) => [p.name, p.orderCount, p.unitsSold, `$${p.revenue.toFixed(2)}`]),
      );
    } else {
      pdf.addEmptyNote('No product sales recorded in this period.');
    }

    return pdf.build();
  }

  /**
   * Report-generation entry point for a future scheduled email job — reuses
   * the exact same aggregation as `exportPdf`. No cron/email wiring is added
   * here; `SchedulerModule` (`@nestjs/schedule`) and an OTP-only
   * `EmailService` already exist in this codebase but neither is wired to
   * this yet — see the analytics report for what a follow-up needs to do.
   */
  async generateScheduledReport(sellerId: string, storeId: string, range: string): Promise<Buffer> {
    return this.exportPdf(sellerId, storeId, { range });
  }
}
