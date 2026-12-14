import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { DatabaseService } from 'src/database/databaseservice';
import { RedisService } from 'src/redis/redis.service';
import { ActivityLogService } from 'src/activity-log/activity-log.service';
import { NotificationsService } from 'src/notifications/notifications.service';
import { NOTIFICATION_TYPES } from 'src/notifications/notification.types';

/**
 * Hourly: a pickup parcel whose collection deadline passed (and was never collected or returned) is FLAGGED once
 * (`pickupHandover.expiredAt`) and the buyer + seller are told. Flag + notify only: no refund, no status change, no stock.
 */
@Injectable()
export class OrderPickupJob {
  private readonly logger = new Logger(OrderPickupJob.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly redis: RedisService,
    private readonly activityLog: ActivityLogService,
    private readonly notifications: NotificationsService,
  ) {}

  @Cron('20 * * * *')
  async cron() {
    try {
      const r = await this.redis.withLock('cron-lock:pickup-expiry', 10 * 60_000, async () => { await this.run(); });
      if (r === 'lock_not_acquired') this.logger.debug('Skipped pickup expiry (lock held or Redis down)');
    } catch (err: any) {
      this.logger.error(`Pickup expiry job failed: ${err?.message}`);
    }
  }

  async run(now = new Date()): Promise<number> {
    const { orderModel } = this.db.repositories as any;
    const orders: any[] = await orderModel
      .find({
        deliveryType: 'pickup',
        isDelete: { $ne: true },
        sellerOrders: { $elemMatch: { 'pickupHandover.deadlineAt': { $lte: now }, 'pickupHandover.collectedAt': null, 'pickupHandover.returnedAt': null, 'pickupHandover.expiredAt': null } },
      })
      .limit(200)
      .select('orderNumber userId pickupPoint sellerOrders._id sellerOrders.storeId sellerOrders.sellerId sellerOrders.pickupHandover')
      .lean();

    let flagged = 0;
    for (const order of orders) {
      const list: any[] = order.sellerOrders ?? [];
      for (let idx = 0; idx < list.length; idx++) {
        const h = list[idx].pickupHandover;
        if (!h?.readyAt || h.collectedAt || h.returnedAt || h.expiredAt || !h.deadlineAt || new Date(h.deadlineAt) > now) continue;
        try {
          const base = `sellerOrders.${idx}.pickupHandover`;
          // Atomic claim: two API instances flag (and notify) once.
          const res = await orderModel.updateOne(
            { _id: order._id, [`sellerOrders.${idx}._id`]: list[idx]._id, [`${base}.expiredAt`]: null, [`${base}.collectedAt`]: null, [`${base}.returnedAt`]: null },
            { $set: { [`${base}.expiredAt`]: now } },
          );
          if (res.modifiedCount === 0) continue;
          flagged++;
          const num = order.orderNumber ?? String(order._id);
          await this.activityLog.log({
            storeId: list[idx].storeId, category: 'orders', action: 'pickup_expired',
            description: `Order #${num} was not collected before the deadline`,
            actorId: 'system', actorRole: 'system', targetId: String(order._id), targetType: 'order',
          });
          this.notifications.notify({
            recipientId: order.userId, recipientRole: 'user', type: NOTIFICATION_TYPES.PICKUP_EXPIRED,
            title: 'Your parcel was not collected in time',
            body: `Order #${num} was not collected from ${order.pickupPoint?.name ?? 'the pickup point'} before the deadline and will go back to the seller. Contact support if you still want it.`,
            data: { orderId: String(order._id), orderNumber: order.orderNumber, link: `/account/orders/${order._id}` },
          }).catch(() => {});
          this.notifications.notify({
            recipientId: String(list[idx].sellerId), recipientRole: 'seller', type: NOTIFICATION_TYPES.PICKUP_EXPIRED,
            title: 'A pickup parcel was not collected',
            body: `Order #${num} was not collected before the deadline. Take the parcel back, then record "Returned to me" on the order.`,
            data: { orderId: String(order._id), orderNumber: order.orderNumber, storeId: list[idx].storeId, link: `/store/${list[idx].storeId}/orders?tab=all&q=${encodeURIComponent(String(num))}` },
          }).catch(() => {});
        } catch (err: any) {
          this.logger.error(`Pickup expiry failed for ${order._id}: ${err?.message}`);
        }
      }
    }
    return flagged;
  }
}
