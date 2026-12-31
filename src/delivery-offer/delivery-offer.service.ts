/* eslint-disable prettier/prettier */
import { BadRequestException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectModel } from '@nestjs/mongoose';
import { ModuleRef } from '@nestjs/core';
import { isValidObjectId, Model } from 'mongoose';
import { DatabaseService } from '../database/databaseservice';
import { ExchangeRateService } from '../exchange-rate/exchange-rate.service';
import { NotificationsService } from '../notifications/notifications.service';
import { NOTIFICATION_TYPES } from '../notifications/notification.types';
import { escapeHtml } from '../notifications/templates/notification-email.template';
import { ActivityLogService } from '../activity-log/activity-log.service';
import { RedisService } from '../redis/redis.service';
import { TrustAdvanceService } from '../trust/trust-advance.service';
import { DeliveryOfferSettingsDoc } from './delivery-offer.schemas';
import {
  advanceAmount, DEFAULT_DELIVERY_OFFER, DeliveryOfferSettings, eligibility, lineTotals, methodAllowed, normaliseSettings,
  OfferChoice, restoreLines, waiveLines, deliveryPart,
} from './delivery-offer.util';


const WEB = () => (process.env.WEB_APP_URL || 'https://www.edudeen.com').replace(/\/$/, '');
const round2 = (n: number) => Math.round(n * 100) / 100;
const DELIVERED = ['delivered', 'completed'];

/**
 * Free delivery offer: in the admin's cities, an order of at least PKR X gets free delivery when the buyer pays part
 * online first (the rest cash on delivery) or pays everything online. The buyer picks it in a checkout popup.
 * Edudeen pays: the seller is credited the waived delivery fee once the package is delivered.
 */
@Injectable()
export class DeliveryOfferService {
  private readonly logger = new Logger('DeliveryOffer');
  private cache: { at: number; value: DeliveryOfferSettings } | null = null;

  constructor(
    @InjectModel(DeliveryOfferSettingsDoc.name) private readonly settingsModel: Model<DeliveryOfferSettingsDoc>,
    private readonly db: DatabaseService,
    private readonly fx: ExchangeRateService,
    private readonly notifications: NotificationsService,
    private readonly activity: ActivityLogService,
    private readonly moduleRef: ModuleRef,
    @Optional() private readonly advances?: TrustAdvanceService,
    @Optional() private readonly redis?: RedisService,
  ) {}

  private get r() { return this.db.repositories; }
  private get finance(): any {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('../finance/finance.service');
    return this.moduleRef.get(mod.FinanceService, { strict: false });
  }

  // ── settings ──────────────────────────────────────────────────────────────

  async getSettings(): Promise<DeliveryOfferSettings> {
    if (this.cache && Date.now() - this.cache.at < 30_000) return this.cache.value;
    const doc: any = await this.settingsModel.findOne({ key: 'default' }).lean().catch(() => null);
    const value = doc?.settings ? normaliseSettings(doc.settings) : { ...DEFAULT_DELIVERY_OFFER };
    this.cache = { at: Date.now(), value };
    return value;
  }

  async setSettings(adminId: string, body: any) {
    const before = await this.getSettings();
    const value = normaliseSettings({ ...before, ...(body ?? {}) });
    if (value.enabled && !value.cities.length) throw new BadRequestException('Add at least one city');
    await this.settingsModel.updateOne({ key: 'default' }, { $set: { settings: value, updatedBy: adminId } }, { upsert: true });
    this.cache = null;
    void this.activity.log({
      category: 'settings', action: 'delivery_offer_updated', actorId: adminId, actorRole: 'admin', targetType: 'settings', targetId: 'delivery_offer',
      description: `Free delivery offer ${value.enabled ? 'on' : 'off'}: ${value.cities.join(', ')}, min PKR ${value.minOrderPKR}, ${value.advancePercent}% advance`,
    } as any).catch(() => undefined);
    return { success: true, data: value };
  }

  /** What buyers' pages need for the badge and the "add PKR X more" nudge. */
  async publicInfo() {
    const s = await this.getSettings();
    return { success: true, data: { enabled: s.enabled, cities: s.enabled ? s.cities : [], minOrderPKR: s.minOrderPKR, advancePercent: s.advancePercent } };
  }

  // ── checkout ──────────────────────────────────────────────────────────────

  private async cityOf(checkout: any, zone?: any): Promise<string | null> {
    const z = zone ?? (checkout.shippingZoneId && isValidObjectId(checkout.shippingZoneId)
      ? await this.r.shippingZoneModel.findById(checkout.shippingZoneId).select('city').lean().catch(() => null) : null);
    if (z?.city) return String(z.city);
    if (checkout.addressId && isValidObjectId(checkout.addressId)) {
      const a: any = await this.r.addressModel.findById(checkout.addressId).select('city').lean().catch(() => null);
      if (a?.city) return String(a.city);
    }
    return null;
  }

  private subtotalPKR(checkout: any): number {
    const ccy = String(checkout.currency || 'PKR').toUpperCase();
    if (ccy === 'PKR') return Number(checkout.subtotal) || 0;
    try { return this.fx.convertWithSnapshots(Number(checkout.subtotal) || 0, ccy, 'PKR', checkout.fxSnapshots ?? []); } catch { return 0; }
  }

  private async eligibilityFor(checkout: any, zone?: any) {
    const s = await this.getSettings();
    const city = await this.cityOf(checkout, zone);
    const hasPhysical = ((checkout.items ?? []) as any[]).some((i) => i.type === 'physical');
    return { s, city, e: eligibility(s, { city, subtotalPKR: this.subtotalPKR(checkout), hasPhysical }) };
  }

  /**
   * Shipping-line hook (CheckoutService.computeShippingLines): when the buyer already took the offer, keep the
   * delivery free on every fresh quote while the order still qualifies. Returns the lines to use and whether it applied.
   */
  async applyToLines<T extends { storeId: string; fee: number; giftWrapFee?: number }>(checkout: any, zone: any, lines: T[]): Promise<{ lines: T[]; applied: boolean }> {
    if (!checkout?.deliveryOffer?.choice) return { lines, applied: false };
    const { e } = await this.eligibilityFor(checkout, zone);
    return e.eligible ? { lines: waiveLines(lines), applied: true } : { lines, applied: false };
  }

  /** The popup's facts for this checkout (null when the offer is off). */
  async checkoutView(checkout: any) {
    // Pickup-point orders have their own flat fee and no cash/advance part: the free-delivery popup never applies.
    if (checkout?.deliveryType === 'pickup') return null;
    const { s, city, e } = await this.eligibilityFor(checkout);
    if (!s.enabled) return null;
    const lines: any[] = (checkout.shippingByStore as any[]) ?? [];
    const choice: OfferChoice | null = checkout.deliveryOffer?.choice ?? null;
    const saving = round2(choice ? lineTotals(lines, 0).waived : lines.reduce((sum, l) => sum + deliveryPart(l), 0));
    const totalIfFree = round2((Number(checkout.subtotal) || 0) + lineTotals(choice ? lines : waiveLines(lines), 0).shippingFee);
    const advanceMethods = this.advances ? await this.advances.anyMethod(checkout.currency).catch(() => false) : false;
    // Delivery already costs nothing (seller's own free delivery, a free zone): nothing to offer.
    const nothingToWaive = !choice && !(saving > 0);
    // Under the minimum but the quoted delivery is already free: don't ask the buyer to add more. Needs a quoted line.
    const alreadyFree = nothingToWaive && (e.eligible || (e.reason === 'minimum' && lines.length > 0));
    return {
      eligible: e.eligible && !nothingToWaive, reason: alreadyFree ? 'already_free' : e.reason, shortByPKR: alreadyFree ? 0 : e.shortByPKR, city,
      choice, minOrderPKR: s.minOrderPKR, advancePercent: s.advancePercent, payWithinHours: s.payWithinHours,
      currency: checkout.currency, saving, totalIfFree,
      advanceAmount: advanceAmount(totalIfFree, s.advancePercent, checkout.currency),
      advanceAvailable: advanceMethods,
    };
  }

  async viewFor(userId: string, checkoutId: string) {
    const c: any = isValidObjectId(checkoutId) ? await this.r.checkoutModel.findOne({ _id: checkoutId, userId, isDelete: false }).lean() : null;
    if (!c) throw new NotFoundException('Checkout not found');
    return { success: true, data: await this.checkoutView(c) };
  }

  /** The buyer's pick in the popup: 'advance', 'online', or null (pay delivery as normal). Re-prices the checkout. */
  async setChoice(userId: string, checkoutId: string, choice: unknown) {
    if (!isValidObjectId(checkoutId)) throw new NotFoundException('Checkout not found');
    const c: any = await this.r.checkoutModel.findOne({ _id: checkoutId, userId, isDelete: false });
    if (!c) throw new NotFoundException('Checkout not found');
    if (c.status === 'payment_pending' || c.status === 'completed') throw new BadRequestException('Payment has already started for this checkout');
    if (!c.shippingZoneId) throw new BadRequestException('Choose the delivery address first');
    const next: OfferChoice | null = choice === 'advance' || choice === 'online' ? choice : null;
    const lines: any[] = ((c.shippingByStore as any[]) ?? []).map((l: any) => (l?.toObject ? l.toObject() : { ...l }));
    let newLines = restoreLines(lines);
    let city: string | null = null;
    if (next) {
      const el = await this.eligibilityFor(c);
      city = el.city;
      if (!el.e.eligible) {
        throw new BadRequestException(el.e.reason === 'minimum'
          ? `Free delivery needs an order of PKR ${el.s.minOrderPKR.toLocaleString()} or more. Add PKR ${el.e.shortByPKR.toLocaleString()} more.`
          : 'Free delivery is not available for this address.');
      }
      if (next === 'advance' && this.advances && !(await this.advances.anyMethod(c.currency).catch(() => false))) {
        throw new BadRequestException('Paying part online is not available right now. Pay in full online for free delivery.');
      }
      newLines = waiveLines(newLines);
      if (!(lineTotals(newLines, 0).waived > 0)) throw new BadRequestException('Delivery is already free on this order.');
    }
    const t = lineTotals(newLines, c.subtotal);
    c.shippingByStore = newLines;
    c.shippingFee = t.shippingFee;
    c.totalAmount = t.totalAmount;
    c.deliveryOffer = next ? { choice: next, city } : null;
    c.markModified('shippingByStore');
    await c.save();
    return { success: true, data: { shippingFee: c.shippingFee, totalAmount: c.totalAmount, shippingByStore: c.shippingByStore, deliveryOffer: await this.checkoutView(c) } };
  }

  /**
   * Payment-time check (every payment path, before anything is charged or created). The order must still qualify
   * (a coupon may have brought it under the minimum) and the payment method must keep the offer.
   */
  async validateForPayment(checkout: any, method: string) {
    const choice: OfferChoice | null = checkout?.deliveryOffer?.choice ?? null;
    if (!choice) return;
    const { s, e } = await this.eligibilityFor(checkout);
    if (!e.eligible) {
      await this.dropOffer(checkout);
      throw new BadRequestException(e.reason === 'minimum'
        ? `Your order is now under PKR ${s.minOrderPKR.toLocaleString()}, so free delivery no longer applies. Please check the new total and place the order again.`
        : 'Free delivery no longer applies to this order. Please check the new total and place the order again.');
    }
    if (!methodAllowed(choice, method)) {
      throw new BadRequestException(method === 'cash_on_delivery'
        ? `Free delivery needs ${s.advancePercent}% paid online first, or the full amount online. Choose that, or switch off free delivery to pay all in cash.`
        : 'This payment method does not keep the free delivery. Choose cash on delivery with the advance, or pay in full online.');
    }
  }

  private async dropOffer(checkout: any) {
    const lines = restoreLines(((checkout.shippingByStore as any[]) ?? []).map((l: any) => (l?.toObject ? l.toObject() : { ...l })));
    const t = lineTotals(lines, checkout.subtotal);
    await this.r.checkoutModel.updateOne({ _id: checkout._id }, { $set: { shippingByStore: lines, shippingFee: t.shippingFee, totalAmount: t.totalAmount, deliveryOffer: null } });
  }

  /** Order-level record (PaymentService.createOrderInner): what was waived and whether a 40% advance is still due. */
  orderRecord(checkout: any, sellerOrders: any[], paymentType: string, toPKR: (n: number) => number) {
    const choice: OfferChoice | null = checkout?.deliveryOffer?.choice ?? null;
    if (!choice) return null;
    const waived = round2(sellerOrders.reduce((s, so) => s + (Number(so.deliveryOfferWaived) || 0), 0));
    if (!(waived > 0)) return null;
    return {
      choice, waived, waivedPKR: Math.round(toPKR(waived)), city: checkout.deliveryOffer?.city ?? null, at: new Date(),
      status: choice === 'advance' && paymentType === 'cash_on_delivery' ? 'advance_due' : 'free',
    };
  }

  /** After a COD placement: ask for the advance on each order that took the offer that way. */
  async afterCodOrders(orders: any[]) {
    const s = await this.getSettings();
    for (const o of orders ?? []) {
      if (o?.deliveryOffer?.status !== 'advance_due') continue;
      try {
        const fresh: any = await this.r.orderModel.findById(o._id).lean();
        const adv = this.advances ? await this.advances.createOfferAdvance(fresh, s.advancePercent, s.payWithinHours) : null;
        // Nothing could be asked (nothing left to collect): the delivery simply stays free.
        if (!adv) await this.r.orderModel.updateOne({ _id: o._id }, { $set: { 'deliveryOffer.status': 'free' } });
      } catch (err: any) {
        this.logger.error(`Free delivery advance not requested for order ${o._id}: ${err?.message}`);
        await this.r.orderModel.updateOne({ _id: o._id }, { $set: { 'deliveryOffer.status': 'free' } }).catch(() => undefined);
      }
    }
  }

  async onAdvancePaid(orderId: string) {
    await this.r.orderModel.updateOne({ _id: orderId, 'deliveryOffer.status': 'advance_due' }, { $set: { 'deliveryOffer.status': 'free' } });
  }

  /**
   * The advance was not paid in time: the order goes ahead as normal cash on delivery and each package's delivery
   * fee is put back (the rider / courier collects it). Nothing is credited to the seller by Edudeen then.
   */
  async onAdvanceExpired(orderId: string) {
    const o: any = await this.r.orderModel.findOneAndUpdate({ _id: orderId, 'deliveryOffer.status': 'advance_due' }, { $set: { 'deliveryOffer.status': 'charged' } }, { new: true }).lean();
    if (!o) return false;
    const set: Record<string, unknown> = {};
    let added = 0;
    (o.sellerOrders ?? []).forEach((so: any, i: number) => {
      const w = Number(so.deliveryOfferWaived) || 0;
      if (!(w > 0)) return;
      added += w;
      set[`sellerOrders.${i}.shippingFee`] = round2((Number(so.shippingFee) || 0) + w);
      set[`sellerOrders.${i}.settlementShippingFee`] = round2((Number(so.settlementShippingFee) || 0) + (Number(so.settlementDeliveryOfferWaived) || 0));
      if (Number(so.codAmount) > 0) set[`sellerOrders.${i}.codAmount`] = round2(Number(so.codAmount) + w);
    });
    if (!(added > 0)) return true;
    set.shippingFee = round2((Number(o.shippingFee) || 0) + added);
    set.totalAmount = round2((Number(o.totalAmount) || 0) + added);
    await this.r.orderModel.updateOne({ _id: o._id }, { $set: set });
    const money = `${o.currency} ${round2(added).toLocaleString('en-US')}`;
    await this.notifications.notify({
      recipientId: String(o.userId), recipientRole: 'user', type: NOTIFICATION_TYPES.COD_ADVANCE,
      title: `Order #${o.orderNumber}: delivery charge added`,
      body: `The advance for free delivery was not paid in time, so your order comes as normal cash on delivery with the delivery charge of ${money}.`,
      data: { orderId: String(o._id), link: `/account/orders` },
      email: { subject: `Order #${o.orderNumber}: delivery charge added`, html: `<p>${escapeHtml(`The advance for free delivery was not paid in time, so your order comes as normal cash on delivery with the delivery charge of ${money}.`)}</p><p><a href="${WEB()}/account/orders">See your order</a></p>` },
    }).catch(() => undefined);
    return true;
  }

  // ── Edudeen pays the seller the waived fee once delivered ─────────────────

  @Cron('23 * * * *')
  async creditCron() {
    const run = async () => { await this.creditDelivered(); };
    try {
      if (this.redis) await this.redis.withLock('cron-lock:delivery-offer', 20 * 60_000, run);
      else await run();
    } catch (err: any) {
      this.logger.warn(`Free delivery credit run failed: ${err?.message}`);
    }
  }

  async creditDelivered(limit = 200): Promise<number> {
    const orders: any[] = await this.r.orderModel.find({
      'deliveryOffer.status': 'free',
      sellerOrders: { $elemMatch: { deliveryOfferWaived: { $gt: 0 }, deliveryOfferCreditedAt: null, status: { $in: DELIVERED } } },
    }).select('orderNumber sellerOrders').limit(limit).lean();
    let credited = 0;
    for (const o of orders) {
      for (const so of (o.sellerOrders ?? []) as any[]) {
        if (!(Number(so.deliveryOfferWaived) > 0) || so.deliveryOfferCreditedAt || !DELIVERED.includes(so.status)) continue;
        // Claim first: a second run (or instance) never credits twice.
        const claim = await this.r.orderModel.updateOne(
          { _id: o._id, sellerOrders: { $elemMatch: { _id: so._id, deliveryOfferCreditedAt: null } } },
          { $set: { 'sellerOrders.$.deliveryOfferCreditedAt': new Date() } },
        );
        if (!claim.modifiedCount) continue;
        // Edudeen ships these itself and keeps the fee, and Connect-settled ones are paid outside the wallet: no credit.
        if (so.fulfillmentMode === 'platform' || so.settledViaConnect) continue;
        const amount = Number(so.settlementDeliveryOfferWaived) || 0;
        if (!(amount > 0)) continue;
        try {
          await this.finance.creditDeliveryOffer({
            storeId: String(so.storeId), sellerId: String(so.sellerId), orderId: String(o._id), orderNumber: o.orderNumber ?? null,
            sellerOrderId: String(so._id), amount, currency: so.settlementCurrency || 'PKR',
          });
          credited++;
        } catch (err: any) {
          this.logger.error(`Free delivery credit failed for ${o._id}/${so._id}: ${err?.message}`);
          await this.r.orderModel.updateOne({ _id: o._id, 'sellerOrders._id': so._id }, { $set: { 'sellerOrders.$.deliveryOfferCreditedAt': null } }).catch(() => undefined);
        }
      }
    }
    return credited;
  }

  // ── admin report ──────────────────────────────────────────────────────────

  async report(days = 30) {
    const since = new Date(Date.now() - Math.min(365, Math.max(1, days)) * 86_400_000);
    const rows: any[] = await this.r.orderModel.aggregate([
      { $match: { 'deliveryOffer.at': { $gte: since } } },
      { $group: { _id: { status: '$deliveryOffer.status', choice: '$deliveryOffer.choice' }, orders: { $sum: 1 }, waivedPKR: { $sum: '$deliveryOffer.waivedPKR' } } },
    ]);
    const sum = (f: (r: any) => boolean, k: 'orders' | 'waivedPKR') => rows.filter(f).reduce((s, r) => s + (r[k] || 0), 0);
    return {
      success: true,
      data: {
        days,
        freeOrders: sum((r) => r._id.status === 'free', 'orders'),
        costPKR: sum((r) => r._id.status === 'free', 'waivedPKR'),
        waitingForAdvance: sum((r) => r._id.status === 'advance_due', 'orders'),
        advanceNotPaid: sum((r) => r._id.status === 'charged', 'orders'),
        byChoice: {
          advance: sum((r) => r._id.choice === 'advance' && r._id.status !== 'charged', 'orders'),
          online: sum((r) => r._id.choice === 'online', 'orders'),
        },
      },
    };
  }
}
