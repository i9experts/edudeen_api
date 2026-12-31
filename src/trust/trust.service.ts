/* eslint-disable prettier/prettier */
import {
  BadRequestException, ConflictException, ForbiddenException, HttpException, Injectable, Logger, NotFoundException, Optional, ServiceUnavailableException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ModuleRef } from '@nestjs/core';
import { Cron } from '@nestjs/schedule';
import { Model, isValidObjectId } from 'mongoose';
import { timingSafeEqual } from 'crypto';
import { DatabaseService } from '../database/databaseservice';
import { ExchangeRateService } from '../exchange-rate/exchange-rate.service';
import { NotificationsService } from '../notifications/notifications.service';
import { ChannelMessagingService } from '../notifications/channels/channel-messaging.service';
import { NOTIFICATION_TYPES } from '../notifications/notification.types';
import { escapeHtml } from '../notifications/templates/notification-email.template';
import { ActivityLogService } from '../activity-log/activity-log.service';
import { RedisService } from '../redis/redis.service';
import { StaffRole } from '../staff/staff.schemas';
import { effectivePermissions } from '../staff/permissions';
import { codPackagesOf } from '../payment/cod-rules.util';
import { escapeRegex } from '../common/query-safety.util';
import { HOUR_MS, MAX_VERIFY_ATTEMPTS, OTP_TTL_MS, RESEND_COOLDOWN_MS, generatePhoneOtp, hashPhoneOtp, normalizeE164 } from '../phone-verification/phone-otp.util';
import { TrustBlock, TrustBuyer, TrustCase, TrustCodOtp, TrustIncident, TrustSettingsDoc } from './trust.schemas';
import {
  BLOCK_KINDS, BlockKind, LEVEL_LABEL, RiskAssessment, StoreCodRules, TrustSettings, addressKey, applyStoreRules, blockKey, isWeakAddress,
  advanceAmountPKR, needsAdvance, normaliseSettings, normaliseStoreRules, payoutFlags, scoreBuyer, withDefaults,
} from './trust.util';

const WEB = () => (process.env.WEB_APP_URL || 'https://www.edudeen.com').replace(/\/+$/, '');
const DAY = 86_400_000;
const MAX_OTP_SENDS = 5;
const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

export interface Me { id: string; name?: string }

/** What Trust & Safety decided for one cash-on-delivery checkout. */
export interface CheckoutTrust {
  assessment: RiskAssessment;
  /** Cash on delivery may be used (Edudeen's level and every store's own rules). */
  codAllowed: boolean;
  reason: string | null;
  /** The buyer must confirm the delivery phone with a code before placing the order. */
  otpRequired: boolean;
  phoneVerified: boolean;
  phoneMasked: string | null;
  /** The order is held for the team after it is placed. */
  hold: boolean;
  holdReason: string | null;
  /** Phase 2: an advance (PKR) the buyer pays online after placing the order, instead of a hold. */
  advance: { amountPKR: number } | null;
  phone: string | null;
  city: string | null;
  orderValuePKR: number;
}

/** Guest checkout: no phone code and no online advance (the guest cannot sign in); the order is held for a confirmation call. */
export function guestTrust(t: CheckoutTrust): CheckoutTrust {
  return { ...t, otpRequired: false, advance: null, hold: true, holdReason: t.holdReason ?? 'Guest order, phone not confirmed: call the buyer before dispatch' };
}

/** Variants a phone may be stored in across addresses and accounts. */
export function phoneVariants(e164: string | null): string[] {
  if (!e164) return [];
  const d = e164.replace(/^\+/, '');
  const out = new Set([e164, d]);
  if (d.startsWith('92')) { out.add(`0${d.slice(2)}`); out.add(d.slice(2)); out.add(`0${d.slice(2, 5)}-${d.slice(5)}`); }
  return [...out];
}

export const maskPhone = (e164: string | null) => (e164 ? `${e164.slice(0, e164.length - 7)}•••${e164.slice(-4)}` : null);

@Injectable()
export class TrustService {
  private readonly logger = new Logger('Trust');
  private cache: { at: number; v: TrustSettings } | null = null;

  constructor(
    @InjectModel(TrustSettingsDoc.name) private readonly settingsModel: Model<TrustSettingsDoc>,
    @InjectModel(TrustBlock.name) private readonly blockModel: Model<TrustBlock>,
    @InjectModel(TrustBuyer.name) private readonly buyerModel: Model<TrustBuyer>,
    @InjectModel(TrustIncident.name) private readonly incidentModel: Model<TrustIncident>,
    @InjectModel(TrustCodOtp.name) private readonly otpModel: Model<TrustCodOtp>,
    @InjectModel(TrustCase.name) private readonly caseModel: Model<TrustCase>,
    @InjectModel(StaffRole.name) private readonly roles: Model<StaffRole>,
    private readonly db: DatabaseService,
    private readonly fx: ExchangeRateService,
    private readonly notifications: NotificationsService,
    private readonly channels: ChannelMessagingService,
    private readonly activity: ActivityLogService,
    private readonly moduleRef: ModuleRef,
    @Optional() private readonly redis?: RedisService,
  ) {}

  private get r() { return this.db.repositories; }

  // ── settings ──────────────────────────────────────────────────────────────

  async getSettings(): Promise<TrustSettings> {
    if (this.cache && Date.now() - this.cache.at < 60_000) return this.cache.v;
    const doc: any = await this.settingsModel.findOne({ key: 'default' }).lean().catch(() => null);
    const v = withDefaults(doc?.value);
    this.cache = { at: Date.now(), v };
    return v;
  }

  async updateSettings(me: Me, body: any) {
    const next = normaliseSettings(body, await this.getSettings());
    await this.settingsModel.updateOne({ key: 'default' }, { $set: { value: next, updatedBy: me.id } }, { upsert: true });
    this.cache = null;
    this.log('trust_settings_updated', 'Trust & Safety settings changed', me);
    return next;
  }

  private log(action: string, description: string, me: Me | null, extra: { targetId?: string; targetType?: string; storeId?: string } = {}) {
    void this.activity.log({
      storeId: extra.storeId, category: 'trust', action, description, actorId: me?.id ?? 'system', actorName: me?.name ?? null,
      actorRole: me ? 'admin' : 'system', targetId: extra.targetId, targetType: extra.targetType,
    } as any).catch(() => undefined);
  }

  // ── money ─────────────────────────────────────────────────────────────────

  private async toPKR(amount: number, currency: string | null | undefined): Promise<number> {
    const c = String(currency || 'PKR').toUpperCase();
    if (!amount) return 0;
    if (c === 'PKR') return amount;
    try { return await this.fx.convert(amount, c, 'PKR'); } catch { return 0; }
  }

  /** Each store's package (items + shipping) in PKR, from a checkout or checkout-shaped object. */
  private async packagesPKR(checkout: any): Promise<{ storeId: string; totalPKR: number }[]> {
    const snaps = checkout.fxSnapshots ?? [];
    let pk: { storeId: string; total: number }[] = [];
    try {
      pk = codPackagesOf(checkout, (n, from, to) => this.fx.convertWithSnapshots(n, from, to, snaps));
    } catch {
      pk = [];
    }
    return Promise.all(pk.map(async (p) => ({ storeId: p.storeId, totalPKR: await this.toPKR(p.total, checkout.currency) })));
  }

  // ── buyer assessment ──────────────────────────────────────────────────────

  /** Why this buyer may not use COD at all (blocklist, auto block or staff block), or null. */
  private async blockedReason(userId: string, phone: string | null, email: string | null, addrKey: string): Promise<{ blocked: string | null; trusted: boolean }> {
    const buyer: any = await this.buyerModel.findOne({ userId }).lean();
    if (buyer?.status === 'trusted') return { blocked: null, trusted: true };
    if (buyer?.status === 'blocked') return { blocked: buyer.auto ? `Blocked automatically: ${buyer.reason}` : `Blocked by Edudeen${buyer.reason ? `: ${buyer.reason}` : ''}`, trusted: false };
    const keys: { kind: string; key: string }[] = [];
    if (phone) keys.push({ kind: 'phone', key: phone });
    if (email) keys.push({ kind: 'email', key: email.toLowerCase() });
    if (addrKey.length >= 8) keys.push({ kind: 'address', key: addrKey });
    if (!keys.length) return { blocked: null, trusted: false };
    const hit: any = await this.blockModel.findOne({ $or: keys }).lean();
    if (!hit) return { blocked: null, trusted: false };
    const what = hit.kind === 'phone' ? 'Phone number' : hit.kind === 'email' ? 'Email address' : 'Delivery address';
    return { blocked: `${what} is on the blocklist${hit.reason ? ` (${hit.reason})` : ''}`, trusted: false };
  }

  /** Refused / returned parcels, plus failed ones whose package never got delivered afterwards. */
  private async refusalCount(userId: string, phone: string | null): Promise<number> {
    const or: any[] = [{ userId }];
    if (phone) or.push({ phone });
    const rows: any[] = await this.incidentModel.find({ $or: or }).select('kind orderId key').sort({ at: -1 }).limit(50).lean();
    let n = rows.filter((r) => r.kind !== 'failed').length;
    const failed = rows.filter((r) => r.kind === 'failed');
    if (failed.length) {
      const orders: any[] = await this.r.orderModel.find({ _id: { $in: [...new Set(failed.map((f) => f.orderId))] } }).select('sellerOrders._id sellerOrders.status').lean();
      const statusBy = new Map<string, string>();
      for (const o of orders) for (const so of o.sellerOrders ?? []) statusBy.set(`${o._id}:${so._id}`, so.status);
      n += failed.filter((f) => !['delivered', 'completed'].includes(statusBy.get(f.key) ?? '')).length;
    }
    return n;
  }

  /**
   * Scores a cash-on-delivery checkout and applies each store's own rules. Null when Trust & Safety is switched off
   * or the cart has nothing to deliver.
   */
  async assessCheckout(userId: string, checkout: any, opts: { byAdmin?: boolean } = {}): Promise<CheckoutTrust | null> {
    const cfg = await this.getSettings();
    if (!cfg.enabled) return null;
    const packages = await this.packagesPKR(checkout);
    if (!packages.length) return null;
    const [user, address]: any[] = await Promise.all([
      this.r.userModel.findById(userId).select('createdAt email phoneVerified phoneE164').lean().catch(() => null),
      checkout.addressId && isValidObjectId(String(checkout.addressId))
        ? this.r.addressModel.findById(checkout.addressId).select('phoneNumber addressLine1 addressLine2 city').lean().catch(() => null)
        : null,
    ]);
    const phone = normalizeE164(address?.phoneNumber ?? '') ?? (user?.phoneVerified ? user.phoneE164 : null);
    const addrLine = `${address?.addressLine1 ?? ''} ${address?.addressLine2 ?? ''}`.trim();
    const addrKey = addressKey(`${addrLine} ${address?.city ?? ''}`);
    const orderValuePKR = packages.reduce((s, p) => s + p.totalPKR, 0);

    // A delivery phone confirmed with a code in the last 24 hours counts for every checkout of this buyer.
    const otpRec: any = phone ? await this.otpModel.findOne({ userId, phone, verifiedAt: { $gte: new Date(Date.now() - DAY) } }).lean() : null;
    const phoneVerified = !!phone && ((user?.phoneVerified && user?.phoneE164 === phone) || !!otpRec);

    const since = new Date(Date.now() - DAY);
    const [block, refusals, delivered, accounts, recent] = await Promise.all([
      this.blockedReason(userId, phone, user?.email ?? null, addrKey),
      this.refusalCount(userId, phone),
      this.r.orderModel.find({ userId, 'sellerOrders.status': { $in: ['delivered', 'completed'] }, isDelete: { $ne: true } })
        .select('totalAmount currency').sort({ createdAt: -1 }).limit(30).lean(),
      this.phoneAccounts(phone),
      this.r.orderModel.countDocuments({ userId, paymentType: 'cash_on_delivery', createdAt: { $gte: since }, orderStatus: { $ne: 'cancelled' } }),
    ]);
    let biggest = 0;
    for (const o of delivered as any[]) biggest = Math.max(biggest, await this.toPKR(o.totalAmount ?? 0, o.currency));

    const assessment = scoreBuyer({
      blocked: block.blocked, trusted: block.trusted, refusals, phoneVerified: !!phoneVerified,
      accountAgeDays: user?.createdAt ? (Date.now() - new Date(user.createdAt).getTime()) / DAY : null,
      deliveredOrders: delivered.length, orderValuePKR, biggestDeliveredPKR: biggest, phoneAccounts: accounts,
      codOrders24h: recent, addressWeak: !!address && isWeakAddress(addrLine),
    }, cfg);

    // Each store's own COD rules.
    const stores: any[] = await this.r.storeModel.find({ _id: { $in: packages.map((p) => p.storeId) } }).select('name codRules').lean();
    const storeBy = new Map(stores.map((s) => [String(s._id), s]));
    let codAllowed = true;
    let reason: string | null = null;
    let storeOtp = false;
    for (const p of packages) {
      const s = storeBy.get(p.storeId);
      const res = applyStoreRules(assessment, s?.codRules as StoreCodRules | undefined, p.totalPKR);
      if (!res.allowed) {
        codAllowed = false;
        reason = assessment.level === 'blocked' ? res.reason : `${s?.name ?? 'A seller'}: ${res.reason}`;
        break;
      }
      storeOtp = storeOtp || res.otp;
    }

    let otpRequired = codAllowed && !opts.byAdmin && (assessment.otp || storeOtp) && !phoneVerified;
    let hold = codAllowed && assessment.hold;
    let holdReason: string | null = hold ? `${LEVEL_LABEL[assessment.level]} (score ${assessment.score})` : null;
    // No WhatsApp/SMS channel, or no usable mobile: no code can be sent. The order goes through flagged (the seller sees
    // the risk); high-risk orders are held so the team confirms by phone instead.
    if (otpRequired && (!phone || !this.channels.isAnyChannelConfigured())) {
      otpRequired = false;
      if (assessment.level === 'high' && !hold) {
        hold = true;
        holdReason = `${LEVEL_LABEL.high} (score ${assessment.score}); a phone code could not be sent`;
      }
    }
    // Phase 2: levels set to "advance" pay part online after placing instead of waiting for a call (when any way to pay exists).
    let advance: CheckoutTrust['advance'] = null;
    if (codAllowed && !opts.byAdmin && needsAdvance(assessment.level, cfg)) {
      const amountPKR = advanceAmountPKR(orderValuePKR, cfg);
      const adv = this.advanceService();
      if (amountPKR > 0 && adv && (await adv.anyMethod(String(checkout.currency || 'PKR')).catch(() => false))) {
        advance = { amountPKR };
        // Paying online proves the order is real: no phone code on top, and no separate hold (the advance holds it).
        otpRequired = false;
        hold = false;
        holdReason = null;
      }
    }
    if (opts.byAdmin) hold = false;
    return { assessment, codAllowed, reason, otpRequired, phoneVerified: !!phoneVerified, phoneMasked: maskPhone(phone), hold, holdReason, advance, phone, city: address?.city ?? null, orderValuePKR };
  }

  /** Accounts that use this phone: verified on the account, or on a saved delivery address. */
  private async phoneAccounts(phone: string | null): Promise<number> {
    if (!phone) return 0;
    const [users, addrUsers] = await Promise.all([
      this.r.userModel.distinct('_id', { phoneE164: phone }).catch(() => []),
      this.r.addressModel.distinct('userId', { phoneNumber: { $in: phoneVariants(phone) } }).catch(() => []),
    ]);
    return new Set([...users.map(String), ...addrUsers.map(String)]).size;
  }

  /** Placement-time check (PaymentService): refuses a blocked / unconfirmed COD order. Returns what to record afterwards. */
  async enforceCod(userId: string, checkout: any, opts: { byAdmin?: boolean } = {}): Promise<CheckoutTrust | null> {
    const t = await this.assessCheckout(userId, checkout, opts).catch((err) => {
      // Never block a sale because the risk check itself failed; the order is simply not scored.
      this.logger.warn(`COD risk check failed: ${err?.message}`);
      return null;
    });
    if (!t || opts.byAdmin) return t;
    if (!t.codAllowed) throw new BadRequestException(t.reason ?? 'Cash on delivery is not available for this order. Please pay online.');
    // A guest (no-account) buyer cannot enter a phone code or pay an advance online: hold the order for the team to call instead.
    if (t.otpRequired || t.advance) {
      const guest: any = await this.r.userModel.findById(userId).select('isGuest').lean().catch(() => null);
      if (guest?.isGuest) return guestTrust(t);
    }
    if (t.otpRequired) {
      throw new ConflictException({ statusCode: 409, code: 'COD_OTP_REQUIRED', message: `Please confirm your phone ${t.phoneMasked ?? ''} with the code we send you, then place the order.`.replace('  ', ' '), phoneMasked: t.phoneMasked });
    }
    return t;
  }

  /** After a COD order is placed: stores the score on each order and, when needed, holds it for the team. */
  async recordOrders(orders: any[], t: CheckoutTrust | null | undefined) {
    if (!t) return;
    for (const o of orders ?? []) {
      if (o?.paymentType !== 'cash_on_delivery' && !(o.sellerOrders ?? []).some((so: any) => so.codAmount > 0)) continue;
      const trustRisk = {
        score: t.assessment.score, level: t.assessment.level, reasons: t.assessment.reasons, phoneVerified: t.phoneVerified, assessedAt: new Date(),
      };
      try {
        await this.r.orderModel.updateOne({ _id: o._id }, { $set: { trustRisk } });
        if (t.advance) {
          const adv = await (this.advanceService()?.create(o, t) ?? Promise.resolve(null)).catch((err: any) => {
            this.logger.error(`Advance not requested for order ${o._id}: ${err?.message}`);
            return null;
          });
          if (adv) continue;
        }
        // No advance could be requested (too small, nothing to collect): fall back to holding a high-risk order.
        if (!t.hold && !(t.advance && t.assessment.level === 'high')) continue;
        const held = await this.r.orderModel.updateOne(
          { _id: o._id, 'adminHold.onHold': { $ne: true } },
          { $set: { adminHold: {
            onHold: true, reason: `Trust & Safety: ${t.holdReason ?? LEVEL_LABEL[t.assessment.level]}`, sellerNote: 'Edudeen is confirming this order with the buyer. Please wait before packing it.',
            heldBy: 'system:trust', heldAt: new Date(), releasedBy: null, releasedAt: null,
          } } },
        );
        if (!held.modifiedCount) continue;
        const storeIds = [...new Set((o.sellerOrders ?? []).map((so: any) => String(so.storeId)))] as string[];
        const user: any = await this.r.userModel.findById(o.userId).select('name').lean().catch(() => null);
        const c = await this.caseModel.create({
          kind: 'order', orderId: String(o._id), orderNumber: String(o.orderNumber ?? ''), userId: String(o.userId), storeIds,
          buyerName: user?.name ?? o.shippingAddress?.recipientName ?? null, phone: t.phone, city: t.city,
          amount: o.totalAmount ?? 0, currency: o.currency ?? 'PKR', amountPKR: Math.round(await this.toPKR(o.totalAmount ?? 0, o.currency)),
          level: t.assessment.level, score: t.assessment.score, reasons: t.assessment.reasons,
        });
        void this.notifyTeam(`Order #${o.orderNumber} held for review`, `${LEVEL_LABEL[t.assessment.level]} cash-on-delivery order (${o.currency} ${o.totalAmount}): ${t.assessment.reasons.slice(0, 2).map((r) => r.text).join('; ') || (t.holdReason ?? LEVEL_LABEL[t.assessment.level])}.`, `/admin/trust?case=${c._id}`);
      } catch (err: any) {
        this.logger.warn(`Could not record trust result for order ${o?._id}: ${err?.message}`);
      }
    }
  }

  // ── phone code at checkout ────────────────────────────────────────────────

  private async ownCheckout(userId: string, checkoutId: string) {
    if (!isValidObjectId(checkoutId)) throw new NotFoundException('Checkout not found');
    const c: any = await this.r.checkoutModel.findOne({ _id: checkoutId, userId, isDelete: { $ne: true } }).select('addressId status').lean();
    if (!c) throw new NotFoundException('Checkout not found');
    if (c.status === 'completed') throw new BadRequestException('This order is already placed');
    return c;
  }

  async sendCodOtp(userId: string, checkoutId: string, lang?: string) {
    const c = await this.ownCheckout(userId, checkoutId);
    const address: any = c.addressId && isValidObjectId(String(c.addressId)) ? await this.r.addressModel.findById(c.addressId).select('phoneNumber').lean() : null;
    const phone = normalizeE164(address?.phoneNumber ?? '');
    if (!phone) throw new BadRequestException('Add a mobile number to your delivery address to confirm a cash-on-delivery order.');
    if (!this.channels.isAnyChannelConfigured()) throw new ServiceUnavailableException('Codes cannot be sent right now. Please pay online or try again later.');
    const now = Date.now();
    const rec: any = await this.otpModel.findOne({ checkoutId });
    if (rec?.lastSentAt && now - new Date(rec.lastSentAt).getTime() < RESEND_COOLDOWN_MS) {
      throw new HttpException({ statusCode: 429, message: 'Please wait a minute before asking for another code.' }, 429);
    }
    const sendsInHour = rec?.lastSentAt && now - new Date(rec.lastSentAt).getTime() < HOUR_MS ? rec.sends : 0;
    if (sendsInHour >= MAX_OTP_SENDS) throw new HttpException({ statusCode: 429, message: 'Too many codes. Please try again in an hour, or pay online.' }, 429);
    const code = generatePhoneOtp();
    await this.otpModel.updateOne(
      { checkoutId },
      { $set: { userId, phone, codeHash: hashPhoneOtp(phone, code), expiresAt: new Date(now + OTP_TTL_MS), attempts: 0, lastSentAt: new Date(now), verifiedAt: null, sends: sendsInHour + 1 } },
      { upsert: true },
    );
    const res = await this.channels.sendDirect({ to: phone, event: 'phone_otp', vars: { code }, lang: lang === 'ur' ? 'ur' : 'en' });
    if (!res.ok) {
      await this.otpModel.updateOne({ checkoutId }, { $set: { codeHash: null } });
      throw new ServiceUnavailableException('We could not send the code right now. Please try again shortly or pay online.');
    }
    return { success: true, data: { sentTo: maskPhone(phone), cooldownSeconds: RESEND_COOLDOWN_MS / 1000 } };
  }

  async verifyCodOtp(userId: string, checkoutId: string, otp: unknown) {
    await this.ownCheckout(userId, checkoutId);
    const code = String(otp ?? '').replace(/\D/g, '');
    if (code.length !== 6) throw new BadRequestException('Enter the 6-digit code');
    const rec: any = await this.otpModel.findOne({ checkoutId, userId });
    if (!rec?.codeHash || !rec.expiresAt || new Date(rec.expiresAt).getTime() < Date.now()) throw new BadRequestException('The code has expired. Ask for a new one.');
    if (rec.attempts >= MAX_VERIFY_ATTEMPTS) throw new BadRequestException('Too many wrong codes. Ask for a new one.');
    const a = Buffer.from(hashPhoneOtp(rec.phone, code));
    const b = Buffer.from(rec.codeHash);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      await this.otpModel.updateOne({ _id: rec._id }, { $inc: { attempts: 1 } });
      throw new BadRequestException('That code is not right.');
    }
    await this.otpModel.updateOne({ _id: rec._id }, { $set: { verifiedAt: new Date(), codeHash: null } });
    return { success: true, data: { verified: true } };
  }

  // ── delivery outcomes (learning) ──────────────────────────────────────────

  /**
   * Records a failed / refused / returned cash-on-delivery parcel against the buyer and their phone (once per package),
   * and blocks the buyer automatically after the configured number of refusals.
   */
  async recordDeliveryOutcome(orderId: string, sellerOrderId: string, kind: 'refused' | 'failed' | 'returned', source: string, note = '', at?: Date) {
    try {
      const order: any = await this.r.orderModel.findById(orderId).select('userId paymentType orderNumber currency shippingAddress sellerOrders._id sellerOrders.storeId sellerOrders.codAmount').lean();
      if (!order) return;
      const so = (order.sellerOrders ?? []).find((s: any) => String(s._id) === String(sellerOrderId));
      if (!so || (order.paymentType !== 'cash_on_delivery' && !(so.codAmount > 0))) return;
      const key = `${order._id}:${so._id}`;
      const phone = normalizeE164(order.shippingAddress?.phoneNumber ?? '');
      const amountPKR = Math.round(await this.toPKR(so.codAmount ?? 0, order.currency));
      const existing: any = await this.incidentModel.findOne({ key }).select('kind').lean();
      if (existing) {
        // A failed attempt that ends in a return is upgraded; nothing is counted twice.
        if (existing.kind === 'failed' && kind !== 'failed') await this.incidentModel.updateOne({ key }, { $set: { kind, source, note: str(note, 300), at: new Date() } });
      } else {
        await this.incidentModel.create({
          key, userId: String(order.userId), phone, orderId: String(order._id), orderNumber: String(order.orderNumber ?? ''), storeId: String(so.storeId),
          city: order.shippingAddress?.city ?? null, kind, source, note: str(note, 300), amountPKR, ...(at ? { at } : {}),
        }).catch((err: any) => { if (err?.code !== 11000) throw err; });
      }
      const cfg = await this.getSettings();
      if (kind !== 'failed' && cfg.autoBlockRefusals > 0) {
        const n = await this.incidentModel.countDocuments({ $or: [{ userId: String(order.userId) }, ...(phone ? [{ phone }] : [])], kind: { $in: ['refused', 'returned'] } });
        if (n >= cfg.autoBlockRefusals) {
          const res = await this.buyerModel.updateOne(
            { userId: String(order.userId), status: { $nin: ['trusted', 'blocked'] } },
            { $set: { status: 'blocked', auto: true, reason: `${n} cash-on-delivery parcels refused or returned`, by: 'system', byName: 'Automatic', at: new Date() } },
            { upsert: true },
          ).catch(() => null);
          if (res && (res.modifiedCount || res.upsertedCount)) {
            this.log('trust_buyer_auto_blocked', `Buyer blocked from cash on delivery after ${n} refused parcels`, null, { targetId: String(order.userId), targetType: 'user' });
          }
        }
      }
    } catch (err: any) {
      this.logger.warn(`Delivery outcome not recorded for ${orderId}: ${err?.message}`);
    }
  }

  /**
   * One-off import of refused / returned / failed cash-on-delivery parcels recorded before Trust & Safety existed:
   * the order console's delivery issues, courier tracking events and Edudeen rider jobs. Safe to run again (once per package).
   */
  async backfillIncidents(me: Me) {
    const before = await this.incidentModel.estimatedDocumentCount();
    let packages = 0;
    const found = new Map<string, { orderId: string; soId: string; kind: 'refused' | 'failed' | 'returned'; note: string; at: Date; source: string }>();
    const rank = { failed: 0, returned: 1, refused: 2 } as const;
    const keep = (orderId: string, soId: string, kind: 'refused' | 'failed' | 'returned', note: string, at: Date, source: string) => {
      const key = `${orderId}:${soId}`;
      const cur = found.get(key);
      if (!cur || rank[kind] > rank[cur.kind]) found.set(key, { orderId, soId, kind, note, at, source });
    };
    const cursor = this.r.orderModel.find({
      paymentType: 'cash_on_delivery',
      $or: [{ 'sellerOrders.deliveryIssues.0': { $exists: true } }, { 'sellerOrders.trackingEvents.status': { $in: ['failed', 'returned'] } }],
    }).select('_id sellerOrders._id sellerOrders.status sellerOrders.deliveryIssues sellerOrders.trackingEvents').lean().cursor();
    for await (const o of cursor as any) {
      for (const so of o.sellerOrders ?? []) {
        const delivered = ['delivered', 'completed'].includes(so.status);
        for (const d of so.deliveryIssues ?? []) {
          const text = `${d.reason ?? ''} ${d.note ?? ''}`.trim();
          if (d.kind === 'returned_to_sender') keep(String(o._id), String(so._id), /refus/i.test(text) ? 'refused' : 'returned', text, new Date(d.at), 'backfill:console');
          else if (d.kind === 'failed_attempt' && !delivered) keep(String(o._id), String(so._id), /refus/i.test(text) ? 'refused' : 'failed', text, new Date(d.at), 'backfill:console');
        }
        for (const e of so.trackingEvents ?? []) {
          if (e.status === 'returned') keep(String(o._id), String(so._id), 'returned', e.description ?? '', new Date(e.at), 'backfill:courier');
          else if (e.status === 'failed' && !delivered) keep(String(o._id), String(so._id), /refus/i.test(e.description ?? '') ? 'refused' : 'failed', e.description ?? '', new Date(e.at), 'backfill:courier');
        }
      }
    }
    const jobs: any = (this.caseModel.db as any).models?.DispatchJob;
    if (jobs) {
      const returned: any[] = await jobs.find({ riderStatus: 'returned' }).select('orderId sellerOrderId updatedAt').lean();
      for (const j of returned) keep(String(j.orderId), String(j.sellerOrderId), 'returned', 'Rider took the parcel back', new Date(j.updatedAt ?? Date.now()), 'backfill:rider');
    }
    for (const f of found.values()) {
      packages++;
      await this.recordDeliveryOutcome(f.orderId, f.soId, f.kind, f.source, f.note, f.at);
    }
    const added = (await this.incidentModel.estimatedDocumentCount()) - before;
    const blocked = await this.buyerModel.countDocuments({ status: 'blocked', auto: true });
    this.log('trust_backfill', `Imported ${added} past refused / returned / failed parcels (${packages} packages checked)`, me);
    return { packagesFound: packages, added, autoBlockedBuyers: blocked };
  }

  // ── review queue ──────────────────────────────────────────────────────────

  async listCases(q: { status?: string; kind?: string; page?: string; limit?: string; search?: string }) {
    const filter: any = {};
    if (['open', 'approved', 'rejected'].includes(String(q.status))) filter.status = q.status;
    if (['order', 'payout'].includes(String(q.kind))) filter.kind = q.kind;
    const s = str(q.search, 60);
    if (s) filter.$or = [{ orderNumber: { $regex: escapeRegex(s), $options: 'i' } }, { buyerName: { $regex: escapeRegex(s), $options: 'i' } }, { storeName: { $regex: escapeRegex(s), $options: 'i' } }, { phone: { $regex: escapeRegex(s.replace(/\D/g, '') || s) } }];
    const limit = Math.min(100, Math.max(1, Number(q.limit) || 25));
    const page = Math.max(1, Number(q.page) || 1);
    const [rows, total, counts] = await Promise.all([
      this.caseModel.find(filter).sort({ status: 1, createdAt: filter.status === 'open' ? 1 : -1 }).skip((page - 1) * limit).limit(limit).lean(),
      this.caseModel.countDocuments(filter),
      this.caseModel.aggregate([{ $match: { status: 'open' } }, { $group: { _id: '$kind', n: { $sum: 1 } } }]),
    ]);
    return { rows, total, page, limit, open: Object.fromEntries(counts.map((c: any) => [c._id, c.n])) };
  }

  async getCase(id: string) {
    if (!isValidObjectId(id)) throw new NotFoundException('Case not found');
    const c: any = await this.caseModel.findById(id).lean();
    if (!c) throw new NotFoundException('Case not found');
    let order: any = null;
    if (c.orderId) {
      order = await this.r.orderModel.findById(c.orderId)
        .select('orderNumber orderStatus paymentType totalAmount currency shippingAddress adminHold codConfirmations createdAt userId sellerOrders._id sellerOrders.storeId sellerOrders.status sellerOrders.codAmount sellerOrders.items.name sellerOrders.items.quantity')
        .lean();
    }
    const buyer = c.userId ? await this.buyerSummary(c.userId) : null;
    const advance = c.orderId ? await this.advanceService()?.adminGet(c.orderId).catch(() => null) ?? null : null;
    return { ...c, order, buyer, advance };
  }

  private async aoa(): Promise<any> {
    // Loaded lazily: the order console itself calls Trust & Safety, so a top-level import would be circular.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { AdminOrderActionsService } = require('../admin-orders/admin-order-actions.service');
    return this.moduleRef.get(AdminOrderActionsService, { strict: false });
  }

  async addNote(me: Me, id: string, body: any) {
    const c: any = await this.caseModel.findById(id);
    if (!c) throw new NotFoundException('Case not found');
    const text = str(body?.text, 500);
    const outcome = ['confirmed', 'no_answer', 'refused', 'wrong_number'].includes(body?.outcome) ? body.outcome : null;
    if (!text && !outcome) throw new BadRequestException('Write a note or choose what happened on the call');
    if (outcome && c.orderId) await (await this.aoa()).codConfirmation(c.orderId, { id: me.id }, { outcome, note: text });
    c.notes.push({ by: me.id, byName: me.name ?? 'Edudeen', text, outcome, at: new Date() });
    c.markModified('notes');
    await c.save();
    return this.getCase(id);
  }

  /** Approve: the order can ship (hold released) or the payout can be paid. */
  async approveCase(me: Me, id: string, body: any) {
    const c: any = await this.caseModel.findById(id);
    if (!c) throw new NotFoundException('Case not found');
    if (c.status !== 'open') throw new BadRequestException(`This case is already ${c.status}`);
    const note = str(body?.note, 300);
    if (c.kind === 'order' && c.orderId) {
      // Approving without the advance: the deadline must not cancel the order later.
      await this.advanceService()?.waiveIfOpen(c.orderId, me, note);
      const order: any = await this.r.orderModel.findById(c.orderId).select('adminHold').lean();
      if (order?.adminHold?.onHold) await (await this.aoa()).release(c.orderId, { id: me.id }, { note: note || 'Approved by Trust & Safety' });
    }
    c.status = 'approved'; c.decidedBy = me.id; c.decidedByName = me.name ?? null; c.decidedAt = new Date(); c.decisionNote = note;
    await c.save();
    if (body?.trustBuyer === true && c.userId) await this.setBuyerStatus(me, c.userId, { status: 'trusted', reason: note || 'Confirmed by Trust & Safety' });
    this.log('trust_case_approved', c.kind === 'order' ? `Order #${c.orderNumber} approved after review` : 'Payout cleared after review', me, { targetId: String(c._id), targetType: 'trust_case' });
    return this.getCase(id);
  }

  /** Reject: the order is cancelled (optionally the buyer blocked); a payout stays blocked until someone rejects it in Finance. */
  async rejectCase(me: Me, id: string, body: any) {
    const c: any = await this.caseModel.findById(id);
    if (!c) throw new NotFoundException('Case not found');
    if (c.status !== 'open') throw new BadRequestException(`This case is already ${c.status}`);
    const note = str(body?.note, 300) || 'Could not be confirmed with the buyer';
    if (c.kind === 'order' && c.orderId) {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { OrdersService } = require('../orders/orders.service');
      const orders: any = this.moduleRef.get(OrdersService, { strict: false });
      const order: any = await this.r.orderModel.findById(c.orderId).select('orderStatus').lean();
      if (order && order.orderStatus !== 'cancelled') await orders.cancelOrder(me.id, c.orderId, { reason: `Trust & Safety: ${note}` }, { role: 'admin' });
    }
    c.status = 'rejected'; c.decidedBy = me.id; c.decidedByName = me.name ?? null; c.decidedAt = new Date(); c.decisionNote = note;
    await c.save();
    if (body?.blockBuyer === true && c.userId) await this.setBuyerStatus(me, c.userId, { status: 'blocked', reason: note });
    if (body?.blockPhone === true && c.phone) await this.addBlock(me, { kind: 'phone', value: c.phone, reason: note }).catch(() => undefined);
    this.log('trust_case_rejected', c.kind === 'order' ? `Order #${c.orderNumber} cancelled after review` : 'Payout kept blocked after review', me, { targetId: String(c._id), targetType: 'trust_case' });
    return this.getCase(id);
  }

  // ── buyers ────────────────────────────────────────────────────────────────

  async searchBuyers(q: string) {
    const s = str(q, 80);
    if (s.length < 2) return [];
    const phone = normalizeE164(s);
    const or: any[] = [{ email: { $regex: escapeRegex(s), $options: 'i' } }, { name: { $regex: escapeRegex(s), $options: 'i' } }];
    if (phone) or.push({ phoneE164: phone });
    let ids: string[] = [];
    if (phone) ids = (await this.r.addressModel.distinct('userId', { phoneNumber: { $in: phoneVariants(phone) } }).catch(() => [])).map(String);
    if (isValidObjectId(s)) ids.push(s);
    if (ids.length) or.push({ _id: { $in: ids.filter((i) => isValidObjectId(i)) } });
    const users: any[] = await this.r.userModel.find({ $or: or }).select('name email phoneE164 phoneVerified createdAt').limit(20).lean();
    const statuses: any[] = await this.buyerModel.find({ userId: { $in: users.map((u) => String(u._id)) } }).select('userId status').lean();
    const st = new Map(statuses.map((b) => [b.userId, b.status]));
    return users.map((u) => ({ _id: String(u._id), name: u.name, email: u.email, phone: u.phoneE164 ?? null, phoneVerified: !!u.phoneVerified, createdAt: u.createdAt, status: st.get(String(u._id)) ?? 'none' }));
  }

  private async buyerSummary(userId: string) {
    const [user, record, incidents, codOrders, deliveredCod]: any[] = await Promise.all([
      this.r.userModel.findById(userId).select('name email phoneE164 phoneVerified createdAt').lean().catch(() => null),
      this.buyerModel.findOne({ userId }).lean(),
      this.incidentModel.find({ userId }).sort({ at: -1 }).limit(30).lean(),
      this.r.orderModel.countDocuments({ userId, paymentType: 'cash_on_delivery' }),
      this.r.orderModel.countDocuments({ userId, paymentType: 'cash_on_delivery', 'sellerOrders.status': { $in: ['delivered', 'completed'] } }),
    ]);
    if (!user) return null;
    return {
      _id: String(user._id), name: user.name, email: user.email, phone: user.phoneE164 ?? null, phoneVerified: !!user.phoneVerified, createdAt: user.createdAt,
      status: record?.status ?? 'none', statusReason: record?.reason ?? '', statusAuto: !!record?.auto, statusBy: record?.byName ?? null, statusAt: record?.at ?? null,
      codOrders, deliveredCod, refused: incidents.filter((i: any) => i.kind !== 'failed').length, incidents,
    };
  }

  async buyerProfile(userId: string) {
    if (!isValidObjectId(userId)) throw new NotFoundException('Buyer not found');
    const summary = await this.buyerSummary(userId);
    if (!summary) throw new NotFoundException('Buyer not found');
    const orders: any[] = await this.r.orderModel.find({ userId }).sort({ createdAt: -1 }).limit(20)
      .select('orderNumber orderStatus paymentType totalAmount currency createdAt trustRisk adminHold shippingAddress.city').lean();
    return { ...summary, orders };
  }

  async setBuyerStatus(me: Me, userId: string, body: any) {
    if (!isValidObjectId(userId)) throw new NotFoundException('Buyer not found');
    const status = ['none', 'trusted', 'blocked'].includes(body?.status) ? body.status : null;
    if (!status) throw new BadRequestException('Choose trusted, blocked or normal');
    const reason = str(body?.reason, 300);
    if (status === 'blocked' && !reason) throw new BadRequestException('Say why the buyer is blocked');
    await this.buyerModel.updateOne({ userId }, { $set: { status, reason, auto: false, by: me.id, byName: me.name ?? null, at: new Date() } }, { upsert: true });
    this.log(`trust_buyer_${status === 'none' ? 'reset' : status}`, `Buyer ${status === 'none' ? 'set back to normal' : `marked ${status}`}${reason ? `: ${reason}` : ''}`, me, { targetId: userId, targetType: 'user' });
    return this.buyerProfile(userId);
  }

  // ── blocklist ─────────────────────────────────────────────────────────────

  async listBlocks(q: { kind?: string; search?: string }) {
    const filter: any = {};
    if ((BLOCK_KINDS as readonly string[]).includes(String(q.kind))) filter.kind = q.kind;
    const s = str(q.search, 80);
    if (s) filter.$or = [{ display: { $regex: escapeRegex(s), $options: 'i' } }, { reason: { $regex: escapeRegex(s), $options: 'i' } }];
    return this.blockModel.find(filter).sort({ createdAt: -1 }).limit(300).lean();
  }

  async addBlock(me: Me, body: any) {
    const kind = String(body?.kind) as BlockKind;
    if (!(BLOCK_KINDS as readonly string[]).includes(kind)) throw new BadRequestException('Choose phone, email or address');
    const key = blockKey(kind, body?.value);
    if (!key) throw new BadRequestException(kind === 'phone' ? 'Enter a valid mobile number' : kind === 'email' ? 'Enter a valid email address' : 'Enter the full address (house, street, area, city)');
    const display = str(body?.value, 200);
    try {
      const doc = await this.blockModel.create({ kind, key, display, reason: str(body?.reason, 300), addedBy: me.id, addedByName: me.name ?? null });
      this.log('trust_block_added', `${kind} added to the blocklist`, me, { targetId: String(doc._id), targetType: 'trust_block' });
      return doc;
    } catch (err: any) {
      if (err?.code === 11000) throw new ConflictException('This is already on the blocklist');
      throw err;
    }
  }

  async removeBlock(me: Me, id: string) {
    if (!isValidObjectId(id)) throw new NotFoundException('Not found');
    const doc: any = await this.blockModel.findByIdAndDelete(id).lean();
    if (!doc) throw new NotFoundException('Not found');
    this.log('trust_block_removed', `${doc.kind} removed from the blocklist`, me, { targetId: id, targetType: 'trust_block' });
    return { removed: true };
  }

  // ── seller rules ──────────────────────────────────────────────────────────

  async getStoreRules(sellerId: string, storeId: string) {
    const s: any = await this.ownStore(sellerId, storeId);
    return { ...normaliseStoreRules(s.codRules ?? {}), codEnabled: s.codEnabled !== false };
  }

  async setStoreRules(sellerId: string, storeId: string, body: any) {
    await this.ownStore(sellerId, storeId);
    const rules = normaliseStoreRules(body);
    await this.r.storeModel.updateOne({ _id: storeId }, { $set: { codRules: rules } });
    void this.activity.log({ storeId, category: 'store', action: 'cod_rules_updated', description: 'Cash-on-delivery rules changed', actorId: sellerId, actorRole: 'seller' } as any).catch(() => undefined);
    return this.getStoreRules(sellerId, storeId);
  }

  private async ownStore(sellerId: string, storeId: string) {
    if (!isValidObjectId(storeId)) throw new BadRequestException('Invalid store');
    const s: any = await this.r.storeModel.findOne({ _id: storeId, sellerId, isDelete: { $ne: true } }).select('codRules codEnabled').lean();
    if (!s) throw new ForbiddenException('Store not found');
    return s;
  }

  // ── payouts ───────────────────────────────────────────────────────────────

  private async payoutSignals(storeId: string, payout: any) {
    const since = new Date(Date.now() - 30 * DAY);
    const [method, store, stats]: any[] = await Promise.all([
      payout?.payoutMethodId && isValidObjectId(String(payout.payoutMethodId))
        ? this.r.payoutMethodModel.findById(payout.payoutMethodId).select('bankName accountLast4 accountHolder createdAt destinationChangedAt').lean()
        : null,
      this.r.storeModel.findById(storeId).select('name sellerId').lean(),
      this.r.orderModel.aggregate([
        { $match: { 'sellerOrders.storeId': storeId, createdAt: { $gte: since } } },
        { $unwind: '$sellerOrders' },
        { $match: { 'sellerOrders.storeId': storeId } },
        { $group: { _id: null, orders: { $sum: 1 }, refunded: { $sum: { $cond: [{ $eq: ['$sellerOrders.status', 'refunded'] }, 1, 0] } }, cancelled: { $sum: { $cond: [{ $eq: ['$sellerOrders.status', 'cancelled'] }, 1, 0] } } } },
      ]),
    ]);
    const changedAt = method ? new Date(method.destinationChangedAt ?? method.createdAt) : null;
    let shared = 0;
    if (method?.accountLast4 && method?.bankName) {
      const same: any[] = await this.r.payoutMethodModel.find({
        _id: { $ne: method._id }, storeId: { $ne: storeId }, accountLast4: method.accountLast4,
        bankName: { $regex: `^${escapeRegex(String(method.bankName).trim())}$`, $options: 'i' },
        ...(method.accountHolder ? { accountHolder: { $regex: `^${escapeRegex(String(method.accountHolder).trim())}$`, $options: 'i' } } : {}),
      }).select('storeId').lean();
      shared = new Set(same.map((m) => String(m.storeId))).size;
    }
    let selfOrders = 0;
    const seller: any = store?.sellerId ? await this.r.sellerModel.findById(store.sellerId).select('phone phoneE164').lean().catch(() => null) : null;
    const sellerPhone = seller?.phoneE164 ?? normalizeE164(seller?.phone ?? '');
    if (sellerPhone) {
      selfOrders = await this.r.orderModel.countDocuments({ 'sellerOrders.storeId': storeId, createdAt: { $gte: since }, 'shippingAddress.phoneNumber': { $in: phoneVariants(sellerPhone) } });
    }
    const s = stats[0] ?? { orders: 0, refunded: 0, cancelled: 0 };
    return {
      storeName: store?.name ?? null,
      signals: { bankChangedDaysAgo: changedAt ? (Date.now() - changedAt.getTime()) / DAY : null, orders30: s.orders, refunded30: s.refunded, cancelled30: s.cancelled, bankSharedWithStores: shared, selfOrders30: selfOrders },
    };
  }

  /**
   * Called before a payout is marked paid. Flags open a review case and stop the payout until Trust & Safety clears it.
   * Returns null when the payout may go ahead.
   */
  async payoutCheck(payoutId: string): Promise<string | null> {
    const cfg = await this.getSettings();
    if (!cfg.enabled) return null;
    const payout: any = await this.r.payoutModel.findById(payoutId).select('storeId sellerId amount currency payoutMethodId').lean();
    if (!payout) return null;
    const existing: any = await this.caseModel.findOne({ kind: 'payout', payoutId: String(payoutId) }).sort({ createdAt: -1 }).lean();
    if (existing?.status === 'approved') return null;
    const { storeName, signals } = await this.payoutSignals(String(payout.storeId), payout);
    const flags = payoutFlags(signals, cfg);
    if (!flags.length) return null;
    const msg = `This payout needs a Trust & Safety check first: ${flags.map((f) => f.text).join('; ')}. Open Trust & Safety → Review queue to clear it.`;
    if (existing?.status === 'rejected') return `Trust & Safety kept this payout blocked${existing.decisionNote ? `: ${existing.decisionNote}` : ''}. Reject it in Finance to return the money to the seller's balance.`;
    if (!existing) {
      const c = await this.caseModel.create({
        kind: 'payout', payoutId: String(payoutId), storeIds: [String(payout.storeId)], storeName, amount: payout.amount, currency: payout.currency ?? 'USD',
        amountPKR: Math.round(await this.toPKR(payout.amount, payout.currency)), level: 'high', score: 0, reasons: flags,
      });
      void this.notifyTeam(`Payout held: ${storeName ?? 'a store'}`, `${payout.currency} ${payout.amount}: ${flags.map((f) => f.text).join('; ')}.`, `/admin/trust?case=${c._id}`);
    } else if (JSON.stringify(existing.reasons) !== JSON.stringify(flags)) {
      await this.caseModel.updateOne({ _id: existing._id }, { $set: { reasons: flags } });
    }
    return msg;
  }

  // ── two-person approvals ──────────────────────────────────────────────────

  /**
   * Trust & Safety's own approval rule for a sensitive money route (staff/approvals.ts keys): every payout, and
   * refunds whose amount can reach the PKR limit. Unknown amounts are held. ownersToo = owners need a second person as well.
   */
  async approvalRule(key: string, path: string): Promise<{ enforce: boolean; ownersToo: boolean; reason: string }> {
    const cfg = await this.getSettings();
    const ownersToo = cfg.approvals.ownersToo;
    if (['payout', 'payout_retry', 'manual_payout'].includes(key)) {
      return { enforce: cfg.approvals.payoutAll, ownersToo, reason: 'Every payout needs a second person' };
    }
    if (key !== 'refund' && key !== 'admin_order_refund') return { enforce: false, ownersToo: false, reason: '' };
    const limit = cfg.approvals.refundMinPKR;
    const reason = `Refunds from PKR ${limit.toLocaleString('en-US')} need a second person`;
    if (!limit) return { enforce: true, ownersToo, reason };
    const id = path.match(/\/([a-f0-9]{24})(?:\/|$)/i)?.[1];
    if (!id) return { enforce: true, ownersToo, reason };
    try {
      let orderId = id;
      let sellerOrderId: string | null = null;
      if (key === 'refund') {
        const rrModel: any = (this.caseModel.db as any).models?.RefundRequest;
        const rr: any = rrModel ? await rrModel.findById(id).select('orderId sellerOrderId').lean() : null;
        if (!rr) return { enforce: true, ownersToo, reason };
        orderId = rr.orderId; sellerOrderId = rr.sellerOrderId;
      }
      const order: any = await this.r.orderModel.findById(orderId).select('currency totalAmount sellerOrders._id sellerOrders.subtotal sellerOrders.shippingFee').lean();
      if (!order) return { enforce: true, ownersToo, reason };
      // The most this refund can be: the package (items + shipping) or, from the console, the whole order.
      const so = sellerOrderId ? (order.sellerOrders ?? []).find((x: any) => String(x._id) === String(sellerOrderId)) : null;
      const bound = so ? (so.subtotal ?? 0) + (so.shippingFee ?? 0) : order.totalAmount ?? 0;
      const pkr = await this.toPKR(bound, order.currency);
      if (!pkr && bound) return { enforce: true, ownersToo, reason };
      return { enforce: pkr >= limit, ownersToo, reason };
    } catch {
      return { enforce: true, ownersToo, reason };
    }
  }

  // ── dashboard ─────────────────────────────────────────────────────────────

  async dashboard(daysRaw?: string) {
    const days = Math.min(365, Math.max(7, Number(daysRaw) || 30));
    const since = new Date(Date.now() - days * DAY);
    const codMatch = { paymentType: 'cash_on_delivery', createdAt: { $gte: since }, isDelete: { $ne: true } };
    const [codPackages, incidents, byCity, byStore, held, decided, levels, blocked, open] = await Promise.all([
      this.r.orderModel.aggregate([{ $match: codMatch }, { $unwind: '$sellerOrders' }, { $group: { _id: '$sellerOrders.status', n: { $sum: 1 } } }]),
      this.incidentModel.aggregate([{ $match: { at: { $gte: since } } }, { $group: { _id: '$kind', n: { $sum: 1 }, pkr: { $sum: '$amountPKR' } } }]),
      this.incidentModel.aggregate([{ $match: { at: { $gte: since }, kind: { $ne: 'failed' } } }, { $group: { _id: { $ifNull: ['$city', 'Unknown'] }, n: { $sum: 1 } } }, { $sort: { n: -1 } }, { $limit: 10 }]),
      this.incidentModel.aggregate([{ $match: { at: { $gte: since }, kind: { $ne: 'failed' } } }, { $group: { _id: '$storeId', n: { $sum: 1 } } }, { $sort: { n: -1 } }, { $limit: 10 }]),
      this.caseModel.countDocuments({ kind: 'order', createdAt: { $gte: since } }),
      this.caseModel.aggregate([{ $match: { kind: 'order', createdAt: { $gte: since } } }, { $group: { _id: '$status', n: { $sum: 1 }, pkr: { $sum: '$amountPKR' } } }]),
      this.r.orderModel.aggregate([{ $match: { ...codMatch, trustRisk: { $ne: null } } }, { $group: { _id: '$trustRisk.level', n: { $sum: 1 } } }]),
      this.buyerModel.countDocuments({ status: 'blocked' }),
      this.caseModel.aggregate([{ $match: { status: 'open' } }, { $group: { _id: '$kind', n: { $sum: 1 } } }]),
    ]);
    const pk = Object.fromEntries(codPackages.map((r: any) => [r._id, r.n]));
    const inc = Object.fromEntries(incidents.map((r: any) => [r._id, r]));
    const refusedReturned = (inc.refused?.n ?? 0) + (inc.returned?.n ?? 0);
    const deliveredPk = (pk.delivered ?? 0) + (pk.completed ?? 0);
    const storeNames: any[] = await this.r.storeModel.find({ _id: { $in: byStore.map((s: any) => s._id).filter((id: any) => isValidObjectId(String(id))) } }).select('name').lean();
    const nameBy = new Map(storeNames.map((s) => [String(s._id), s.name]));
    const dec = Object.fromEntries(decided.map((r: any) => [r._id, r]));
    return {
      days,
      codPackages: Object.values(pk).reduce((a: number, b: any) => a + b, 0),
      delivered: deliveredPk,
      refused: refusedReturned,
      failedAttempts: inc.failed?.n ?? 0,
      refusedValuePKR: (inc.refused?.pkr ?? 0) + (inc.returned?.pkr ?? 0),
      refusalRate: deliveredPk + refusedReturned ? refusedReturned / (deliveredPk + refusedReturned) : null,
      levels: Object.fromEntries(levels.map((l: any) => [l._id, l.n])),
      held,
      heldApproved: dec.approved?.n ?? 0,
      heldCancelled: dec.rejected?.n ?? 0,
      cancelledValuePKR: dec.rejected?.pkr ?? 0,
      blockedBuyers: blocked,
      blocklist: await this.blockModel.estimatedDocumentCount(),
      open: Object.fromEntries(open.map((o: any) => [o._id, o.n])),
      byCity: byCity.map((c: any) => ({ city: c._id, refused: c.n })),
      byStore: byStore.map((s: any) => ({ storeId: s._id, name: nameBy.get(String(s._id)) ?? 'Store', refused: s.n })),
    };
  }

  // ── reminders ─────────────────────────────────────────────────────────────

  @Cron('17 * * * *')
  async reminderCron() {
    const run = async () => {
      const cfg = await this.getSettings();
      if (!cfg.enabled || !cfg.holdReminderHours) return;
      const before = new Date(Date.now() - cfg.holdReminderHours * 3600_000);
      const stale: any[] = await this.caseModel.find({ status: 'open', createdAt: { $lte: before }, remindedAt: null }).limit(50).lean();
      if (!stale.length) return;
      await this.caseModel.updateMany({ _id: { $in: stale.map((s) => s._id) } }, { $set: { remindedAt: new Date() } });
      await this.notifyTeam(`${stale.length} Trust & Safety case(s) still waiting`, `Held for more than ${cfg.holdReminderHours} hours: ${stale.slice(0, 5).map((s) => (s.kind === 'order' ? `order #${s.orderNumber}` : `payout for ${s.storeName ?? 'a store'}`)).join(', ')}${stale.length > 5 ? '…' : ''}. Buyers and sellers are waiting.`, '/admin/trust');
    };
    try {
      if (this.redis) await this.redis.withLock('cron-lock:trust-reminders', 20 * 60_000, run);
      else await run();
    } catch (err: any) {
      this.logger.warn(`Trust reminder failed: ${err?.message}`);
    }
  }

  // ── team notifications ────────────────────────────────────────────────────

  private async teamRecipients(): Promise<string[]> {
    const admins: any[] = await this.r.adminModel
      .find({ isDelete: { $ne: true }, status: { $ne: 'suspended' } })
      .select('isStaff staffStatus staffRoleId permissionsAdd permissionsRemove').lean();
    const roleIds = [...new Set(admins.map((a) => a.staffRoleId).filter(Boolean))];
    const roles: any[] = roleIds.length ? await this.roles.find({ _id: { $in: roleIds } }).select('permissions').lean() : [];
    const rolePerms = new Map(roles.map((r) => [String(r._id), r.permissions ?? []]));
    return admins
      .filter((a) => !a.isStaff || ((!a.staffStatus || a.staffStatus === 'active')
        && effectivePermissions(rolePerms.get(String(a.staffRoleId)) ?? [], a.permissionsAdd, a.permissionsRemove).includes('trust.manage')))
      .map((a) => String(a._id));
  }

  /** Loaded lazily: TrustAdvanceService depends on this service. */
  private advanceService(): any {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { TrustAdvanceService } = require('./trust-advance.service');
    try { return this.moduleRef.get(TrustAdvanceService, { strict: false }) ?? null; } catch { return null; }
  }

  async notifyTeam(title: string, body: string, link: string) {
    try {
      for (const id of await this.teamRecipients()) {
        await this.notifications.notify({
          recipientId: id, recipientRole: 'admin', type: NOTIFICATION_TYPES.TRUST_ALERT, title, body,
          email: { subject: title, html: `<p>${escapeHtml(body)}</p><p><a href="${WEB()}${link}">Open Trust &amp; Safety</a></p>` },
          data: { type: 'trust_alert', link, tag: `trust-${link}` },
        });
      }
    } catch (err: any) {
      this.logger.warn(`Trust notification failed: ${err?.message}`);
    }
  }
}
