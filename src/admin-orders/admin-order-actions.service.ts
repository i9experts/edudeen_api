import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { Connection, Model, isValidObjectId } from 'mongoose';
import { randomBytes } from 'crypto';
import { DatabaseService } from '../database/databaseservice';
import { ActivityLogService } from '../activity-log/activity-log.service';
import { NotificationsService } from '../notifications/notifications.service';
import { TrustService } from '../trust/trust.service';
import { TrustAdvanceService } from '../trust/trust-advance.service';
import { NOTIFICATION_TYPES } from '../notifications/notification.types';
import {
  notificationEmailShell,
  orderPlacedEmail,
} from '../notifications/templates/notification-email.template';
import { RefundRequestService } from '../refund-request/refund-request.service';
import { PaymentService } from '../payment/payment.service';
import { isPackagePaid } from '../orders/package-paid.util';
import { cleanTracking } from '../orders/tracking.util';
import {
  codSignalsFor,
  computeCodRisk,
} from '../ai-studio/features/cod-risk.service';
import { OrderEvent } from './schemas/order-event.schema';
import {
  type AddressInput,
  addressChanges,
  addressEditBlockedReason,
  buildTimeline,
  cleanAddress,
  deliveryIssueBlockedReason,
  deriveOrderStatus,
  holdBlockedReason,
  reopenBlockedReason,
} from './order-actions.util';

export interface Actor {
  id: string;
  ip?: string;
  userAgent?: string;
}

const esc = (s: string | number | null | undefined) =>
  String(s ?? '').replace(
    /[&<>"']/g,
    (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        c
      ] as string,
  );
const WEB = () =>
  (process.env.WEB_APP_URL || 'https://edudeen.com').replace(/\/+$/, '');

/**
 * Order console actions for the Edudeen team. Money moves only through the existing paths (RefundRequestService for
 * refunds, coupons for goodwill), so their ledgers, idempotency and accounting postings stay in one place. Every
 * action is written to the activity log (action `admin_order_*`) and to `order_events` for the order timeline.
 */
@Injectable()
export class AdminOrderActionsService {
  private readonly logger = new Logger(AdminOrderActionsService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly activity: ActivityLogService,
    private readonly refunds: RefundRequestService,
    private readonly payments: PaymentService,
    @InjectModel(OrderEvent.name) private readonly events: Model<OrderEvent>,
    @InjectConnection() private readonly connection: Connection,
    @Optional() private readonly notifications?: NotificationsService,
    @Optional() private readonly trust?: TrustService,
    @Optional() private readonly trustAdvance?: TrustAdvanceService,
  ) {}

  private get r() {
    return this.db.repositories;
  }

  private async load(orderId: string): Promise<any> {
    if (!isValidObjectId(orderId))
      throw new NotFoundException('Order not found');
    const order: any = await this.r.orderModel.findOne({
      _id: orderId,
      isDelete: false,
    });
    if (!order) throw new NotFoundException('Order not found');
    return order;
  }

  private pkg(order: any, sellerOrderId: string) {
    const idx = (order.sellerOrders ?? []).findIndex(
      (so: any) => String(so._id) === String(sellerOrderId),
    );
    if (idx === -1)
      throw new NotFoundException('Package not found on this order');
    return { idx, so: order.sellerOrders[idx] };
  }

  private async record(
    order: any,
    actor: Actor,
    type: string,
    message: string,
    data: Record<string, unknown> | null = null,
    opts: { storeId?: string | null; internal?: boolean } = {},
  ) {
    await this.events
      .create({
        orderId: String(order._id),
        type,
        message,
        actorId: actor.id,
        actorRole: 'admin',
        data,
        internal: opts.internal !== false,
      })
      .catch((e) => this.logger.warn(`order event not stored: ${e?.message}`));
    void this.activity
      .log({
        storeId: opts.storeId ?? 'platform',
        category: 'orders',
        action: `admin_order_${type}`,
        description: `Order #${order.orderNumber}: ${message}`,
        actorId: actor.id,
        actorRole: 'admin',
        targetId: String(order._id),
        targetType: 'order',
        ip: actor.ip,
        userAgent: actor.userAgent,
        metadata: data ?? undefined,
      })
      .catch(() => undefined);
  }

  private tell(
    recipientId: string | null | undefined,
    role: 'user' | 'seller',
    title: string,
    body: string,
    data: Record<string, unknown>,
    email?: { subject: string; html: string },
  ) {
    if (!recipientId || !this.notifications) return;
    void this.notifications
      .notify({
        recipientId,
        recipientRole: role,
        type: NOTIFICATION_TYPES.ORDER_UPDATED,
        title,
        body,
        data,
        ...(email ? { email } : {}),
      } as any)
      .catch(() => undefined);
  }

  private tellSellers(
    order: any,
    title: string,
    body: string,
    filter: (so: any) => boolean = () => true,
  ) {
    const seen = new Set<string>();
    for (const so of order.sellerOrders ?? []) {
      if (!filter(so) || seen.has(String(so.sellerId))) continue;
      seen.add(String(so.sellerId));
      this.tell(so.sellerId, 'seller', title, body, {
        orderId: String(order._id),
        orderNumber: String(order.orderNumber ?? ''),
        storeId: so.storeId,
        link: `/store/${so.storeId}/orders`,
      });
    }
  }

  // ── Read side: risk score and timeline ───────────────────────────────────────
  /** COD risk score (same deterministic rules sellers see), or null for prepaid orders. */
  async codRisk(order: any) {
    if (order.paymentType !== 'cash_on_delivery') return null;
    // The Trust & Safety score taken when the order was placed is the one that counts.
    if (order.trustRisk)
      return {
        score: order.trustRisk.score,
        level: order.trustRisk.level === 'blocked' ? 'high' : order.trustRisk.level,
        factors: order.trustRisk.reasons ?? [],
      };
    try {
      const [user, past] = await Promise.all([
        this.r.userModel
          .findById(order.userId)
          .select('createdAt')
          .lean()
          .catch(() => null),
        this.r.orderModel
          .find({ userId: order.userId, _id: { $ne: order._id } })
          .select(
            'totalAmount orderStatus paymentStatus isPaid hasReturn createdAt',
          )
          .limit(100)
          .lean(),
      ]);
      return computeCodRisk(codSignalsFor(order, user as any, past as any[]));
    } catch {
      return null;
    }
  }

  async timeline(orderId: string) {
    if (!isValidObjectId(orderId))
      throw new NotFoundException('Order not found');
    const order: any = await this.r.orderModel
      .findOne({ _id: orderId })
      .select('+sellerOrders.staffActions')
      .lean();
    if (!order) throw new NotFoundException('Order not found');
    const storeIds = (order.sellerOrders ?? [])
      .map((so: any) => so.storeId)
      .filter(Boolean);
    const StaffNote = this.connection.models.StaffNote;
    const [stores, events, refunds, notes, activity] = await Promise.all([
      this.r.storeModel
        .find({ _id: { $in: storeIds } })
        .select('name')
        .lean(),
      this.events.find({ orderId }).sort({ createdAt: -1 }).limit(300).lean(),
      this.r.refundRequestModel
        .find({ orderId, isDelete: { $ne: true } })
        .select('history reason buyerRefundAmount buyerRefundCurrency storeId')
        .lean(),
      StaffNote
        ? StaffNote.find({ entityType: 'order', entityId: orderId })
            .sort({ createdAt: -1 })
            .limit(200)
            .lean()
        : Promise.resolve([]),
      this.r.activityLogModel
        .find({ targetId: orderId })
        .sort({ createdAt: -1 })
        .limit(300)
        .select('action description actorId actorName storeId createdAt')
        .lean(),
    ]);
    const actorIds = new Set<string>();
    for (const so of order.sellerOrders ?? []) {
      for (const a of so.staffActions ?? [])
        if (a.staffId) actorIds.add(String(a.staffId));
      for (const d of so.deliveryIssues ?? [])
        if (d.by) actorIds.add(String(d.by));
    }
    for (const id of [
      order.adminHold?.heldBy,
      order.adminHold?.releasedBy,
      ...(order.adminFlags ?? []).map((f: any) => f.by),
      ...(order.codConfirmations ?? []).map((c: any) => c.by),
      ...(events as any[]).map((e) => e.actorId),
      ...(activity as any[]).map((a) => a.actorId),
    ]) {
      if (id && isValidObjectId(String(id))) actorIds.add(String(id));
    }
    for (const r of refunds as any[])
      for (const h of r.history ?? [])
        if (h.by && isValidObjectId(String(h.by))) actorIds.add(String(h.by));
    const ids = [...actorIds].filter((id) => isValidObjectId(id));
    const [admins, users] = await Promise.all([
      ids.length
        ? this.r.adminModel
            .find({ _id: { $in: ids } })
            .select('name email')
            .lean()
        : [],
      ids.length
        ? this.r.userModel
            .find({ _id: { $in: ids } })
            .select('name')
            .lean()
        : [],
    ]);
    const names = new Map<string, string>();
    for (const u of users as any[]) names.set(String(u._id), u.name ?? 'Buyer');
    for (const a of admins as any[])
      names.set(String(a._id), a.name ?? a.email ?? 'Edudeen team');
    return {
      success: true,
      data: buildTimeline({
        order,
        events: events as any[],
        refunds: refunds as any[],
        notes: notes as any[],
        activity: activity as any[],
        names,
        storeNames: new Map(
          (stores as any[]).map((s) => [String(s._id), s.name ?? 'Store']),
        ),
      }),
    };
  }

  // ── Refunds & goodwill ───────────────────────────────────────────────────────
  refundPreview(
    orderId: string,
    dto: {
      sellerOrderId: string;
      lines: { itemId: string; quantity?: number }[];
    },
  ) {
    return this.refunds.refundPreview(orderId, dto.sellerOrderId, dto.lines);
  }

  async refund(
    orderId: string,
    actor: Actor,
    dto: {
      sellerOrderId: string;
      lines: { itemId: string; quantity?: number }[];
      reason: string;
      restock?: boolean;
      manualMethod?: string;
      manualReference?: string;
    },
  ) {
    const order = await this.load(orderId);
    const res: any = await this.refunds.adminRefund(actor.id, {
      orderId,
      ...dto,
    });
    const d = res?.data ?? {};
    const { so } = this.pkg(order, dto.sellerOrderId);
    await this.record(
      order,
      actor,
      'refund',
      `Refunded ${d.buyerRefundAmount ?? ''} ${d.buyerRefundCurrency ?? ''}`.trim() +
        ` (${dto.lines.length} line${dto.lines.length === 1 ? '' : 's'})`,
      {
        detail: dto.reason,
        sellerOrderId: dto.sellerOrderId,
        manualMethod: dto.manualMethod ?? null,
        manualReference: dto.manualReference ?? null,
        restock: dto.restock !== false,
        ...d,
      },
      { storeId: so.storeId },
    );
    return res;
  }

  /**
   * Edudeen-funded goodwill: a personal single-use PLATFORM coupon for the buyer (Coupon.platformFunded), so the
   * seller is credited the full price on the next order and Edudeen bears the discount.
   */
  async goodwill(
    orderId: string,
    actor: Actor,
    dto: {
      discountType: 'percentage' | 'fixed';
      value: number;
      expiresInDays?: number;
      reason: string;
    },
  ) {
    const order = await this.load(orderId);
    if (!order.userId)
      throw new BadRequestException('This order has no buyer account');
    const value = Math.round(Number(dto.value) * 100) / 100;
    if (dto.discountType === 'percentage' && !(value > 0 && value <= 50))
      throw new BadRequestException(
        'A goodwill percentage must be between 1 and 50',
      );
    if (
      dto.discountType === 'fixed' &&
      !(value > 0 && value <= Math.max(1, Number(order.totalAmount) || 0))
    )
      throw new BadRequestException(
        'A goodwill amount can be at most the order total',
      );
    const days = Math.min(
      180,
      Math.max(7, Math.floor(Number(dto.expiresInDays) || 30)),
    );
    const expiresAt = new Date(Date.now() + days * 86_400_000);
    const recent = await this.events.countDocuments({
      orderId,
      type: 'goodwill',
      createdAt: { $gt: new Date(Date.now() - 60_000) },
    });
    if (recent)
      throw new BadRequestException(
        'A goodwill coupon was just issued for this order',
      );
    const code = `GW${randomBytes(4).toString('hex').toUpperCase()}`;
    await this.r.couponModel.create({
      scope: 'platform',
      adminId: actor.id,
      code,
      discountType: dto.discountType,
      discountValue: value,
      currency: dto.discountType === 'fixed' ? (order.currency ?? 'PKR') : null,
      minOrderAmount: null,
      usageLimit: 1,
      perCustomerLimit: 1,
      expiresAt,
      ownerUserId: order.userId,
      platformFunded: true,
    });
    const label =
      dto.discountType === 'percentage'
        ? `${value}% off`
        : `${order.currency ?? ''} ${value} off`.trim();
    this.tell(
      order.userId,
      'user',
      'A gift from Edudeen',
      `Sorry about order #${order.orderNumber}. Use code ${code} for ${label} on your next order (valid until ${expiresAt.toDateString()}, single use).`,
      { orderId: String(order._id), code, link: '/cart' },
      {
        subject: 'A gift from Edudeen',
        html: notificationEmailShell(
          'A gift from Edudeen',
          `<p>Sorry about order <strong>#${esc(order.orderNumber)}</strong>. Use code <strong>${esc(code)}</strong> at checkout for <strong>${esc(label)}</strong> on your next order.</p><p>It works once and is valid until ${esc(expiresAt.toDateString())}.</p>`,
          { label: 'Shop now', url: WEB() },
        ),
      },
    );
    await this.record(
      order,
      actor,
      'goodwill',
      `Goodwill coupon ${code} (${label}, ${days} days)`,
      {
        detail: dto.reason,
        code,
        discountType: dto.discountType,
        value,
        expiresAt,
      },
      { internal: false },
    );
    return { success: true, data: { code, label, expiresAt } };
  }

  // ── Hold & verify ────────────────────────────────────────────────────────────
  async hold(
    orderId: string,
    actor: Actor,
    dto: { reason: string; sellerNote?: string },
  ) {
    const order = await this.load(orderId);
    const blocked = holdBlockedReason(order);
    if (blocked) throw new BadRequestException(blocked);
    const sellerNote =
      String(dto.sellerNote ?? '')
        .trim()
        .slice(0, 300) || null;
    const res = await this.r.orderModel.updateOne(
      { _id: order._id, 'adminHold.onHold': { $ne: true } },
      {
        $set: {
          adminHold: {
            onHold: true,
            reason: dto.reason.trim(),
            sellerNote,
            heldBy: actor.id,
            heldAt: new Date(),
            releasedBy: null,
            releasedAt: null,
          },
        },
      },
    );
    if (!res.modifiedCount)
      throw new BadRequestException('This order is already on hold');
    this.tellSellers(
      order,
      `Order #${order.orderNumber} is on hold`,
      `Don't ship order #${order.orderNumber} yet — the Edudeen team put it on hold.${sellerNote ? ` ${sellerNote}` : ''}`,
      (so) => ['pending', 'processing'].includes(so.status),
    );
    await this.record(order, actor, 'hold', 'Put on hold', {
      detail: dto.reason,
      sellerNote,
    });
    return { success: true, message: 'Order put on hold' };
  }

  async release(orderId: string, actor: Actor, dto: { note?: string }) {
    const order = await this.load(orderId);
    if (!order.adminHold?.onHold)
      throw new BadRequestException('This order is not on hold');
    const res = await this.r.orderModel.updateOne(
      { _id: order._id, 'adminHold.onHold': true },
      {
        $set: {
          'adminHold.onHold': false,
          'adminHold.releasedBy': actor.id,
          'adminHold.releasedAt': new Date(),
        },
      },
    );
    if (!res.modifiedCount)
      throw new BadRequestException('This order is not on hold');
    this.tellSellers(
      order,
      `Order #${order.orderNumber} can be shipped`,
      `The hold on order #${order.orderNumber} was released — you can ship it now.`,
      (so) => ['pending', 'processing'].includes(so.status),
    );
    await this.record(order, actor, 'release', 'Hold released', {
      detail: dto.note ?? null,
    });
    return { success: true, message: 'Hold released' };
  }

  async bulk(
    kind: 'hold' | 'release',
    actor: Actor,
    dto: { ids: string[]; reason?: string; sellerNote?: string },
  ) {
    const results: { id: string; ok: boolean; error?: string }[] = [];
    for (const id of [...new Set(dto.ids)]) {
      try {
        if (kind === 'hold')
          await this.hold(id, actor, {
            reason: String(dto.reason ?? ''),
            sellerNote: dto.sellerNote,
          });
        else await this.release(id, actor, {});
        results.push({ id, ok: true });
      } catch (e: any) {
        results.push({
          id,
          ok: false,
          error: String(e?.message ?? e).slice(0, 200),
        });
      }
    }
    return {
      success: true,
      data: {
        done: results.filter((r) => r.ok).length,
        failed: results.filter((r) => !r.ok).length,
        results,
      },
    };
  }

  async addFlag(
    orderId: string,
    actor: Actor,
    dto: { kind: string; note?: string },
  ) {
    const order = await this.load(orderId);
    if ((order.adminFlags ?? []).some((f: any) => f.kind === dto.kind))
      throw new BadRequestException('This flag is already set');
    await this.r.orderModel.updateOne(
      { _id: order._id },
      {
        $push: {
          adminFlags: {
            kind: dto.kind,
            note:
              String(dto.note ?? '')
                .trim()
                .slice(0, 300) || null,
            by: actor.id,
            at: new Date(),
          },
        },
      },
    );
    await this.record(
      order,
      actor,
      'flag',
      `Flagged: ${dto.kind.replace('_', ' ')}`,
      { detail: dto.note ?? null, kind: dto.kind },
    );
    return { success: true, message: 'Flag added' };
  }

  async removeFlag(orderId: string, actor: Actor, kind: string) {
    const order = await this.load(orderId);
    const res = await this.r.orderModel.updateOne(
      { _id: order._id },
      { $pull: { adminFlags: { kind } } },
    );
    if (!res.modifiedCount)
      throw new BadRequestException('This flag is not set');
    await this.record(
      order,
      actor,
      'unflag',
      `Flag removed: ${kind.replace('_', ' ')}`,
      { kind },
    );
    return { success: true, message: 'Flag removed' };
  }

  async codConfirmation(
    orderId: string,
    actor: Actor,
    dto: { outcome: string; note?: string },
  ) {
    const order = await this.load(orderId);
    if (order.paymentType !== 'cash_on_delivery')
      throw new BadRequestException(
        'Phone confirmation is for cash-on-delivery orders',
      );
    if (['cancelled', 'completed'].includes(order.orderStatus))
      throw new BadRequestException(`This order is ${order.orderStatus}`);
    if ((order.codConfirmations ?? []).length >= 20)
      throw new BadRequestException(
        'Too many call attempts recorded on this order',
      );
    await this.r.orderModel.updateOne(
      { _id: order._id },
      {
        $push: {
          codConfirmations: {
            outcome: dto.outcome,
            note:
              String(dto.note ?? '')
                .trim()
                .slice(0, 300) || null,
            by: actor.id,
            at: new Date(),
          },
        },
      },
    );
    await this.record(
      order,
      actor,
      'cod_call',
      `COD call: ${dto.outcome.replace('_', ' ')}`,
      {
        detail: dto.note ?? null,
        outcome: dto.outcome,
        attempt: (order.codConfirmations ?? []).length + 1,
      },
    );
    return {
      success: true,
      data: { attempts: (order.codConfirmations ?? []).length + 1 },
    };
  }

  // ── Edit & contact ───────────────────────────────────────────────────────────
  async editAddress(
    orderId: string,
    actor: Actor,
    dto: Record<string, unknown> & { reason: string },
  ) {
    const order = await this.load(orderId);
    const blocked = addressEditBlockedReason(order);
    if (blocked) throw new BadRequestException(blocked);
    const before = order.shippingAddress
      ? (order.shippingAddress.toObject?.() ?? order.shippingAddress)
      : null;
    let next;
    try {
      next = cleanAddress(dto as AddressInput, before);
    } catch (e: any) {
      throw new BadRequestException(e?.message ?? 'Check the address');
    }
    const changes = addressChanges(before, next);
    if (!changes.length) throw new BadRequestException('Nothing changed');
    // Optimistic check: no package may have shipped or been booked in the meantime.
    const res = await this.r.orderModel.updateOne(
      {
        _id: order._id,
        'sellerOrders.status': { $nin: ['shipped', 'delivered', 'completed'] },
        'sellerOrders.shipment.trackingNumber': { $in: [null, ''] },
      },
      { $set: { shippingAddress: next } },
    );
    if (!res.matchedCount)
      throw new BadRequestException(
        'A package shipped or was booked meanwhile — the address can no longer change',
      );
    this.tellSellers(
      order,
      `New delivery address for order #${order.orderNumber}`,
      `The Edudeen team changed the delivery address of order #${order.orderNumber}. Please use the new address.`,
      (so) => so.fulfillmentType !== 'digital' && so.status !== 'cancelled',
    );
    await this.record(order, actor, 'address', 'Delivery address changed', {
      detail: changes.join('\n'),
      reason: dto.reason,
      before,
      after: next,
    });
    return { success: true, data: next };
  }

  async resendEmail(orderId: string, actor: Actor) {
    const order = await this.load(orderId);
    const recent = await this.events.countDocuments({
      orderId,
      type: 'email',
      createdAt: { $gt: new Date(Date.now() - 10 * 60_000) },
    });
    if (recent)
      throw new BadRequestException(
        'The confirmation was sent in the last 10 minutes — wait a little before sending it again',
      );
    if (!this.notifications)
      throw new BadRequestException('Emails are not available right now');
    await this.notifications.notify({
      recipientId: order.userId,
      recipientRole: 'user',
      type: NOTIFICATION_TYPES.ORDER_UPDATED,
      title: 'Your order confirmation',
      body: `We sent the confirmation for order #${order.orderNumber} to your email again.`,
      data: {
        orderId: String(order._id),
        link: `/account/orders/${order._id}`,
      },
      email: orderPlacedEmail(order.toObject?.() ?? order),
    } as any);
    await this.record(
      order,
      actor,
      'email',
      'Order confirmation emailed to the buyer again',
      null,
      { internal: false },
    );
    return { success: true, message: 'Confirmation sent' };
  }

  /** Starts a return / refund request for the buyer (same flow and seller review as a buyer's own request). */
  async startReturn(
    orderId: string,
    actor: Actor,
    dto: {
      sellerOrderId: string;
      itemIds: string[];
      reason: string;
      note?: string;
    },
  ) {
    const order = await this.load(orderId);
    const { so } = this.pkg(order, dto.sellerOrderId);
    const res: any = await this.refunds.createRequest(actor.id, 'admin', {
      orderId,
      sellerOrderId: dto.sellerOrderId,
      itemIds: dto.itemIds,
      reason: dto.reason,
    } as any);
    this.tell(
      so.sellerId,
      'seller',
      'New return request',
      `The Edudeen team opened a return on ${dto.itemIds.length} item(s) of order #${order.orderNumber} for the buyer — ${dto.reason.slice(0, 160)}`,
      {
        orderId: String(order._id),
        orderNumber: String(order.orderNumber ?? ''),
        storeId: so.storeId,
        link: `/store/${so.storeId}/returns`,
      },
    );
    await this.record(
      order,
      actor,
      'return',
      `Return opened for ${dto.itemIds.length} item(s)`,
      {
        detail: [dto.reason, dto.note].filter(Boolean).join(' · '),
        sellerOrderId: dto.sellerOrderId,
      },
      { storeId: so.storeId },
    );
    return res;
  }

  // ── Delivery problems ────────────────────────────────────────────────────────
  async failedDelivery(
    orderId: string,
    actor: Actor,
    dto: {
      sellerOrderId: string;
      reason: string;
      note?: string;
      notifyBuyer?: boolean;
    },
  ) {
    const order = await this.load(orderId);
    const { idx, so } = this.pkg(order, dto.sellerOrderId);
    const blocked = deliveryIssueBlockedReason(so, 'failed_attempt');
    if (blocked) throw new BadRequestException(blocked);
    const entry = {
      kind: 'failed_attempt',
      reason: dto.reason.trim(),
      note: String(dto.note ?? '').trim() || null,
      rescheduledFor: null,
      by: actor.id,
      at: new Date(),
    };
    await this.r.orderModel.updateOne(
      { _id: order._id, [`sellerOrders.${idx}._id`]: so._id },
      {
        $push: { [`sellerOrders.${idx}.deliveryIssues`]: entry },
        $inc: { [`sellerOrders.${idx}.deliveryAttempts`]: 1 },
      },
    );
    void this.trust?.recordDeliveryOutcome(
      String(order._id),
      String(so._id),
      /refus/i.test(entry.reason) ? 'refused' : 'failed',
      'failed_delivery',
      entry.reason,
    );
    if (dto.notifyBuyer !== false)
      this.tell(
        order.userId,
        'user',
        'We missed you',
        `The courier couldn't deliver order #${order.orderNumber} (${dto.reason.trim()}). They will try again — please keep your phone on.`,
        { orderId: String(order._id), link: `/account/orders/${order._id}` },
      );
    this.tell(
      so.sellerId,
      'seller',
      `Delivery attempt failed — order #${order.orderNumber}`,
      `Reason: ${dto.reason.trim()}`,
      {
        orderId: String(order._id),
        storeId: so.storeId,
        link: `/store/${so.storeId}/orders`,
      },
    );
    await this.record(
      order,
      actor,
      'failed_attempt',
      'Delivery attempt failed',
      { detail: dto.reason, attempt: (so.deliveryAttempts ?? 0) + 1 },
      { storeId: so.storeId },
    );
    return {
      success: true,
      data: { attempts: (so.deliveryAttempts ?? 0) + 1 },
    };
  }

  async reschedule(
    orderId: string,
    actor: Actor,
    dto: {
      sellerOrderId: string;
      date: string;
      note?: string;
      notifyBuyer?: boolean;
    },
  ) {
    const order = await this.load(orderId);
    const { idx, so } = this.pkg(order, dto.sellerOrderId);
    const blocked = deliveryIssueBlockedReason(so, 'rescheduled');
    if (blocked) throw new BadRequestException(blocked);
    const when = new Date(dto.date);
    const now = Date.now();
    if (
      Number.isNaN(when.getTime()) ||
      when.getTime() < now - 86_400_000 ||
      when.getTime() > now + 30 * 86_400_000
    )
      throw new BadRequestException('Choose a date within the next 30 days');
    const entry = {
      kind: 'rescheduled',
      reason: null,
      note: String(dto.note ?? '').trim() || null,
      rescheduledFor: when,
      by: actor.id,
      at: new Date(),
    };
    await this.r.orderModel.updateOne(
      { _id: order._id },
      { $push: { [`sellerOrders.${idx}.deliveryIssues`]: entry } },
    );
    const day = when.toDateString();
    if (dto.notifyBuyer !== false)
      this.tell(
        order.userId,
        'user',
        'New delivery date',
        `Order #${order.orderNumber} will now be delivered on ${day}.`,
        { orderId: String(order._id), link: `/account/orders/${order._id}` },
      );
    await this.record(
      order,
      actor,
      'rescheduled',
      `Delivery rescheduled to ${day}`,
      { detail: dto.note ?? null, date: when },
      { storeId: so.storeId },
    );
    return { success: true, message: 'Delivery rescheduled' };
  }

  /**
   * The parcel came back to the seller. Paid package: everything still unrefunded is refunded (same money path as a
   * refund, stock optional). Unpaid cash-on-delivery package: no money moved, so its items are cancelled, stock goes
   * back and any gift card share is restored. Either way the package ends cancelled with the reason recorded.
   */
  async returnToSender(
    orderId: string,
    actor: Actor,
    dto: {
      sellerOrderId: string;
      reason: string;
      restock?: boolean;
      manualMethod?: string;
      manualReference?: string;
    },
  ) {
    const order = await this.load(orderId);
    const { so } = this.pkg(order, dto.sellerOrderId);
    const blocked = deliveryIssueBlockedReason(so, 'returned_to_sender');
    if (blocked) throw new BadRequestException(blocked);
    const restock = dto.restock !== false;
    const reason = `Returned to sender: ${dto.reason.trim()}`;
    void this.trust?.recordDeliveryOutcome(
      String(order._id),
      String(so._id),
      /refus/i.test(dto.reason) ? 'refused' : 'returned',
      'return_to_sender',
      dto.reason,
    );
    // Trust & Safety advance on this package: kept to cover the delivery (setting) or refunded. Never throws.
    void this.trustAdvance?.onReturned(String(order._id), String(so._id));
    const open = (so.items ?? []).filter(
      (i: any) => !['cancelled', 'refunded'].includes(i.status),
    );
    if (!open.length)
      throw new BadRequestException('Nothing left on this package');
    let refunded: any = null;
    if (isPackagePaid(order, so) && order.paymentType !== 'free') {
      refunded = await this.refunds.adminRefund(actor.id, {
        orderId,
        sellerOrderId: dto.sellerOrderId,
        lines: open.map((i: any) => ({ itemId: String(i._id) })),
        reason,
        restock,
        manualMethod: dto.manualMethod ?? null,
        manualReference: dto.manualReference ?? null,
      });
    } else {
      if (restock) {
        for (const i of open) {
          if (i.type === 'physical' && i.variantId)
            await this.r.productVariantModel.updateOne(
              { _id: i.variantId, unlimitedStock: { $ne: true } },
              { $inc: { stock: i.quantity } },
            );
        }
      }
      await this.payments.restoreGiftCardForItems(
        order,
        so,
        open,
        `rto-${so._id}`,
      );
    }
    const now = new Date();
    const live = await this.r.orderModel.findById(order._id);
    const lso: any = (live?.sellerOrders as any[] | undefined)?.find(
      (x: any) => String(x._id) === String(so._id),
    );
    if (live && lso) {
      for (const i of lso.items ?? []) {
        if (i.status !== 'refunded' && i.status !== 'cancelled') {
          i.status = 'cancelled';
          i.cancelledAt = now;
          i.cancelledBy = 'admin';
          i.cancelReason = reason;
        }
      }
      lso.status = 'cancelled';
      lso.cancelledAt = now;
      lso.cancelReason = reason;
      lso.deliveryIssues = [
        ...(lso.deliveryIssues ?? []),
        {
          kind: 'returned_to_sender',
          reason: dto.reason.trim(),
          note: null,
          rescheduledFor: null,
          by: actor.id,
          at: now,
        },
      ];
      live.orderStatus = deriveOrderStatus(
        (live.sellerOrders as any[]).map((x: any) => x.status),
        live.orderStatus,
      );
      await live.save();
    }
    this.tell(
      order.userId,
      'user',
      'Your parcel came back',
      `Order #${order.orderNumber}${(order.sellerOrders ?? []).length > 1 ? ` (${so.items?.length ?? 0} item(s))` : ''} could not be delivered and went back to the seller.${refunded ? ' Your refund is on its way.' : ''}`,
      { orderId: String(order._id), link: `/account/orders/${order._id}` },
    );
    this.tell(
      so.sellerId,
      'seller',
      `Order #${order.orderNumber} returned to you`,
      `The parcel came back (${dto.reason.trim()}). ${restock ? 'Stock was added back.' : 'Stock was not added back.'}`,
      {
        orderId: String(order._id),
        storeId: so.storeId,
        link: `/store/${so.storeId}/orders`,
      },
    );
    await this.record(
      order,
      actor,
      'returned_to_sender',
      'Returned to sender',
      { detail: dto.reason, restock, refunded: refunded?.data ?? null },
      { storeId: so.storeId },
    );
    return {
      success: true,
      message: refunded
        ? 'Returned to sender and refunded'
        : 'Returned to sender',
      data: refunded?.data ?? null,
    };
  }

  /** Reopens a cancelled order while no money has moved (see reopenBlockedReason); stock is reserved again first. */
  async reopen(orderId: string, actor: Actor, dto: { reason: string }) {
    const order = await this.load(orderId);
    const blocked = reopenBlockedReason(order);
    if (blocked) throw new BadRequestException(blocked);
    const reserved: { variantId: string; qty: number }[] = [];
    const rollback = async () => {
      for (const r of reserved)
        await this.r.productVariantModel
          .updateOne({ _id: r.variantId }, { $inc: { stock: r.qty } })
          .catch(() => undefined);
    };
    for (const so of order.sellerOrders ?? []) {
      for (const i of so.items ?? []) {
        if (i.type !== 'physical' || !i.variantId) continue;
        const v: any = await this.r.productVariantModel
          .findById(i.variantId)
          .select('unlimitedStock')
          .lean();
        if (!v) {
          await rollback();
          throw new BadRequestException(
            `"${i.name}" no longer exists — create a new order instead`,
          );
        }
        if (v.unlimitedStock) continue;
        const res = await this.r.productVariantModel.updateOne(
          { _id: i.variantId, stock: { $gte: i.quantity } },
          { $inc: { stock: -i.quantity } },
        );
        if (!res.modifiedCount) {
          await rollback();
          throw new BadRequestException(
            `Not enough stock of "${i.name}" to reopen this order`,
          );
        }
        reserved.push({ variantId: String(i.variantId), qty: i.quantity });
      }
    }
    try {
      const live: any = await this.r.orderModel.findOne({
        _id: order._id,
        orderStatus: 'cancelled',
      });
      if (!live)
        throw new BadRequestException(
          'This order changed meanwhile — refresh and try again',
        );
      for (const so of live.sellerOrders) {
        so.status = 'pending';
        so.cancelledAt = null;
        so.cancelReason = null;
        for (const i of so.items) {
          i.status = 'pending';
          i.cancelledAt = null;
          i.cancelledBy = null;
          i.cancelReason = null;
        }
      }
      live.orderStatus = 'pending';
      await live.save();
    } catch (e) {
      await rollback();
      throw e;
    }
    this.tellSellers(
      order,
      `Order #${order.orderNumber} reopened`,
      `The Edudeen team reopened order #${order.orderNumber}. It is back in your orders to ship.`,
    );
    this.tell(
      order.userId,
      'user',
      'Your order is back on',
      `Order #${order.orderNumber} was reopened and will be processed again.`,
      { orderId: String(order._id), link: `/account/orders/${order._id}` },
    );
    await this.record(order, actor, 'reopen', 'Order reopened', {
      detail: dto.reason,
    });
    return { success: true, message: 'Order reopened' };
  }

  /** Adds or corrects tracking on a shipped package (seller- or Edudeen-shipped). */
  async editTracking(
    orderId: string,
    actor: Actor,
    dto: {
      sellerOrderId: string;
      carrier: string;
      trackingNumber?: string;
      trackingUrl?: string;
      note?: string;
    },
  ) {
    const order = await this.load(orderId);
    const { idx, so } = this.pkg(order, dto.sellerOrderId);
    if (so.fulfillmentType === 'digital')
      throw new BadRequestException('Digital packages have no tracking');
    if (!['shipped', 'delivered'].includes(so.status))
      throw new BadRequestException(
        'Tracking can be added once the package has shipped',
      );
    const tracking = cleanTracking({
      carrier: dto.carrier,
      trackingNumber: dto.trackingNumber,
      trackingUrl: dto.trackingUrl,
      note: dto.note,
    });
    const before = so.tracking
      ? `${so.tracking.carrier ?? ''} ${so.tracking.trackingNumber ?? ''}`.trim()
      : '—';
    await this.r.orderModel.updateOne(
      { _id: order._id },
      { $set: { [`sellerOrders.${idx}.tracking`]: tracking } },
    );
    this.tell(
      order.userId,
      'user',
      'Tracking updated',
      `Order #${order.orderNumber}: ${tracking.carrier}${tracking.trackingNumber ? ` ${tracking.trackingNumber}` : ''}.`,
      { orderId: String(order._id), link: `/account/orders/${order._id}` },
    );
    await this.record(
      order,
      actor,
      'tracking',
      'Tracking updated',
      {
        detail:
          `${before} → ${tracking.carrier} ${tracking.trackingNumber ?? ''}`.trim(),
      },
      { storeId: so.storeId },
    );
    return { success: true, data: tracking };
  }
}
