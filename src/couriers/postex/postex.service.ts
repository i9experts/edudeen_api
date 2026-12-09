/* eslint-disable prettier/prettier */
import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { isValidObjectId } from 'mongoose';
import { DatabaseService } from '../../database/databaseservice';
import { NotificationsService } from '../../notifications/notifications.service';
import { NOTIFICATION_TYPES } from '../../notifications/notification.types';
import { escapeHtml } from '../../notifications/templates/notification-email.template';
import { RedisService } from '../../redis/redis.service';
import { CouriersService } from '../couriers.service';
import type { CourierEvent } from '../courier.types';
import { PostexSettingsService } from './postex-settings.service';
import { PostexError } from './postex.client';
import { ADVICE_STATUS_ID, AIRWAY_BILL_MAX, chunk, currentStatus, isOverdue, mapPostexStatus, TRACK_BATCH } from './postex.util';

const WEB = () => (process.env.WEB_APP_URL || 'https://www.edudeen.com').replace(/\/$/, '');
const DAY = 86_400_000;
/** Parcels are followed for this long after booking. */
const TRACK_DAYS = 45;
/** PostEx statuses after which a parcel can no longer be cancelled. */
const NOT_PICKED = (s: string | null | undefined) => !s || /^(un)?booked$/i.test(String(s).trim());
const FINAL = ['Delivered', 'Returned'];
const POSTEX = { id: 'postex' as const, label: 'PostEx' };
const clip = (v: unknown, n: number) => (typeof v === 'string' ? v.trim().slice(0, n) : '');

type Actor = { id: string; role: 'seller' | 'admin' };

/**
 * PostEx phase 1: PostEx sends no webhooks, so Edudeen reads parcel statuses every hour, cancels bookings of cancelled
 * orders, relays retry/return instructions after a failed attempt, serves airway bills and load sheets (the token never
 * leaves the server), and checks daily whether PostEx has paid out the COD cash of delivered parcels.
 */
@Injectable()
export class PostexService {
  private readonly logger = new Logger('PostEx');

  constructor(
    private readonly db: DatabaseService,
    private readonly settings: PostexSettingsService,
    private readonly couriers: CouriersService,
    @Optional() private readonly notifications?: NotificationsService,
    @Optional() private readonly redis?: RedisService,
  ) {}

  private get r() { return this.db.repositories; }

  private async locked(name: string, ttlMs: number, fn: () => Promise<unknown>) {
    if (!this.settings.client().configured) return;
    const run = async () => { await fn(); };
    try {
      if (this.redis) await this.redis.withLock(`cron-lock:postex-${name}`, ttlMs, run);
      else await run();
    } catch (e: any) {
      this.logger.warn(`PostEx ${name} run failed: ${e?.message}`);
      await this.settings.patch({ lastError: `${name}: ${String(e?.message ?? 'error').slice(0, 200)}` }).catch(() => undefined);
    }
  }

  @Cron('7 * * * *')
  trackCron() { return this.locked('track', 45 * 60_000, () => this.syncTracking()); }

  @Cron('*/15 * * * *')
  cancelCron() { return this.locked('cancel', 12 * 60_000, () => this.cancelForCancelledOrders()); }

  // 03:40 UTC = 08:40 in Pakistan.
  @Cron('40 3 * * *')
  dailyCron() {
    return this.locked('daily', 2 * 60 * 60_000, async () => {
      await this.settings.cities(true);
      await this.checkPayouts();
    });
  }

  // ── tracking ──────────────────────────────────────────────────────────────

  /** Reads every open PostEx parcel's status and moves the orders along. Returns how many statuses changed. */
  async syncTracking(limit = 600): Promise<{ checked: number; changed: number }> {
    const client = this.settings.client();
    if (!client.configured) return { checked: 0, changed: 0 };
    const since = new Date(Date.now() - TRACK_DAYS * DAY);
    const orders: any[] = await this.r.orderModel.find({
      isDelete: false,
      sellerOrders: { $elemMatch: {
        'shipment.courier': 'postex', 'shipment.trackingNumber': { $nin: [null, ''] }, 'shipment.cancelledAt': null,
        'shipment.bookedAt': { $gte: since }, 'shipment.lastStatus': { $nin: FINAL }, status: { $in: ['pending', 'processing', 'shipped'] },
      } },
    }).select('_id userId orderNumber sellerOrders._id sellerOrders.status sellerOrders.shipment').limit(limit).lean();

    const byTn = new Map<string, { order: any; so: any }>();
    for (const o of orders) {
      for (const so of o.sellerOrders ?? []) {
        const sh = so.shipment;
        if (sh?.courier !== 'postex' || !sh.trackingNumber || sh.cancelledAt || FINAL.includes(sh.lastStatus)) continue;
        if (!['pending', 'processing', 'shipped'].includes(so.status)) continue;
        byTn.set(String(sh.trackingNumber), { order: o, so });
      }
    }

    let changed = 0;
    for (const tns of chunk([...byTn.keys()], TRACK_BATCH)) {
      let tracks;
      try { tracks = await client.track(tns); } catch (e: any) {
        this.logger.warn(`PostEx tracking batch failed: ${e?.message}`);
        if (e instanceof PostexError && e.status === 401) throw e;
        continue;
      }
      const now = new Date();
      const events: CourierEvent[] = [];
      const notices: { order: any; status: string; reason: string | null }[] = [];
      for (const t of tracks) {
        const hit = byTn.get(t.trackingNumber);
        if (!hit) continue;
        const { order, so } = hit;
        const sh = so.shipment;
        const raw = t.transactionStatus ?? null;
        const cur = currentStatus(t);
        const set: Record<string, unknown> = { 'sellerOrders.$.shipment.lastCheckedAt': now };
        if (raw && raw !== sh.lastStatus) {
          set['sellerOrders.$.shipment.lastStatus'] = raw;
          if (cur.status !== 'unknown') {
            events.push({ trackingNumber: t.trackingNumber, status: cur.status, description: `PostEx: ${cur.description}`, location: null, at: now });
            if (cur.status === 'out_for_delivery' || cur.status === 'failed') notices.push({ order, status: cur.status, reason: cur.attemptReason });
          }
          if (cur.status === 'failed') {
            set['sellerOrders.$.shipment.attempt'] = { reason: cur.attemptReason, at: now, advice: null, adviceAt: null, adviceBy: null, remarks: null };
          }
          changed++;
        }
        await this.r.orderModel.updateOne({ _id: order._id, 'sellerOrders._id': so._id }, { $set: set });
      }
      if (events.length) await this.couriers.applyEvents(POSTEX, events, { refusedOnly: true });
      for (const n of notices) void this.notifyBuyer(n.order, n.status, n.reason);
    }
    await this.settings.patch({ lastTrackAt: new Date(), lastError: null });
    return { checked: byTn.size, changed };
  }

  private async notifyBuyer(order: any, status: string, reason: string | null) {
    if (!this.notifications || !order?.userId) return;
    const title = status === 'out_for_delivery' ? `Order #${order.orderNumber} is out for delivery` : `Order #${order.orderNumber}: delivery attempted`;
    const body = status === 'out_for_delivery'
      ? 'The PostEx rider is bringing your parcel today. Please keep your phone on.'
      : `PostEx tried to deliver your parcel${reason ? ` (${reason})` : ''}. They will contact you again; please keep your phone on.`;
    await this.notifications.notify({
      recipientId: String(order.userId), recipientRole: 'user', type: NOTIFICATION_TYPES.ORDER_UPDATED, title, body,
      data: { orderId: String(order._id), link: '/account/orders' },
      email: { subject: title, html: `<p>${escapeHtml(body)}</p><p><a href="${WEB()}/account/orders">See your order</a></p>` },
    }).catch(() => undefined);
  }

  // ── cancel ────────────────────────────────────────────────────────────────

  /** Cancels the PostEx booking of every cancelled / refunded package that PostEx has not picked up yet. */
  async cancelForCancelledOrders(limit = 100): Promise<number> {
    const client = this.settings.client();
    if (!client.configured) return 0;
    const orders: any[] = await this.r.orderModel.find({
      isDelete: false,
      sellerOrders: { $elemMatch: { 'shipment.courier': 'postex', 'shipment.trackingNumber': { $nin: [null, ''] }, 'shipment.cancelledAt': null, 'shipment.cancelError': null, status: { $in: ['cancelled', 'refunded'] } } },
    }).select('_id sellerOrders._id sellerOrders.status sellerOrders.shipment').limit(limit).lean();
    let done = 0;
    for (const o of orders) {
      for (const so of o.sellerOrders ?? []) {
        const sh = so.shipment;
        if (sh?.courier !== 'postex' || !sh.trackingNumber || sh.cancelledAt || sh.cancelError || !['cancelled', 'refunded'].includes(so.status)) continue;
        const match = { _id: o._id, 'sellerOrders._id': so._id };
        if (!NOT_PICKED(sh.lastStatus)) {
          await this.r.orderModel.updateOne(match, { $set: { 'sellerOrders.$.shipment.cancelError': `Already with PostEx (${sh.lastStatus}); ask PostEx to return it` } });
          continue;
        }
        try {
          await client.cancel(sh.trackingNumber);
          await this.r.orderModel.updateOne(match, {
            $set: { 'sellerOrders.$.shipment.cancelledAt': new Date() },
            $push: { 'sellerOrders.$.trackingEvents': { status: 'cancelled', description: 'PostEx booking cancelled (order cancelled)', location: null, at: new Date(), source: 'postex' } },
          });
          done++;
        } catch (e: any) {
          if (e instanceof PostexError && e.status > 0) {
            await this.r.orderModel.updateOne(match, { $set: { 'sellerOrders.$.shipment.cancelError': e.message } });
          }
          this.logger.warn(`PostEx cancel ${sh.trackingNumber} failed: ${e?.message}`);
        }
      }
    }
    return done;
  }

  /** Edudeen team: cancel a booking made by mistake, so the package can be booked again. */
  async adminCancelBooking(adminId: string, orderId: string, sellerOrderId: string) {
    const { order, so } = await this.loadPackage(orderId, sellerOrderId);
    const sh = so.shipment;
    if (!NOT_PICKED(sh.lastStatus)) throw new BadRequestException(`PostEx already has this parcel (${sh.lastStatus}). Ask PostEx to return it instead.`);
    try { await this.settings.client().cancel(sh.trackingNumber); } catch (e: any) { throw new BadRequestException(e?.message ?? 'PostEx could not cancel'); }
    await this.r.orderModel.updateOne({ _id: order._id, 'sellerOrders._id': so._id }, {
      $set: { 'sellerOrders.$.shipment': null, 'sellerOrders.$.tracking': null },
      $push: { 'sellerOrders.$.trackingEvents': { status: 'cancelled', description: `PostEx booking ${sh.trackingNumber} cancelled by Edudeen`, location: null, at: new Date(), source: `admin:${adminId}` } },
    });
    return { success: true, data: { cancelled: sh.trackingNumber } };
  }

  // ── failed attempt: retry or return ───────────────────────────────────────

  async advice(actor: Actor, ref: { orderId: string; storeId?: string; sellerOrderId?: string }, kindRaw: unknown, remarksRaw: unknown) {
    const kind = kindRaw === 'retry' || kindRaw === 'return' ? kindRaw : null;
    if (!kind) throw new BadRequestException('Choose retry or return');
    const remarks = clip(remarksRaw, 200);
    if (remarks.length < 3) throw new BadRequestException('Write a short note for PostEx (for example a better time or the buyer\'s other number)');
    const { order, so } = actor.role === 'admin'
      ? await this.loadPackage(ref.orderId, String(ref.sellerOrderId ?? ''))
      : await this.loadSellerPackage(actor.id, String(ref.storeId ?? ''), ref.orderId);
    const sh = so.shipment;
    if (mapPostexStatus(sh.lastStatus) !== 'failed' && !(sh.attempt && !sh.attempt.advice)) throw new BadRequestException('PostEx has not reported a failed delivery attempt for this parcel');
    if (sh.attempt?.advice && sh.attempt.adviceAt && Date.now() - new Date(sh.attempt.adviceAt).getTime() < 6 * 3600_000 && mapPostexStatus(sh.lastStatus) === 'failed') {
      throw new BadRequestException(`PostEx was already asked to ${sh.attempt.advice === 'retry' ? 'try again' : 'return the parcel'}`);
    }
    try { await this.settings.client().shipperAdvice(sh.trackingNumber, ADVICE_STATUS_ID[kind], remarks); } catch (e: any) { throw new BadRequestException(e?.message ?? 'PostEx could not save the instruction'); }
    const now = new Date();
    await this.r.orderModel.updateOne({ _id: order._id, 'sellerOrders._id': so._id }, {
      $set: { 'sellerOrders.$.shipment.attempt': { ...(sh.attempt ?? { reason: null, at: now }), advice: kind, adviceAt: now, adviceBy: `${actor.role}:${actor.id}`, remarks } },
      $push: { 'sellerOrders.$.trackingEvents': { status: kind === 'retry' ? 'retry_requested' : 'return_requested', description: `PostEx asked to ${kind === 'retry' ? 'try delivering again' : 'return the parcel'}: ${remarks}`, location: null, at: now, source: actor.role } },
    });
    return { success: true, data: { advice: kind } };
  }

  // ── printing ──────────────────────────────────────────────────────────────

  async sellerAirwayBill(sellerId: string, storeId: string, orderId: string): Promise<{ pdf: Buffer; name: string }> {
    const { so } = await this.loadSellerPackage(sellerId, storeId, orderId);
    if (so.shipment.cancelledAt) throw new BadRequestException('This PostEx booking was cancelled');
    return { pdf: await this.pdf(() => this.settings.client().airwayBills([so.shipment.trackingNumber])), name: `postex-${so.shipment.trackingNumber}.pdf` };
  }

  async adminAirwayBills(tnsRaw: unknown): Promise<{ pdf: Buffer; name: string }> {
    const tns = await this.knownTrackingNumbers(tnsRaw);
    if (tns.length > AIRWAY_BILL_MAX) throw new BadRequestException(`PostEx prints at most ${AIRWAY_BILL_MAX} airway bills at a time`);
    return { pdf: await this.pdf(() => this.settings.client().airwayBills(tns)), name: `postex-airway-bills-${tns.length}.pdf` };
  }

  /** Load sheet for the PostEx rider; the parcels are marked as handed over. */
  async adminLoadSheet(tnsRaw: unknown): Promise<{ pdf: Buffer; name: string }> {
    const tns = await this.knownTrackingNumbers(tnsRaw);
    if (tns.length > 200) throw new BadRequestException('At most 200 parcels on one load sheet');
    const setup = await this.settings.get();
    const pdf = await this.pdf(() => this.settings.client().loadSheet(tns, setup.pickupAddress));
    await this.r.orderModel.updateMany(
      { 'sellerOrders.shipment.trackingNumber': { $in: tns } },
      { $set: { 'sellerOrders.$[p].shipment.loadSheetAt': new Date() } },
      { arrayFilters: [{ 'p.shipment.trackingNumber': { $in: tns } }] },
    );
    return { pdf, name: `postex-load-sheet-${new Date().toISOString().slice(0, 10)}.pdf` };
  }

  private async pdf(fn: () => Promise<Buffer>): Promise<Buffer> {
    try {
      const b = await fn();
      if (!Buffer.isBuffer(b) || !b.length) throw new PostexError('PostEx returned an empty file', 502);
      return b;
    } catch (e: any) {
      throw new BadRequestException(e?.message ?? 'PostEx could not make the PDF');
    }
  }

  /** Only tracking numbers of PostEx parcels Edudeen booked (never a free-form list). */
  private async knownTrackingNumbers(raw: unknown): Promise<string[]> {
    const list = (Array.isArray(raw) ? (raw as unknown[]) : typeof raw === 'string' ? raw.split(',') : [])
      .map((t) => (typeof t === 'string' ? t.trim() : '')).filter((t) => /^[A-Za-z0-9-]{4,40}$/.test(t));
    const uniq = [...new Set(list)];
    if (!uniq.length) throw new BadRequestException('Choose at least one parcel');
    const orders: any[] = await this.r.orderModel.find({ 'sellerOrders.shipment.trackingNumber': { $in: uniq } }).select('sellerOrders.shipment').lean();
    const ok = new Set<string>();
    for (const o of orders) for (const so of o.sellerOrders ?? []) {
      if (so.shipment?.courier === 'postex' && uniq.includes(so.shipment.trackingNumber)) ok.add(so.shipment.trackingNumber);
    }
    const unknown = uniq.filter((t) => !ok.has(t));
    if (unknown.length) throw new BadRequestException(`Not an Edudeen PostEx parcel: ${unknown.slice(0, 5).join(', ')}`);
    return uniq;
  }

  // ── COD payouts ───────────────────────────────────────────────────────────

  /** Asks PostEx whether the COD cash of each delivered parcel has been paid out (once a day per parcel). */
  async checkPayouts(limit = 400): Promise<{ checked: number; settled: number }> {
    const client = this.settings.client();
    if (!client.configured) return { checked: 0, settled: 0 };
    const recheck = new Date(Date.now() - 20 * 3600_000);
    const since = new Date(Date.now() - 120 * DAY);
    const orders: any[] = await this.r.orderModel.find({
      isDelete: false,
      sellerOrders: { $elemMatch: {
        'shipment.courier': 'postex', 'shipment.trackingNumber': { $nin: [null, ''] }, 'shipment.codAmount': { $gt: 0 }, 'shipment.bookedAt': { $gte: since },
        status: { $in: ['delivered', 'completed'] }, 'shipment.payout.settled': { $ne: true },
        $or: [{ 'shipment.payout': null }, { 'shipment.payout.checkedAt': { $lt: recheck } }],
      } },
    }).select('_id sellerOrders._id sellerOrders.status sellerOrders.shipment').limit(limit).lean();
    let checked = 0;
    let settled = 0;
    for (const o of orders) {
      for (const so of o.sellerOrders ?? []) {
        const sh = so.shipment;
        if (sh?.courier !== 'postex' || !(sh.codAmount > 0) || sh.payout?.settled || !['delivered', 'completed'].includes(so.status)) continue;
        if (sh.payout?.checkedAt && new Date(sh.payout.checkedAt) > recheck) continue;
        try {
          const p = await client.payout(sh.trackingNumber);
          await this.r.orderModel.updateOne({ _id: o._id, 'sellerOrders._id': so._id }, { $set: { 'sellerOrders.$.shipment.payout': { ...p, checkedAt: new Date() } } });
          checked++;
          if (p.settled) settled++;
        } catch (e: any) {
          this.logger.warn(`PostEx payment status ${sh.trackingNumber} failed: ${e?.message}`);
          if (e instanceof PostexError && e.status === 401) throw e;
        }
      }
    }
    await this.settings.patch({ lastPayoutAt: new Date() });
    return { checked, settled };
  }

  // ── admin lists ───────────────────────────────────────────────────────────

  /** PostEx parcels of the last `days` days, newest first. */
  async parcels(q: { view?: string; days?: number; search?: string }) {
    const days = Math.min(Math.max(Number(q.days) || 30, 1), 180);
    const since = new Date(Date.now() - days * DAY);
    const search = clip(q.search, 40);
    const filter: any = { isDelete: false, sellerOrders: { $elemMatch: { 'shipment.courier': 'postex', 'shipment.bookedAt': { $gte: since } } } };
    if (search) filter.$or = [{ orderNumber: search }, { 'sellerOrders.shipment.trackingNumber': search }];
    const orders: any[] = await this.r.orderModel.find(filter)
      .select('_id orderNumber shippingAddress.city shippingAddress.recipientName sellerOrders._id sellerOrders.storeId sellerOrders.status sellerOrders.shipment sellerOrders.deliveredAt')
      .sort({ createdAt: -1 }).limit(500).lean();
    const storeIds = [...new Set(orders.flatMap((o) => (o.sellerOrders ?? []).map((s: any) => String(s.storeId))))].filter(isValidObjectId);
    const stores: any[] = storeIds.length ? await this.r.storeModel.find({ _id: { $in: storeIds } }).select('_id name').lean() : [];
    const storeName = new Map(stores.map((s) => [String(s._id), String(s.name ?? '')]));
    const rows = orders.flatMap((o) => (o.sellerOrders ?? [])
      .filter((so: any) => so.shipment?.courier === 'postex' && so.shipment.trackingNumber && new Date(so.shipment.bookedAt) >= since)
      .map((so: any) => {
        const sh = so.shipment;
        const normalized = sh.cancelledAt ? 'cancelled' : mapPostexStatus(sh.lastStatus ?? 'Booked');
        return {
          orderId: String(o._id), sellerOrderId: String(so._id), orderNumber: o.orderNumber, store: storeName.get(String(so.storeId)) ?? '',
          buyer: o.shippingAddress?.recipientName ?? '', city: o.shippingAddress?.city ?? '', orderStatus: so.status,
          trackingNumber: sh.trackingNumber, bookedAt: sh.bookedAt, codAmount: sh.codAmount ?? 0,
          postexStatus: sh.lastStatus ?? 'Booked', status: normalized, lastCheckedAt: sh.lastCheckedAt ?? null,
          attempt: sh.attempt ?? null, cancelledAt: sh.cancelledAt ?? null, cancelError: sh.cancelError ?? null,
          loadSheetAt: sh.loadSheetAt ?? null, deliveredAt: so.deliveredAt ?? null,
          needsAction: (normalized === 'failed' && !sh.attempt?.advice) || normalized === 'returned' || !!sh.cancelError,
        };
      }));
    const view = q.view ?? 'all';
    const shown = rows.filter((r) =>
      view === 'to_hand_over' ? r.status === 'booked' && !r.loadSheetAt && !r.cancelledAt
        : view === 'active' ? !['delivered', 'returned', 'cancelled'].includes(r.status)
          : view === 'attention' ? r.needsAction
            : true);
    const count = (f: (r: (typeof rows)[number]) => boolean) => rows.filter(f).length;
    return {
      success: true,
      data: {
        rows: shown,
        counts: {
          all: rows.length,
          toHandOver: count((r) => r.status === 'booked' && !r.loadSheetAt && !r.cancelledAt),
          active: count((r) => !['delivered', 'returned', 'cancelled'].includes(r.status)),
          attention: count((r) => r.needsAction),
          delivered: count((r) => r.status === 'delivered'),
          returned: count((r) => r.status === 'returned'),
        },
      },
    };
  }

  /** Delivered COD parcels and whether PostEx has paid the cash out; unpaid after 10 days is flagged. */
  async payouts(q: { days?: number }) {
    const days = Math.min(Math.max(Number(q.days) || 60, 1), 180);
    const since = new Date(Date.now() - days * DAY);
    const orders: any[] = await this.r.orderModel.find({
      isDelete: false,
      sellerOrders: { $elemMatch: { 'shipment.courier': 'postex', 'shipment.codAmount': { $gt: 0 }, status: { $in: ['delivered', 'completed'] }, deliveredAt: { $gte: since } } },
    }).select('_id orderNumber sellerOrders._id sellerOrders.status sellerOrders.deliveredAt sellerOrders.shipment').sort({ createdAt: -1 }).limit(1000).lean();
    const now = new Date();
    const rows = orders.flatMap((o) => (o.sellerOrders ?? [])
      .filter((so: any) => so.shipment?.courier === 'postex' && so.shipment.codAmount > 0 && ['delivered', 'completed'].includes(so.status) && so.deliveredAt && new Date(so.deliveredAt) >= since)
      .map((so: any) => {
        const p = so.shipment.payout ?? null;
        const settled = p?.settled === true;
        return {
          orderId: String(o._id), sellerOrderId: String(so._id), orderNumber: o.orderNumber, trackingNumber: so.shipment.trackingNumber,
          codAmount: so.shipment.codAmount, deliveredAt: so.deliveredAt, settled, settlementDate: p?.settlementDate ?? null,
          upfrontPaymentDate: p?.upfrontPaymentDate ?? null, cprNumber: p?.cprNumber1 ?? p?.cprNumber2 ?? null, checkedAt: p?.checkedAt ?? null,
          overdue: !settled && isOverdue(so.deliveredAt, now),
        };
      }));
    const sum = (f: (r: (typeof rows)[number]) => boolean) => rows.filter(f).reduce((n, r) => n + (Number(r.codAmount) || 0), 0);
    return {
      success: true,
      data: {
        rows,
        totals: {
          parcels: rows.length, settledPKR: sum((r) => r.settled), unpaidPKR: sum((r) => !r.settled), overduePKR: sum((r) => r.overdue),
          overdue: rows.filter((r) => r.overdue).length,
        },
      },
    };
  }

  // ── lookups ───────────────────────────────────────────────────────────────

  private async loadPackage(orderId: string, sellerOrderId: string) {
    if (!isValidObjectId(orderId) || !isValidObjectId(sellerOrderId)) throw new BadRequestException('orderId and sellerOrderId must be valid ids');
    const order: any = await this.r.orderModel.findOne({ _id: orderId, isDelete: false }).select('_id userId orderNumber sellerOrders').lean();
    if (!order) throw new NotFoundException('Order not found');
    const so = (order.sellerOrders ?? []).find((s: any) => String(s._id) === sellerOrderId);
    if (!so) throw new NotFoundException('Package not found');
    if (so.shipment?.courier !== 'postex' || !so.shipment.trackingNumber) throw new BadRequestException('This package is not booked with PostEx');
    return { order, so };
  }

  private async loadSellerPackage(sellerId: string, storeId: string, orderId: string) {
    if (!isValidObjectId(orderId) || !isValidObjectId(storeId)) throw new BadRequestException('orderId and storeId must be valid ids');
    const store: any = await this.r.storeModel.findOne({ _id: storeId, sellerId, isDelete: false }).select('_id').lean();
    if (!store) throw new ForbiddenException('Store not found or unauthorized');
    const order: any = await this.r.orderModel.findOne({ _id: orderId, isDelete: false }).select('_id userId orderNumber sellerOrders').lean();
    if (!order) throw new NotFoundException('Order not found');
    const so = (order.sellerOrders ?? []).find((s: any) => String(s.storeId) === storeId && String(s.sellerId) === sellerId);
    if (!so) throw new ForbiddenException('Unauthorized');
    if (so.shipment?.courier !== 'postex' || !so.shipment.trackingNumber) throw new BadRequestException('This order is not booked with PostEx');
    return { order, so };
  }
}
