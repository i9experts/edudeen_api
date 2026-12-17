import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { DatabaseService } from 'src/database/databaseservice';
import { RedisService } from 'src/redis/redis.service';
import { ActivityLogService } from 'src/activity-log/activity-log.service';
import { NotificationsService } from 'src/notifications/notifications.service';
import { NOTIFICATION_TYPES } from 'src/notifications/notification.types';
import { sellerOrdersActionFilter } from 'src/store-dashboard/action-items.util';
import { dispatchDueAt } from 'src/common/dispatch.util';

/** The reminder goes out this long AFTER the ship-by moment (a day of grace for the seller). */
export const LATE_DISPATCH_GRACE_MS = 24 * 3_600_000;
const MAX_PER_RUN = 200;

/**
 * Hourly: a paid / COD physical package still not shipped one day after its ship-by moment gets ONE
 * in-app reminder to the seller ("ship this now"). Reminder only: no status change, no penalty, no refund.
 * Orders the Edudeen team holds are skipped (the seller cannot ship them). Claimed atomically per package
 * (`lateDispatchNotifiedAt`), so two API instances or a re-run never send it twice.
 */
@Injectable()
export class LateDispatchJob {
  private readonly logger = new Logger(LateDispatchJob.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly redis: RedisService,
    private readonly activityLog: ActivityLogService,
    private readonly notifications: NotificationsService,
  ) {}

  @Cron('35 * * * *')
  async cron() {
    try {
      const r = await this.redis.withLock('cron-lock:late-dispatch', 10 * 60_000, async () => { await this.run(); });
      if (r === 'lock_not_acquired') this.logger.debug('Skipped late-dispatch reminders (lock held or Redis down)');
    } catch (err: any) {
      this.logger.error(`Late-dispatch job failed: ${err?.message}`);
    }
  }

  async run(now = new Date()): Promise<number> {
    const { orderModel } = this.db.repositories as any;
    const base = sellerOrdersActionFilter(null, 'overdue', now);
    const { $and, ...top } = base;
    const orders: any[] = await orderModel
      .find({
        ...top,
        'adminHold.onHold': { $ne: true },
        $and: [...$and, { sellerOrders: { $elemMatch: { lateDispatchNotifiedAt: null, status: { $in: ['pending', 'processing'] } } } }],
      })
      .sort({ createdAt: 1 })
      .limit(MAX_PER_RUN)
      .select('orderNumber paidAt createdAt sellerOrders._id sellerOrders.storeId sellerOrders.sellerId sellerOrders.status sellerOrders.fulfillmentType sellerOrders.fulfillmentMode sellerOrders.dispatchDays sellerOrders.lateDispatchNotifiedAt')
      .lean();

    let sent = 0;
    for (const order of orders) {
      const list: any[] = order.sellerOrders ?? [];
      for (let idx = 0; idx < list.length; idx++) {
        const so = list[idx];
        if (so.lateDispatchNotifiedAt || !['pending', 'processing'].includes(so.status)) continue;
        if (!['physical', 'mixed'].includes(so.fulfillmentType) || so.fulfillmentMode === 'platform') continue;
        const due = dispatchDueAt(order.paidAt ?? order.createdAt, so.dispatchDays);
        if (due.getTime() + LATE_DISPATCH_GRACE_MS > now.getTime()) continue;
        try {
          const res = await orderModel.updateOne(
            { _id: order._id, sellerOrders: { $elemMatch: { _id: so._id, lateDispatchNotifiedAt: null, status: { $in: ['pending', 'processing'] } } } },
            { $set: { [`sellerOrders.${idx}.lateDispatchNotifiedAt`]: now } },
          );
          if (res.modifiedCount === 0) continue;
          sent++;
          const num = order.orderNumber ?? String(order._id);
          await this.activityLog.log({
            storeId: so.storeId, category: 'orders', action: 'late_dispatch_reminder',
            description: `Reminder sent: order #${num} was due to ship by ${due.toISOString()}`,
            actorId: 'system', actorRole: 'system', targetId: String(order._id), targetType: 'order',
          });
          this.notifications.notify({
            recipientId: String(so.sellerId), recipientRole: 'seller', type: NOTIFICATION_TYPES.LATE_DISPATCH_REMINDER,
            title: 'Please ship this order now',
            body: `Order #${num} was due to ship on time and is still waiting. Buyers expect their parcel soon - please ship it today.`,
            data: { orderId: String(order._id), orderNumber: order.orderNumber, storeId: so.storeId, link: `/store/${so.storeId}/orders?tab=needs_action` },
          }).catch(() => {});
        } catch (err: any) {
          this.logger.error(`Late-dispatch reminder failed for ${order._id}: ${err?.message}`);
        }
      }
    }
    return sent;
  }
}
