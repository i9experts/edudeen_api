/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return -- raw lean order/store documents */
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { OnEvent } from '@nestjs/event-emitter';
import { Model } from 'mongoose';
import { DatabaseService } from '../database/databaseservice';
import { NotificationsService } from '../notifications/notifications.service';
import { NOTIFICATION_TYPES } from '../notifications/notification.types';
import { RealtimeService } from '../realtime/realtime.service';
import { RedisService } from '../redis/redis.service';
import { ActivityLogService } from '../activity-log/activity-log.service';
import { actingStaffId } from '../common/acting-staff.context';
import { StoreAssignment } from '../managed-stores/schemas/store-assignment.schema';
import { StaffRole } from '../staff/staff.schemas';
import { holdBlockReason } from '../orders/order-hold.util';
import { DispatchJob, DispatchSettingsDoc } from './schemas/dispatch.schemas';
import { RIDER_ON_THE_ROAD } from './rider.util';
import {
  CANNOT_FULFIL_REASONS,
  DEFAULT_SETTINGS,
  MAX_READY_CHANGES,
  OPEN_STATUSES,
  REASON_LABEL,
  canTransition,
  cleanSettings,
  closeStatusFor,
  escalationActions,
  packageNeedsJob,
  resolveReadyBy,
  type CannotFulfilReason,
  type DispatchSettings,
  type DispatchStatus,
} from './dispatch.util';

export const ORDERS_CREATED_EVENT = 'orders.created';
const TOPIC = 'dispatch';
const OID = /^[a-f0-9]{24}$/i;
const LOCK_KEY = 'lock:dispatch:escalation';
/** How far back the safety-net scan looks for packages without a job (bank transfers confirmed later, missed events). */
const SCAN_DAYS = 3;

/** Who is acting: a seller/collaborator session (store-locked token) or an admin. */
export interface DispatchActor {
  id: string;
  role: 'seller' | 'collaborator' | 'admin';
  ip?: string;
  userAgent?: string;
}

/** Board filters for the admin dispatch screen. */
export interface BoardQuery {
  status?: string;
  view?: string; // 'late_ack' | 'late_ready' | 'waiting_pickup' | 'problem' | 'open' | 'all'
  storeId?: string;
  manager?: string;
  page?: number | string;
  limit?: number | string;
}

@Injectable()
export class DispatchService {
  private readonly logger = new Logger(DispatchService.name);

  constructor(
    private readonly db: DatabaseService,
    @InjectModel(DispatchJob.name) private readonly jobs: Model<DispatchJob>,
    @InjectModel(DispatchSettingsDoc.name)
    private readonly settingsModel: Model<DispatchSettingsDoc>,
    @InjectModel(StoreAssignment.name)
    private readonly assignments: Model<StoreAssignment>,
    @InjectModel(StaffRole.name) private readonly roles: Model<StaffRole>,
    private readonly notifications: NotificationsService,
    private readonly activity: ActivityLogService,
    @Optional() private readonly realtime?: RealtimeService,
    @Optional() private readonly redis?: RedisService,
  ) {}

  // ── Settings ──────────────────────────────────────────────────────────────
  async settings(): Promise<DispatchSettings> {
    const doc: any = await this.settingsModel
      .findOne({ key: 'default' })
      .lean();
    return doc ? cleanSettings(doc) : { ...DEFAULT_SETTINGS };
  }

  async saveSettings(
    actor: DispatchActor,
    input: Record<string, unknown>,
  ): Promise<DispatchSettings> {
    const next = cleanSettings(input, await this.settings());
    await this.settingsModel.updateOne(
      { key: 'default' },
      { $set: { ...next, updatedBy: actor.id } },
      { upsert: true },
    );
    this.log(
      actor,
      'dispatch_settings_updated',
      `Dispatch alert times: reminder ${next.ackReminderMin} min, escalate ${next.ackEscalateMin} min, late ready +${next.readyLateMin} min`,
    );
    return next;
  }

  // ── Job creation ──────────────────────────────────────────────────────────
  /** PaymentService emits this right after it notifies sellers of new orders. Never throws. */
  @OnEvent(ORDERS_CREATED_EVENT, { async: true })
  async onOrdersCreated(payload: { orderIds?: string[] }) {
    try {
      const ids = (payload?.orderIds ?? [])
        .map(String)
        .filter((id) => OID.test(id));
      if (ids.length) await this.createForOrders(ids);
    } catch (err: any) {
      this.logger.error(`dispatch job creation failed: ${err?.message}`);
    }
  }

  /** Creates the missing jobs for these orders (idempotent: one job per package, unique index). Returns jobs created. */
  async createForOrders(orderIds: string[]): Promise<number> {
    const orders: any[] = await this.db.repositories.orderModel
      .find({ _id: { $in: orderIds } })
      .select(
        'orderNumber paymentType isPaid orderStatus isDelete shippingAddress currency sellerOrders deliveryType pickupPoint',
      )
      .lean();
    return this.createForOrderDocs(orders);
  }

  private async createForOrderDocs(orders: any[]): Promise<number> {
    let created = 0;
    const storeIds = new Set<string>();
    for (const o of orders) {
      for (const so of o.sellerOrders ?? []) {
        if (!packageNeedsJob(o, so)) continue;
        const items = (so.items ?? []).filter(
          (i: any) => i?.type !== 'digital',
        );
        const doc = {
          orderId: String(o._id),
          sellerOrderId: String(so._id),
          orderNumber: o.orderNumber != null ? String(o.orderNumber) : null,
          storeId: String(so.storeId),
          sellerId: String(so.sellerId),
          fulfillmentMode:
            so.fulfillmentMode === 'platform' ? 'platform' : 'seller',
          paymentType: o.paymentType ?? null,
          items: items.slice(0, 20).map((i: any) => ({
            name: String(i.name ?? '').slice(0, 200),
            quantity: Number(i.quantity) || 1,
            image: i.image ?? null,
            productId: i.productId ? String(i.productId) : null,
          })),
          itemCount: items.reduce(
            (s: number, i: any) => s + (Number(i.quantity) || 1),
            0,
          ),
          amount:
            Number(
              so.subtotal ??
                so.items?.reduce(
                  (s: number, i: any) => s + (Number(i.totalPrice) || 0),
                  0,
                ) ??
                0,
            ) || 0,
          currency: o.currency ?? null,
          buyerCity: o.shippingAddress?.city ?? null,
          pickupPoint:
            o.deliveryType === 'pickup' && o.pickupPoint?.name
              ? {
                  name: String(o.pickupPoint.name).slice(0, 120),
                  city: o.pickupPoint.city ? String(o.pickupPoint.city).slice(0, 60) : null,
                  courier: o.pickupPoint.courier ? String(o.pickupPoint.courier).slice(0, 20) : null,
                }
              : null,
          status: 'new' as DispatchStatus,
          history: [{ action: 'created', at: new Date(), actorRole: 'system' }],
        };
        try {
          const res = await this.jobs.updateOne(
            { orderId: doc.orderId, sellerOrderId: doc.sellerOrderId },
            { $setOnInsert: doc },
            { upsert: true },
          );
          if (res.upsertedCount) {
            created += 1;
            storeIds.add(doc.storeId);
            void this.alertSeller({ ...doc, _id: res.upsertedId }, 'new');
          }
        } catch (err: any) {
          if (err?.code !== 11000) throw err; // a concurrent run created it
        }
      }
    }
    if (storeIds.size) this.emit([...storeIds]);
    return created;
  }

  /** Safety net (minute job): jobs for recent packages that never got one (bank transfers approved later, missed events). */
  async scanMissing(now = new Date()): Promise<number> {
    const since = new Date(now.getTime() - SCAN_DAYS * 86_400_000);
    const orders: any[] = await this.db.repositories.orderModel
      .find({
        createdAt: { $gte: since },
        isDelete: { $ne: true },
        orderStatus: { $ne: 'cancelled' },
        'sellerOrders.status': { $in: ['pending', 'processing'] },
      })
      .select(
        'orderNumber paymentType isPaid orderStatus isDelete shippingAddress currency sellerOrders deliveryType pickupPoint',
      )
      .limit(2000)
      .lean();
    if (!orders.length) return 0;
    const have = new Set(
      (
        (await this.jobs
          .find({ orderId: { $in: orders.map((o) => String(o._id)) } })
          .select('orderId sellerOrderId')
          .lean()) as any[]
      ).map((j) => `${j.orderId}:${j.sellerOrderId}`),
    );
    const missing = orders
      .map((o) => ({
        ...o,
        sellerOrders: (o.sellerOrders ?? []).filter(
          (so: any) => !have.has(`${String(o._id)}:${String(so._id)}`),
        ),
      }))
      .filter((o) => o.sellerOrders.length);
    return missing.length ? this.createForOrderDocs(missing) : 0;
  }

  /** Closes jobs whose package moved on outside the flow (cancelled, shipped by the seller, booked with a courier). */
  async syncWithOrders(): Promise<number> {
    const open: any[] = await this.jobs
      .find({ status: { $in: OPEN_STATUSES } })
      .select('orderId sellerOrderId status fulfillmentMode storeId')
      .limit(5000)
      .lean();
    if (!open.length) return 0;
    const orderIds = [...new Set(open.map((j) => j.orderId))].filter((id) =>
      OID.test(id),
    );
    const orders: any[] = await this.db.repositories.orderModel
      .find({ _id: { $in: orderIds } })
      .select('orderStatus isDelete sellerOrders._id sellerOrders.status')
      .lean();
    const pkg = new Map<string, any>();
    for (const o of orders)
      for (const so of o.sellerOrders ?? [])
        pkg.set(
          `${String(o._id)}:${String(so._id)}`,
          o.isDelete || o.orderStatus === 'cancelled'
            ? { status: 'cancelled' }
            : so,
        );
    let changed = 0;
    const stores = new Set<string>();
    for (const j of open) {
      const to = closeStatusFor(
        j,
        pkg.get(`${j.orderId}:${j.sellerOrderId}`) ?? null,
      );
      if (!to) continue;
      const now = new Date();
      const res = await this.jobs.updateOne(
        { _id: j._id, status: j.status },
        {
          $set: {
            status: to,
            ...(to === 'picked_up' ? { pickedUpAt: now } : { closedAt: now }),
          },
          $push: {
            history: {
              action: to === 'picked_up' ? 'picked_up' : 'closed',
              at: now,
              actorRole: 'system',
              note: 'Order status changed',
            },
          },
        },
      );
      if (res.modifiedCount) {
        changed += 1;
        stores.add(j.storeId);
      }
    }
    if (stores.size) this.emit([...stores]);
    return changed;
  }

  // ── Seller side ───────────────────────────────────────────────────────────
  async assertStore(sellerId: string, storeId: string) {
    if (!OID.test(storeId)) throw new BadRequestException('Invalid store.');
    const store = await this.db.repositories.storeModel
      .findOne({ _id: storeId, sellerId, isDelete: { $ne: true } })
      .select('_id')
      .lean();
    if (!store) throw new ForbiddenException('Store not found or unauthorized');
  }

  /** Open jobs for one store (the alarm queue and the orders page chips). */
  async listForStore(sellerId: string, storeId: string) {
    await this.assertStore(sellerId, storeId);
    const rows: any[] = await this.jobs
      .find({ storeId, status: { $in: OPEN_STATUSES } })
      .sort({ createdAt: 1 })
      .limit(200)
      .lean();
    return rows.map((r) => this.view(r));
  }

  private async jobForStore(sellerId: string, storeId: string, jobId: string) {
    await this.assertStore(sellerId, storeId);
    if (!OID.test(jobId)) throw new BadRequestException('Invalid order.');
    const job: any = await this.jobs.findOne({ _id: jobId, storeId }).lean();
    if (!job) throw new NotFoundException('Order not found.');
    return job;
  }

  async acknowledgeForStore(
    actor: DispatchActor,
    sellerId: string,
    storeId: string,
    jobId: string,
    body: { preset?: string; readyBy?: string | null },
  ) {
    const job = await this.jobForStore(sellerId, storeId, jobId);
    return this.acknowledge(actor, job, body);
  }
  async updateReadyByForStore(
    actor: DispatchActor,
    sellerId: string,
    storeId: string,
    jobId: string,
    body: { preset?: string; readyBy?: string | null; reason?: string },
  ) {
    const job = await this.jobForStore(sellerId, storeId, jobId);
    return this.updateReadyBy(actor, job, body);
  }
  async markReadyForStore(
    actor: DispatchActor,
    sellerId: string,
    storeId: string,
    jobId: string,
  ) {
    const job = await this.jobForStore(sellerId, storeId, jobId);
    return this.markReady(actor, job);
  }
  async cannotFulfilForStore(
    actor: DispatchActor,
    sellerId: string,
    storeId: string,
    jobId: string,
    body: { reason?: string; note?: string },
  ) {
    const job = await this.jobForStore(sellerId, storeId, jobId);
    return this.cannotFulfil(actor, job, body);
  }

  // ── Actions (shared by seller and admin) ──────────────────────────────────
  private event(actor: DispatchActor, action: string, note?: string | null) {
    return {
      action,
      at: new Date(),
      actorId: actor.id,
      actorRole: actor.role,
      actingStaffId: actingStaffId(),
      note: note ?? null,
    };
  }

  private async transition(
    job: any,
    to: DispatchStatus,
    set: Record<string, unknown>,
    ev: Record<string, unknown>,
  ) {
    if (!canTransition(job.status, to))
      throw new BadRequestException(this.whyNot(job.status));
    const res = await this.jobs
      .findOneAndUpdate(
        { _id: job._id, status: job.status },
        { $set: { status: to, ...set }, $push: { history: ev } },
        { new: true },
      )
      .lean();
    if (!res)
      throw new BadRequestException(
        'This order was just updated by someone else. Refresh and try again.',
      );
    this.emit([job.storeId]);
    return this.view(res);
  }

  private whyNot(status: DispatchStatus) {
    if (status === 'picked_up') return 'This order has already been picked up.';
    if (status === 'closed')
      return 'This order is no longer open (cancelled or shipped).';
    if (status === 'ready') return 'This order is already marked ready.';
    return 'That step is not possible for this order now.';
  }

  async acknowledge(
    actor: DispatchActor,
    job: any,
    body: { preset?: string; readyBy?: string | null },
  ) {
    let readyBy: Date | null = null;
    if (body?.preset) {
      try {
        readyBy = resolveReadyBy(
          String(body.preset),
          body.readyBy ?? null,
          new Date(),
        );
      } catch (e: any) {
        throw new BadRequestException(e.message);
      }
    } else if (job.fulfillmentMode === 'platform') {
      throw new BadRequestException(
        'Choose when the order will be ready for pickup.',
      );
    }
    const to: DispatchStatus = readyBy ? 'preparing' : 'acknowledged';
    const out = await this.transition(
      job,
      to,
      {
        acknowledgedAt: job.acknowledgedAt ?? new Date(),
        readyBy,
        cannotFulfilReason: null,
        cannotFulfilNote: null,
      },
      this.event(
        actor,
        'acknowledged',
        readyBy ? `Ready by ${readyBy.toISOString()}` : null,
      ),
    );
    this.log(
      actor,
      'dispatch_acknowledged',
      `Order #${job.orderNumber ?? job.orderId} accepted${readyBy ? `, ready by ${readyBy.toISOString()}` : ''}`,
      job,
    );
    return out;
  }

  async updateReadyBy(
    actor: DispatchActor,
    job: any,
    body: { preset?: string; readyBy?: string | null; reason?: string },
  ) {
    if (!['acknowledged', 'preparing', 'ready'].includes(job.status))
      throw new BadRequestException('Accept the order first.');
    if (
      actor.role !== 'admin' &&
      (job.readyByChanges ?? 0) >= MAX_READY_CHANGES
    ) {
      throw new BadRequestException(
        `The ready time can be changed ${MAX_READY_CHANGES} times. Contact the Edudeen team to change it again.`,
      );
    }
    let readyBy: Date;
    try {
      readyBy = resolveReadyBy(
        String(body?.preset ?? ''),
        body?.readyBy ?? null,
        new Date(),
      );
    } catch (e: any) {
      throw new BadRequestException(e.message);
    }
    const reason =
      String(body?.reason ?? '')
        .trim()
        .slice(0, 300) || null;
    const out = await this.transition(
      job,
      'preparing',
      { readyBy, lateAlertAt: null, readyAt: null },
      this.event(
        actor,
        'ready_time_changed',
        `Ready by ${readyBy.toISOString()}${reason ? ` — ${reason}` : ''}`,
      ),
    );
    await this.jobs.updateOne(
      { _id: job._id },
      { $inc: { readyByChanges: 1 } },
    );
    this.log(
      actor,
      'dispatch_ready_time_changed',
      `Order #${job.orderNumber ?? job.orderId}: ready time moved to ${readyBy.toISOString()}${reason ? ` (${reason})` : ''}`,
      job,
    );
    return { ...out, readyByChanges: (job.readyByChanges ?? 0) + 1 };
  }

  async markReady(actor: DispatchActor, job: any) {
    if (job.status === 'new')
      throw new BadRequestException('Accept the order first.');
    // An order held by the Edudeen team ("don't pack yet") cannot be marked ready by the seller; only
    // the Edudeen team (admin) may move it on. Same rule and wording as shipping a held order.
    if (actor.role !== 'admin' && job.orderId) {
      const held: any = await this.db.repositories.orderModel
        .findById(job.orderId)
        .select('adminHold')
        .lean();
      const reason = holdBlockReason(held, 'shipped');
      if (reason)
        throw new BadRequestException(
          reason.replace("don't ship it yet", "don't pack it yet"),
        );
    }
    const out = await this.transition(
      job,
      'ready',
      { readyAt: new Date() },
      this.event(actor, 'ready'),
    );
    this.log(
      actor,
      'dispatch_ready',
      `Order #${job.orderNumber ?? job.orderId} is ready for pickup`,
      job,
    );
    if (job.fulfillmentMode === 'platform') void this.alertTeam(job, 'ready');
    return out;
  }

  async cannotFulfil(
    actor: DispatchActor,
    job: any,
    body: { reason?: string; note?: string },
  ) {
    const reason = String(body?.reason ?? '') as CannotFulfilReason;
    if (!(CANNOT_FULFIL_REASONS as readonly string[]).includes(reason))
      throw new BadRequestException('Choose a reason.');
    const note =
      String(body?.note ?? '')
        .trim()
        .slice(0, 500) || null;
    if (reason === 'other' && !note)
      throw new BadRequestException('Tell us what the problem is.');
    const out = await this.transition(
      job,
      'cannot_fulfil',
      { cannotFulfilReason: reason, cannotFulfilNote: note },
      this.event(
        actor,
        'cannot_fulfil',
        `${REASON_LABEL[reason]}${note ? `: ${note}` : ''}`,
      ),
    );
    this.log(
      actor,
      'dispatch_cannot_fulfil',
      `Order #${job.orderNumber ?? job.orderId}: seller can't fulfil (${REASON_LABEL[reason]}${note ? `: ${note}` : ''})`,
      job,
    );
    void this.alertTeam(
      { ...job, cannotFulfilReason: reason, cannotFulfilNote: note },
      'cannot_fulfil',
    );
    return out;
  }

  // ── Admin board ───────────────────────────────────────────────────────────
  async board(q: BoardQuery, scopeAdminId: string | null) {
    const filter: Record<string, any> = {};
    const view = String(q.view ?? 'open');
    const now = Date.now();
    const s = await this.settings();
    if (
      q.status &&
      (OPEN_STATUSES as string[])
        .concat(['picked_up', 'closed'])
        .includes(String(q.status))
    )
      filter.status = q.status;
    else if (view === 'late_ack') {
      filter.status = 'new';
      filter.createdAt = { $lte: new Date(now - s.ackReminderMin * 60_000) };
    } else if (view === 'late_ready') {
      filter.status = { $in: ['acknowledged', 'preparing'] };
      filter.readyBy = { $lte: new Date(now) };
    } else if (view === 'waiting_pickup') {
      filter.status = 'ready';
      filter.fulfillmentMode = 'platform';
    } else if (view === 'delivering') {
      filter.pickupMethod = 'rider';
      filter.riderStatus = { $in: RIDER_ON_THE_ROAD };
    } else if (view === 'problem') filter.status = 'cannot_fulfil';
    else if (view !== 'all')
      // Open orders, plus parcels an Edudeen rider is still carrying ("On the way" column).
      filter.$or = [
        { status: { $in: OPEN_STATUSES } },
        { pickupMethod: 'rider', riderStatus: { $in: RIDER_ON_THE_ROAD } },
      ];
    if (q.storeId && OID.test(String(q.storeId)))
      filter.storeId = String(q.storeId);

    const managerId =
      scopeAdminId ??
      (q.manager && OID.test(String(q.manager)) ? String(q.manager) : null);
    if (managerId) {
      const mine: any[] = await this.assignments
        .find({ adminId: managerId, active: true })
        .select('storeId')
        .lean();
      const ids = mine.map((m) => String(m.storeId));
      filter.storeId = filter.storeId
        ? ids.includes(filter.storeId)
          ? filter.storeId
          : '__none__'
        : { $in: ids };
    }
    const limit = Math.min(Math.max(Number(q.limit) || 100, 1), 300);
    const page = Math.max(Number(q.page) || 1, 1);
    const [rows, total, counts, delivering] = await Promise.all([
      this.jobs
        .find(filter)
        .sort({ createdAt: 1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      this.jobs.countDocuments(filter),
      this.jobs.aggregate<{ _id: string; n: number }>([
        {
          $match: {
            status: { $in: OPEN_STATUSES },
            ...(filter.storeId ? { storeId: filter.storeId } : {}),
          },
        },
        { $group: { _id: '$status', n: { $sum: 1 } } },
      ]),
      this.jobs.countDocuments({
        pickupMethod: 'rider',
        riderStatus: { $in: RIDER_ON_THE_ROAD },
        ...(filter.storeId ? { storeId: filter.storeId } : {}),
      }),
    ]);
    const storeIds = [...new Set((rows as any[]).map((r) => r.storeId))];
    const stores: any[] = storeIds.length
      ? await this.db.repositories.storeModel
          .find({ _id: { $in: storeIds } })
          .select('name phone contactPhone sellerId managementType')
          .lean()
      : [];
    const sellerIds = [
      ...new Set(stores.map((st) => String(st.sellerId)).filter(Boolean)),
    ];
    const sellers: any[] = sellerIds.length
      ? await this.db.repositories.sellerModel
          .find({ _id: { $in: sellerIds } })
          .select('name phone')
          .lean()
      : [];
    const sellerById = new Map(sellers.map((x) => [String(x._id), x]));
    const storeById = new Map(stores.map((st) => [String(st._id), st]));
    return {
      settings: s,
      total,
      page,
      limit,
      counts: {
        ...Object.fromEntries(counts.map((c) => [c._id, c.n])),
        delivering,
      },
      items: (rows as any[]).map((r) => {
        const st = storeById.get(r.storeId);
        const seller = st ? sellerById.get(String(st.sellerId)) : null;
        return {
          ...this.view(r),
          storeName: st?.name ?? null,
          managed: st?.managementType === 'managed',
          phone: st?.phone ?? st?.contactPhone ?? seller?.phone ?? null,
          sellerName: seller?.name ?? null,
        };
      }),
    };
  }

  async adminJob(jobId: string, scopeAdminId: string | null) {
    if (!OID.test(jobId)) throw new BadRequestException('Invalid order.');
    const job: any = await this.jobs.findById(jobId).lean();
    if (!job) throw new NotFoundException('Order not found.');
    if (scopeAdminId) {
      const ok = await this.assignments.exists({
        adminId: scopeAdminId,
        storeId: job.storeId,
        active: true,
      });
      if (!ok)
        throw new ForbiddenException('This store is not assigned to you.');
    }
    return job;
  }

  // ── Escalation (minute job) ───────────────────────────────────────────────
  /** Reminders, escalations and late-ready alerts; also creates missed jobs and closes finished ones. */
  async tick(now = new Date()): Promise<
    | {
        created: number;
        closed: number;
        reminded: number;
        escalated: number;
        late: number;
      }
    | { skipped: 'locked' }
  > {
    const work = async () => {
      const created = await this.scanMissing(now);
      const closed = await this.syncWithOrders();
      const s = await this.settings();
      const candidates: any[] = await this.jobs
        .find({
          $or: [
            {
              status: 'new',
              $or: [{ remindedAt: null }, { escalatedAt: null }],
              createdAt: {
                $lte: new Date(now.getTime() - s.ackReminderMin * 60_000),
              },
            },
            {
              status: { $in: ['acknowledged', 'preparing'] },
              lateAlertAt: null,
              readyBy: {
                $ne: null,
                $lte: new Date(now.getTime() - s.readyLateMin * 60_000),
              },
            },
          ],
        })
        .limit(500)
        .lean();
      let reminded = 0;
      let escalated = 0;
      let late = 0;
      for (const job of candidates) {
        for (const action of escalationActions(job, now, s)) {
          const field =
            action === 'remind'
              ? 'remindedAt'
              : action === 'escalate'
                ? 'escalatedAt'
                : 'lateAlertAt';
          // Claim the field: whoever sets it first sends the alert (safe on several instances).
          const claimed = await this.jobs.updateOne(
            { _id: job._id, [field]: null, status: job.status },
            {
              $set: { [field]: now },
              $push: { history: { action, at: now, actorRole: 'system' } },
            },
          );
          if (!claimed.modifiedCount) continue;
          if (action === 'remind') {
            reminded += 1;
            void this.alertSeller(job, 'remind');
          }
          if (action === 'escalate') {
            escalated += 1;
            void this.alertTeam(job, 'escalate');
          }
          if (action === 'late_ready') {
            late += 1;
            void this.alertTeam(job, 'late_ready');
          }
        }
      }
      if (reminded || escalated || late)
        this.emit([...new Set(candidates.map((c) => String(c.storeId)))]);
      return { created, closed, reminded, escalated, late };
    };
    if (this.redis?.isConnected) {
      let out: any = null;
      const r = await this.redis.withLock(LOCK_KEY, 55_000, async () => {
        out = await work();
      });
      return r === 'ran' ? out : { skipped: 'locked' };
    }
    return work();
  }

  // ── Alerts ────────────────────────────────────────────────────────────────
  private async alertSeller(job: any, kind: 'new' | 'remind') {
    const pickup = job.fulfillmentMode === 'platform';
    const items = `${job.itemCount || job.items?.length || 1} item${(job.itemCount || 1) === 1 ? '' : 's'}`;
    await this.notifications.notify({
      recipientId: String(job.sellerId),
      recipientRole: 'seller',
      type: NOTIFICATION_TYPES.DISPATCH_NEW_ORDER,
      title:
        kind === 'new'
          ? `New order #${job.orderNumber ?? ''} — accept it now`
          : `Waiting for you: order #${job.orderNumber ?? ''}`,
      body: `${items}${pickup ? '. An Edudeen rider will pick it up' : ''}. Open Edudeen and tap Accept. · نیا آرڈر — قبول کریں`,
      data: {
        type: 'new_order',
        urgent: '1',
        jobId: String(job._id ?? ''),
        orderId: String(job.orderId),
        storeId: String(job.storeId),
        orderNumber: String(job.orderNumber ?? ''),
        link: `/store/${job.storeId}/orders`,
        tag: `dispatch-${job.orderId}-${job.sellerOrderId}`,
      },
    });
  }

  /** Account managers of the store plus the owner and staff with dispatch.manage. */
  private async teamRecipients(storeId: string): Promise<string[]> {
    const ids = new Set<string>();
    const mgrs: any[] = await this.assignments
      .find({ storeId, active: true })
      .select('adminId')
      .lean();
    mgrs.forEach((m) => ids.add(String(m.adminId)));
    const admins: any[] = await this.db.repositories.adminModel
      .find({ isDelete: { $ne: true }, status: { $ne: 'suspended' } })
      .select(
        'isStaff staffStatus staffRoleId permissionsAdd permissionsRemove',
      )
      .lean();
    const roleIds = [
      ...new Set(admins.map((a) => a.staffRoleId).filter(Boolean)),
    ];
    const roles: any[] = roleIds.length
      ? await this.roles
          .find({ _id: { $in: roleIds } })
          .select('permissions')
          .lean()
      : [];
    const rolePerms = new Map(
      roles.map((r) => [String(r._id), new Set<string>(r.permissions ?? [])]),
    );
    for (const a of admins) {
      if (!a.isStaff) {
        ids.add(String(a._id));
        continue;
      }
      if (a.staffStatus && a.staffStatus !== 'active') continue;
      const perms = new Set<string>(rolePerms.get(String(a.staffRoleId)) ?? []);
      (a.permissionsAdd ?? []).forEach((p: string) => perms.add(p));
      (a.permissionsRemove ?? []).forEach((p: string) => perms.delete(p));
      if (perms.has('dispatch.manage')) ids.add(String(a._id));
    }
    return [...ids];
  }

  private async alertTeam(
    job: any,
    kind: 'escalate' | 'late_ready' | 'ready' | 'cannot_fulfil',
  ) {
    try {
      const store: any = await this.db.repositories.storeModel
        .findById(job.storeId)
        .select('name')
        .lean();
      const storeName = store?.name ?? 'a store';
      const n = job.orderNumber ? `#${job.orderNumber}` : '';
      const text = {
        escalate: {
          title: `Not accepted: order ${n} at ${storeName}`,
          body: 'The seller has not accepted this order. Call them from the Dispatch board.',
        },
        late_ready: {
          title: `Late: order ${n} at ${storeName}`,
          body: 'The promised ready time has passed and the order is not marked ready.',
        },
        ready: {
          title: `Ready for pickup: order ${n}`,
          body: `${storeName} has the order ready. Arrange the pickup.`,
        },
        cannot_fulfil: {
          title: `Can't fulfil: order ${n} at ${storeName}`,
          body: `${REASON_LABEL[job.cannotFulfilReason as CannotFulfilReason] ?? 'Problem'}${job.cannotFulfilNote ? `: ${job.cannotFulfilNote}` : ''}. Decide what to do with the order.`,
        },
      }[kind];
      const email =
        kind === 'escalate' || kind === 'cannot_fulfil'
          ? {
              subject: text.title,
              html: `<p>${escapeHtml(text.body)}</p><p><a href="${(process.env.WEB_APP_URL || 'https://edudeen.com').replace(/\/+$/, '')}/admin/dispatch">Open the Dispatch board</a></p>`,
            }
          : undefined;
      for (const id of await this.teamRecipients(job.storeId)) {
        await this.notifications.notify({
          recipientId: id,
          recipientRole: 'admin',
          type: NOTIFICATION_TYPES.DISPATCH_ALERT,
          title: text.title,
          body: text.body,
          email,
          data: {
            type: 'dispatch_alert',
            urgent: kind === 'ready' ? '0' : '1',
            jobId: String(job._id ?? ''),
            orderId: String(job.orderId),
            storeId: String(job.storeId),
            link: '/admin/dispatch',
            tag: `dispatch-team-${job.orderId}-${kind}`,
          },
        });
      }
    } catch (err: any) {
      this.logger.error(`dispatch team alert failed: ${err?.message}`);
    }
  }

  // ── Helpers ───────────────────────────────────────────────────────────────
  private emit(storeIds: string[]) {
    try {
      this.realtime?.emitTo({ stores: storeIds, admin: true }, [
        TOPIC,
        'orders',
      ]);
    } catch {
      /* realtime is best effort */
    }
  }

  private log(
    actor: DispatchActor,
    action: string,
    description: string,
    job?: any,
  ) {
    void this.activity
      .log({
        storeId: job?.storeId ?? 'platform',
        category: 'orders',
        action,
        description,
        actorId: actor.id,
        actorRole: actor.role === 'admin' ? 'admin' : 'seller',
        targetId: job?.orderId ?? null,
        targetType: 'order',
        ip: actor.ip,
        userAgent: actor.userAgent,
        metadata: {
          jobId: job?._id ? String(job._id) : null,
          actingStaffId: actingStaffId(),
        },
      })
      .catch(() => undefined);
  }

  view(r: any) {
    return {
      id: String(r._id),
      orderId: r.orderId,
      sellerOrderId: r.sellerOrderId,
      orderNumber: r.orderNumber,
      storeId: r.storeId,
      fulfillmentMode: r.fulfillmentMode,
      paymentType: r.paymentType,
      items: r.items ?? [],
      itemCount: r.itemCount ?? 0,
      amount: r.amount ?? 0,
      currency: r.currency ?? null,
      buyerCity: r.buyerCity ?? null,
      pickupPoint: r.pickupPoint ?? null,
      status: r.status,
      createdAt: r.createdAt,
      acknowledgedAt: r.acknowledgedAt ?? null,
      readyBy: r.readyBy ?? null,
      readyByChanges: r.readyByChanges ?? 0,
      readyAt: r.readyAt ?? null,
      pickedUpAt: r.pickedUpAt ?? null,
      cannotFulfilReason: r.cannotFulfilReason ?? null,
      cannotFulfilNote: r.cannotFulfilNote ?? null,
      remindedAt: r.remindedAt ?? null,
      escalatedAt: r.escalatedAt ?? null,
      lateAlertAt: r.lateAlertAt ?? null,
      history: (r.history ?? []).slice(-30),
      // Phase 2: who collects it (an Edudeen rider or a courier) and the rider's progress.
      pickupMethod: r.pickupMethod ?? null,
      riderId: r.riderId ?? null,
      riderName: r.riderName ?? null,
      riderPhone: r.riderPhone ?? null,
      riderVehicle: r.riderVehicle ?? null,
      riderStatus: r.riderStatus ?? null,
      riderAssignedAt: r.riderAssignedAt ?? null,
      riderSteps: (r.riderSteps ?? []).map((x: any) => ({
        status: x.status,
        at: x.at,
        lat: x.lat ?? null,
        lng: x.lng ?? null,
        note: x.note ?? null,
      })),
      // Shown to the seller and the team; the rider must get it from the seller at pickup.
      pickupCode: r.pickupCode ?? null,
      pickupAddress: r.pickupAddress ?? null,
      courier: r.courier ?? null,
      codDue: r.codDue ?? 0,
      codCollected: r.codCollected ?? null,
      deliveredAt: r.deliveredAt ?? null,
      failedReason: r.failedReason ?? null,
      recipientName: r.recipientName ?? null,
      pickupProofUrl: r.pickupProofUrl ?? null,
      deliveryPhotoUrl: r.deliveryPhotoUrl ?? null,
      deliverySignatureUrl: r.deliverySignatureUrl ?? null,
      // Phase 3: how the seller is paid for the goods (null = wallet). The seller sees it on their own orders too.
      sellerPayment: r.sellerPayment ?? null,
    };
  }
}

function escapeHtml(s: string) {
  return s.replace(
    /[&<>"']/g,
    (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        c
      ] as string,
  );
}
