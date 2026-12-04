/* eslint-disable prettier/prettier */
import { Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { DatabaseService } from '../database/databaseservice';
import { RedisService } from '../redis/redis.service';
import { NotificationsService } from '../notifications/notifications.service';
import { NOTIFICATION_TYPES } from '../notifications/notification.types';
import { outOfStockEmail } from '../notifications/templates/notification-email.template';
import { StockVisibilityBridge } from './stock-visibility.hooks';
import { stockActionFor, stockBucketOf } from './stock-visibility.util';

const SCAN_CAP = 2000;
const chunk = <T,>(a: T[], n: number) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));

export interface StockSyncResult { hidden: number; restored: number; cleared: number }

/**
 * Physical product with no stock at all -> hidden from the marketplace (status 'inactive' + `pausedByStockAt`);
 * stock back -> the same product is switched on again. Only products WE hid carry the marker, so a seller's own
 * inactive / draft / pending products are never touched. Public queries already show only status 'active', so no
 * query had to change.
 *
 * Triggers: ProductVariant schema hooks (every single-document stock write: orders, returns, inline/bulk edits, Edit
 * form) + a reconcile every minute (covers `bulkWrite` paths and anything a hook missed).
 */
@Injectable()
export class StockVisibilityService implements OnModuleInit {
  private readonly logger = new Logger(StockVisibilityService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly redis: RedisService,
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  onModuleInit() {
    StockVisibilityBridge.handler = (ids) => {
      void this.syncProducts(ids).catch((e: any) => this.logger.warn(`stock sync failed: ${e?.message}`));
    };
  }

  /** Check the given products and hide / restore as needed. Idempotent; every write is a guarded conditional update. */
  async syncProducts(productIds: string[], now: Date = new Date()): Promise<StockSyncResult> {
    const result: StockSyncResult = { hidden: 0, restored: 0, cleared: 0 };
    const ids = [...new Set(productIds.filter((i) => /^[a-f0-9]{24}$/i.test(String(i))))];
    if (!ids.length) return result;
    const { productModel, productVariantModel } = this.db.repositories as any;

    const products: any[] = await productModel
      .find({ _id: { $in: ids }, isDelete: { $ne: true } })
      .select('name status type isDelete pausedByStockAt pausedFromStatus storeId sellerId')
      .lean();
    if (!products.length) return result;
    const variants: any[] = await productVariantModel
      .find({ productId: { $in: products.map((p) => String(p._id)) }, isDelete: false })
      .select('productId stock unlimitedStock')
      .lean();
    const byProduct = new Map<string, any[]>();
    for (const v of variants) {
      const k = String(v.productId);
      if (!byProduct.has(k)) byProduct.set(k, []);
      byProduct.get(k)!.push(v);
    }

    for (const p of products) {
      const vs = byProduct.get(String(p._id)) ?? [];
      // A physical product with no variant rows at all is a data problem, not "out of stock": leave it alone.
      if (!vs.length) continue;
      const action = stockActionFor(p, stockBucketOf(p.type, vs));
      if (action === 'none') continue;

      if (action === 'hide') {
        const res: any = await productModel.updateOne(
          { _id: p._id, status: 'active', pausedFromStatus: null, isDelete: { $ne: true } },
          { $set: { status: 'inactive', pausedByStockAt: now, statusBeforeStock: 'active' } },
        );
        if (res?.modifiedCount > 0) {
          result.hidden++;
          // Tell the seller only the first time (a seller who re-activated it by hand while empty is re-hidden silently).
          if (!p.pausedByStockAt) this.tellSeller(p);
        }
      } else if (action === 'restore') {
        const res: any = await productModel.updateOne(
          { _id: p._id, status: 'inactive', pausedByStockAt: { $ne: null }, isDelete: { $ne: true } },
          { $set: { status: 'active', pausedByStockAt: null, statusBeforeStock: null } },
        );
        if (res?.modifiedCount > 0) result.restored++;
      } else {
        const res: any = await productModel.updateOne(
          { _id: p._id, status: { $ne: 'inactive' }, pausedByStockAt: { $ne: null } },
          { $set: { pausedByStockAt: null, statusBeforeStock: null } },
        );
        if (res?.modifiedCount > 0) result.cleared++;
      }
    }
    return result;
  }

  /** In-app notification + e-mail (the e-mail honours the seller's own e-mail switch inside NotificationsService). */
  private tellSeller(p: any) {
    if (!this.notifications || !p.sellerId) return;
    const name = String(p.name ?? 'A product');
    const mail = outOfStockEmail(name, String(p.storeId));
    void this.notifications
      .notify({
        recipientId: String(p.sellerId),
        recipientRole: 'seller',
        type: NOTIFICATION_TYPES.OUT_OF_STOCK,
        title: 'Out of stock - hidden from marketplace',
        body: `"${name}" ran out of stock and is hidden from the marketplace. Add stock and it comes back by itself.`,
        data: { storeId: String(p.storeId), productId: String(p._id), link: `/store/${p.storeId}/products?status=out_of_stock` },
        email: mail,
      })
      .catch(() => {});
  }

  /** Every product still carrying the marker, plus live physical products whose variants all have zero stock. */
  async reconcile(): Promise<StockSyncResult> {
    const { productModel, productVariantModel } = this.db.repositories as any;
    const total: StockSyncResult = { hidden: 0, restored: 0, cleared: 0 };
    const add = (r: StockSyncResult) => { total.hidden += r.hidden; total.restored += r.restored; total.cleared += r.cleared; };

    // 1) Marked products: back in stock? (small set)
    const marked: any[] = await productModel.find({ pausedByStockAt: { $ne: null }, isDelete: { $ne: true } }).select('_id').limit(SCAN_CAP).lean();
    for (const part of chunk(marked.map((p) => String(p._id)), 500)) add(await this.syncProducts(part));

    // 2) Zero-stock variants of live physical products that are not hidden yet (covers bulkWrite stock changes).
    const emptyProductIds: any[] = await productVariantModel.distinct('productId', { isDelete: false, unlimitedStock: { $ne: true }, stock: { $lte: 0 } });
    for (const part of chunk(emptyProductIds.map(String).filter((i) => /^[a-f0-9]{24}$/i.test(i)), 1000)) {
      const live: any[] = await productModel
        .find({ _id: { $in: part }, status: 'active', type: 'physical', pausedByStockAt: null, pausedFromStatus: null, isDelete: { $ne: true } })
        .select('_id').limit(SCAN_CAP).lean();
      if (live.length) add(await this.syncProducts(live.map((p) => String(p._id))));
    }
    return total;
  }

  @Cron('* * * * *')
  async cron() {
    try {
      const r = await this.redis.withLock('cron-lock:stock-visibility', 5 * 60_000, async () => {
        const res = await this.reconcile();
        if (res.hidden || res.restored || res.cleared) {
          this.logger.log(`Stock visibility: ${res.hidden} hidden, ${res.restored} restored, ${res.cleared} marker(s) cleared`);
        }
      });
      if (r === 'lock_not_acquired') this.logger.debug('stock visibility skipped (lock held or Redis down)');
    } catch (err: any) {
      this.logger.error(`stock visibility reconcile failed: ${err?.message}`);
    }
  }
}
