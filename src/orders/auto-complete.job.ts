import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { DatabaseService } from 'src/database/databaseservice';
import { RedisService } from 'src/redis/redis.service';
import { OrdersService } from './orders.service';
import { autoCompleteDays } from './auto-complete.util';

const MAX_PER_RUN = 200;

/**
 * Hourly: a delivered, PAID physical package with no problem open completes by itself AUTO_COMPLETE_DAYS (default 7)
 * after delivery. Every decision and write happens in `OrdersService.autoCompletePackage` (atomic, same ledger credit
 * as the manual path); this job only finds candidates. Unpaid, held, refunded, not-received-open orders never match.
 */
@Injectable()
export class AutoCompleteJob {
  private readonly logger = new Logger(AutoCompleteJob.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly redis: RedisService,
    private readonly orders: OrdersService,
  ) {}

  @Cron('50 * * * *')
  async cron() {
    try {
      const r = await this.redis.withLock('cron-lock:auto-complete', 20 * 60_000, async () => { await this.run(); });
      if (r === 'lock_not_acquired') this.logger.debug('Skipped auto-complete (lock held or Redis down)');
    } catch (err: any) {
      this.logger.error(`Auto-complete job failed: ${err?.message}`);
    }
  }

  async run(now = new Date()): Promise<number> {
    const { orderModel } = this.db.repositories as any;
    const cutoff = new Date(now.getTime() - autoCompleteDays() * 86_400_000);
    const orders: any[] = await orderModel
      .find({
        isDelete: { $ne: true },
        paymentStatus: { $ne: 'refunded' },
        'adminHold.onHold': { $ne: true },
        $and: [
          { $or: [{ isPaid: true }, { 'sellerOrders.isPaid': true }] },
          {
            sellerOrders: {
              $elemMatch: {
                status: 'delivered',
                fulfillmentType: { $in: ['physical', 'mixed'] },
                deliveredAt: { $lte: cutoff },
                $or: [{ notReceivedAt: null }, { notReceivedResolvedAt: { $ne: null } }],
              },
            },
          },
        ],
      })
      .sort({ updatedAt: 1 })
      .limit(MAX_PER_RUN)
      .select('_id sellerOrders._id sellerOrders.status')
      .lean();

    let done = 0;
    for (const order of orders) {
      for (const p of order.sellerOrders ?? []) {
        if (p.status !== 'delivered') continue;
        try {
          const res = await this.orders.autoCompletePackage(String(order._id), String(p._id), 'auto', now);
          if (res.completed) done++;
        } catch (err: any) {
          this.logger.error(`Auto-complete failed for ${order._id}: ${err?.message}`);
        }
      }
    }
    return done;
  }
}
