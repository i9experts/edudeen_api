/* eslint-disable prettier/prettier */
import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, Optional, ServiceUnavailableException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ModuleRef } from '@nestjs/core';
import { Cron } from '@nestjs/schedule';
import { OnEvent } from '@nestjs/event-emitter';
import { Model, isValidObjectId } from 'mongoose';
import { DatabaseService } from '../database/databaseservice';
import { ExchangeRateService } from '../exchange-rate/exchange-rate.service';
import { NotificationsService } from '../notifications/notifications.service';
import { NOTIFICATION_TYPES } from '../notifications/notification.types';
import { escapeHtml } from '../notifications/templates/notification-email.template';
import { ActivityLogService } from '../activity-log/activity-log.service';
import { PaymentGatewayService } from '../stripe-billing/payment-gateway/payment-gateway.service';
import { AdminConfigService } from '../admin-config/admin-config.service';
import { UploadService } from '../upload/upload.service';
import { RedisService } from '../redis/redis.service';
import { sniffKind } from '../common/file-signature.util';
import { configuredHostedProviderIds, getHostedProvider } from '../payment/providers/hosted-providers.registry';
import { CARD_UNAVAILABLE_MESSAGE, isStripeCheckoutEnabled } from '../payment/stripe-checkout.flag';
import type { VerifiedCallback } from '../payment/providers/payment-provider.types';
import { codDueFor } from '../dispatch/rider.util';
import { TrustAdvance, TrustCase } from './trust.schemas';
import { TrustService, type CheckoutTrust, type Me } from './trust.service';
import { advanceAmountPKR, allocateAdvance } from './trust.util';

const WEB = () => (process.env.WEB_APP_URL || 'https://www.edudeen.com').replace(/\/+$/, '');
const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const HOLD_BY = 'system:trust-advance';
const OPEN = ['requested', 'proof_submitted'];

export interface AdvanceMethods { card: boolean; hosted: string[]; bank: boolean }

/**
 * Trust & Safety phase 2: risky cash-on-delivery orders pay an advance online before they are released. The order total
 * never changes; each package records the advance paid on it (SellerOrder.advancePaid) and the rider / courier collect the rest.
 * Books: received → Dr bank or Stripe clearing / Cr Customer advances (2050); settled → Dr 2050 / Cr COD receivable (Edudeen
 * collects) or the seller is credited (seller collects); refunded → Dr 2050 / Cr bank or Stripe; kept on a refused parcel →
 * Dr 2050 / Cr Shipping income (Edudeen ships) or credited to the seller (seller ships).
 */
@Injectable()
export class TrustAdvanceService {
  private readonly logger = new Logger('TrustAdvance');

  constructor(
    @InjectModel(TrustAdvance.name) private readonly advanceModel: Model<TrustAdvance>,
    @InjectModel(TrustCase.name) private readonly caseModel: Model<TrustCase>,
    private readonly trust: TrustService,
    private readonly db: DatabaseService,
    private readonly fx: ExchangeRateService,
    private readonly notifications: NotificationsService,
    private readonly activity: ActivityLogService,
    private readonly moduleRef: ModuleRef,
    @Optional() private readonly gateway?: PaymentGatewayService,
    @Optional() private readonly adminConfig?: AdminConfigService,
    @Optional() private readonly uploads?: UploadService,
    @Optional() private readonly redis?: RedisService,
  ) {}

  private get r() { return this.db.repositories; }

  // Loaded lazily: these modules call Trust & Safety themselves, so top-level imports would be circular.
  private lazy(path: string, name: string): any {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require(path);
    return this.moduleRef.get(mod[name], { strict: false });
  }
  private get accounting(): any { return this.lazy('../accounting/accounting.service', 'AccountingService'); }
  private get finance(): any { return this.lazy('../finance/finance.service', 'FinanceService'); }
  private get orderActions(): any { return this.lazy('../admin-orders/admin-order-actions.service', 'AdminOrderActionsService'); }
  private get orders(): any { return this.lazy('../orders/orders.service', 'OrdersService'); }
  private get deliveryOffer(): any { return this.lazy('../delivery-offer/delivery-offer.service', 'DeliveryOfferService'); }

  private async toPKR(amount: number, currency: string | null | undefined): Promise<number> {
    const c = String(currency || 'PKR').toUpperCase();
    if (!amount) return 0;
    if (c === 'PKR') return Math.round(amount);
    try { return Math.round(await this.fx.convert(amount, c, 'PKR')); } catch { return 0; }
  }
  private async fromPKR(amountPKR: number, currency: string): Promise<number> {
    const c = String(currency || 'PKR').toUpperCase();
    if (c === 'PKR') return Math.round(amountPKR);
    return Math.round((await this.fx.convert(amountPKR, 'PKR', c)) * 100) / 100;
  }

  // ── what can be offered ──────────────────────────────────────────────────

  async methods(currency = 'PKR'): Promise<AdvanceMethods> {
    const bank = !!(await this.adminConfig?.getPlatformTransferDetails().catch(() => null));
    // Card (Stripe Checkout) is offered only while STRIPE_CHECKOUT_ENABLED=true; JazzCash/Easypaisa follow their own config flags.
    return { card: isStripeCheckoutEnabled() && !!this.gateway?.stripeClient, hosted: configuredHostedProviderIds(currency) as string[], bank };
  }
  async anyMethod(currency = 'PKR'): Promise<boolean> {
    const m = await this.methods(currency);
    return m.card || m.bank || m.hosted.length > 0;
  }

  /** Checkout preview: the advance this cart would ask for (null when none is needed or nothing can take it). */
  async quote(t: CheckoutTrust | null, currency: string): Promise<{ amount: number; currency: string; payWithinHours: number } | null> {
    if (!t?.advance) return null;
    const cfg = await this.trust.getSettings();
    return { amount: await this.fromPKR(t.advance.amountPKR, currency), currency, payWithinHours: cfg.advance.payWithinHours };
  }

  // ── creation (when the order is placed) ──────────────────────────────────

  async create(order: any, t: CheckoutTrust): Promise<any | null> {
    const cfg = await this.trust.getSettings();
    const totalPKR = await this.toPKR(order.totalAmount ?? 0, order.currency);
    const amountPKR = advanceAmountPKR(totalPKR, cfg);
    if (!(amountPKR > 0)) return null;
    const currency = String(order.currency || 'PKR').toUpperCase();
    const amount = await this.fromPKR(amountPKR, currency);
    const pkgs = (order.sellerOrders ?? []).filter((so: any) => codDueFor(order, so) > 0);
    if (!pkgs.length) return null;
    const split = allocateAdvance(amount, pkgs.map((so: any) => ({ key: String(so._id), due: codDueFor(order, so) })));
    const dueBy = new Date(Date.now() + cfg.advance.payWithinHours * 3600_000);
    const adv = await this.advanceModel.create({
      orderId: String(order._id), orderNumber: String(order.orderNumber ?? ''), userId: String(order.userId), currency, amount, amountPKR,
      orderTotal: order.totalAmount ?? 0, dueBy,
      packages: pkgs.map((so: any, i: number) => ({
        sellerOrderId: String(so._id), storeId: String(so.storeId), sellerId: String(so.sellerId), amount: split[i].amount,
        codCollector: so.codCollector ?? 'seller', outcome: null, outcomeAt: null,
      })),
      history: [{ at: new Date(), by: 'system', text: `Advance of ${currency} ${amount} requested (${t.assessment.level} risk, score ${t.assessment.score})` }],
    });
    await this.r.orderModel.updateOne({ _id: order._id }, { $set: {
      codAdvance: { advanceId: String(adv._id), status: 'requested', amount, currency, dueBy, paidAt: null },
    } });
    await this.r.orderModel.updateOne(
      { _id: order._id, 'adminHold.onHold': { $ne: true } },
      { $set: { adminHold: {
        onHold: true, reason: `Trust & Safety: waiting for the buyer's advance of ${currency} ${amount}`,
        sellerNote: "Waiting for the buyer's advance payment. Don't pack this order yet; you'll be told when it is paid.",
        heldBy: HOLD_BY, heldAt: new Date(), releasedBy: null, releasedAt: null,
      } } },
    );
    const user: any = await this.r.userModel.findById(order.userId).select('name').lean().catch(() => null);
    await this.caseModel.create({
      kind: 'order', orderId: String(order._id), orderNumber: String(order.orderNumber ?? ''), userId: String(order.userId),
      storeIds: [...new Set<string>((order.sellerOrders ?? []).map((so: any) => String(so.storeId)))], buyerName: user?.name ?? order.shippingAddress?.recipientName ?? null,
      phone: t.phone, city: t.city, amount: order.totalAmount ?? 0, currency, amountPKR: totalPKR,
      level: t.assessment.level, score: t.assessment.score, reasons: t.assessment.reasons, waitingFor: 'advance',
    });
    await this.tellBuyer(order, adv, 'requested');
    return adv;
  }

  /**
   * Free delivery offer: the buyer chose to pay `percent`% online first. Asks for it like a risk advance (same pay
   * page, same rails) but an unpaid one does not cancel the order: the delivery fee is charged instead. When a risk
   * advance is already open on the order it is raised to the larger amount (and keeps its stricter rule).
   */
  async createOfferAdvance(order: any, percent: number, payWithinHours: number): Promise<any> {
    const currency = String(order.currency || 'PKR').toUpperCase();
    const pkgs = (order.sellerOrders ?? []).filter((so: any) => codDueFor(order, so) > 0);
    if (!pkgs.length) return null;
    const totalDue = pkgs.reduce((s: number, so: any) => s + codDueFor(order, so), 0);
    const amount = currency === 'PKR' ? Math.round(totalDue * percent / 100) : Math.round(totalDue * percent) / 100;
    if (!(amount > 0)) return null;
    const amountPKR = await this.toPKR(amount, currency);
    const split = allocateAdvance(amount, pkgs.map((so: any) => ({ key: String(so._id), due: codDueFor(order, so) })));
    const packages = pkgs.map((so: any, i: number) => ({
      sellerOrderId: String(so._id), storeId: String(so.storeId), sellerId: String(so.sellerId), amount: split[i].amount,
      codCollector: so.codCollector ?? 'seller', outcome: null, outcomeAt: null,
    }));
    const existing: any = await this.advanceModel.findOne({ orderId: String(order._id) }).lean();
    if (existing) {
      if (!OPEN.includes(existing.status) || existing.amount >= amount) return existing;
      const adv = await this.advanceModel.findOneAndUpdate({ _id: existing._id, status: { $in: OPEN } }, {
        $set: { amount, amountPKR, packages },
        $push: { history: { at: new Date(), by: 'system', text: `Raised to ${currency} ${amount} (${percent}% for free delivery)` } },
      }, { new: true }).lean();
      if (adv) await this.r.orderModel.updateOne({ _id: order._id }, { $set: { 'codAdvance.amount': amount } });
      return adv ?? existing;
    }
    const dueBy = new Date(Date.now() + payWithinHours * 3600_000);
    const adv = await this.advanceModel.create({
      orderId: String(order._id), orderNumber: String(order.orderNumber ?? ''), userId: String(order.userId), currency, amount, amountPKR,
      orderTotal: order.totalAmount ?? 0, dueBy, packages, purpose: 'delivery_offer',
      history: [{ at: new Date(), by: 'system', text: `${percent}% advance of ${currency} ${amount} for free delivery` }],
    });
    await this.r.orderModel.updateOne({ _id: order._id }, { $set: {
      codAdvance: { advanceId: String(adv._id), status: 'requested', amount, currency, dueBy, paidAt: null, purpose: 'delivery_offer' },
    } });
    await this.r.orderModel.updateOne(
      { _id: order._id, 'adminHold.onHold': { $ne: true } },
      { $set: { adminHold: {
        onHold: true, reason: `Free delivery: waiting for the buyer's ${percent}% advance of ${currency} ${amount}`,
        sellerNote: `The buyer is paying ${percent}% online for free delivery. Wait up to ${payWithinHours} hours before packing; you'll be told when it is paid.`,
        heldBy: HOLD_BY, heldAt: new Date(), releasedBy: null, releasedAt: null,
      } } },
    );
    // A case in the review queue, so a bank-transfer receipt for it can be found and checked (closes itself when paid).
    const user: any = await this.r.userModel.findById(order.userId).select('name').lean().catch(() => null);
    await this.caseModel.create({
      kind: 'order', orderId: String(order._id), orderNumber: String(order.orderNumber ?? ''), userId: String(order.userId),
      storeIds: [...new Set<string>((order.sellerOrders ?? []).map((so: any) => String(so.storeId)))], buyerName: user?.name ?? order.shippingAddress?.recipientName ?? null,
      phone: order.shippingAddress?.phoneNumber ?? null, city: order.shippingAddress?.city ?? null, amount: order.totalAmount ?? 0, currency, amountPKR: await this.toPKR(order.totalAmount ?? 0, currency),
      level: 'low', score: 0, reasons: [{ code: 'delivery_offer', points: 0, text: `Free delivery offer: the buyer pays ${percent}% online first` }], waitingFor: 'advance',
    }).catch((err: any) => this.logger.warn(`Free delivery case not opened for ${order._id}: ${err?.message}`));
    await this.tellBuyer(order, adv, 'requested');
    return adv;
  }

  // ── buyer ─────────────────────────────────────────────────────────────────

  private async ownAdvance(userId: string, orderId: string) {
    if (!isValidObjectId(orderId)) throw new NotFoundException('Order not found');
    const adv: any = await this.advanceModel.findOne({ orderId, userId });
    if (!adv) throw new NotFoundException('No advance is due on this order');
    return adv;
  }

  private view(adv: any) {
    return {
      _id: String(adv._id), orderId: adv.orderId, orderNumber: adv.orderNumber, currency: adv.currency, amount: adv.amount,
      orderTotal: adv.orderTotal, onDelivery: Math.max(0, Math.round((adv.orderTotal - adv.amount) * 100) / 100),
      status: adv.status, dueBy: adv.dueBy, method: adv.method, paidAt: adv.paidAt,
      purpose: adv.purpose ?? 'risk',
      proof: adv.proof ? { reference: adv.proof.reference, submittedAt: adv.proof.submittedAt, rejectReason: adv.proof.rejectReason ?? null } : null,
      packages: (adv.packages ?? []).map((p: any) => ({ sellerOrderId: p.sellerOrderId, amount: p.amount, outcome: p.outcome })),
    };
  }

  async buyerGet(userId: string, orderId: string) {
    if (!isValidObjectId(orderId)) throw new NotFoundException('Order not found');
    const adv: any = await this.advanceModel.findOne({ orderId, userId });
    // Most COD orders have no advance: answer "none" rather than an error.
    if (!adv) return { success: true, data: null };
    const methods = await this.methods(adv.currency);
    const dp: any = methods.bank ? await this.adminConfig?.getPlatformTransferDetails().catch(() => null) : null;
    return {
      success: true,
      data: {
        ...this.view(adv), methods,
        bank: dp ? { bankName: dp.bankName ?? null, accountTitle: dp.accountTitle ?? null, accountNumber: dp.accountNumber ?? null, iban: dp.iban ?? null, jazzcashNumber: dp.jazzcashNumber ?? null, easypaisaNumber: dp.easypaisaNumber ?? null, instructions: dp.instructions ?? null, qrImageUrl: dp.qrImageUrl || null } : null,
      },
    };
  }

  private assertPayable(adv: any) {
    if (adv.status === 'paid' || adv.status === 'waived') throw new BadRequestException('The advance is already settled');
    if (adv.status === 'expired' || adv.status === 'cancelled') throw new BadRequestException('This order was cancelled');
    if (adv.status === 'proof_submitted') throw new BadRequestException('Your bank transfer is being checked');
  }

  async payByCard(userId: string, orderId: string) {
    // Same switch as the checkout card option. (confirmCard and the webhook stay open so an already-started session still settles.)
    if (!isStripeCheckoutEnabled()) throw new BadRequestException(CARD_UNAVAILABLE_MESSAGE);
    const adv = await this.ownAdvance(userId, orderId);
    this.assertPayable(adv);
    const stripe: any = this.gateway?.stripeClient;
    if (!stripe) throw new ServiceUnavailableException('Card payments are not available right now. Please use another way to pay.');
    const user: any = await this.r.userModel.findById(userId).select('email').lean().catch(() => null);
    const meta = { purpose: 'cod_advance', advanceId: String(adv._id), orderId: adv.orderId };
    const base = `${WEB()}/pay-advance/${adv.orderId}`;
    let session: any;
    try {
      session = await stripe.checkout.sessions.create({
      mode: 'payment',
      line_items: [{ quantity: 1, price_data: { currency: String(adv.currency).toLowerCase(), unit_amount: Math.round(adv.amount * 100), product_data: { name: `Advance for Edudeen order #${adv.orderNumber}` } } }],
      success_url: `${base}?paid={CHECKOUT_SESSION_ID}`,
      cancel_url: base,
      metadata: meta,
      payment_intent_data: { metadata: meta, description: `Advance, order #${adv.orderNumber}` },
      ...(user?.email ? { customer_email: user.email } : {}),
      });
    } catch (err: any) {
      this.logger.error(`Card checkout for advance ${adv._id} failed: ${err?.message}`);
      throw new ServiceUnavailableException('Card payment could not be started. Please try JazzCash, Easypaisa or a bank transfer.');
    }
    adv.stripeSessionId = session.id;
    await adv.save();
    return { success: true, data: { url: session.url } };
  }

  /** The buyer came back from Stripe: ask Stripe itself (never trust the browser). */
  async confirmCard(userId: string, orderId: string, sessionId: string) {
    const adv = await this.ownAdvance(userId, orderId);
    const stripe: any = this.gateway?.stripeClient;
    if (!stripe || !String(sessionId).startsWith('cs_')) throw new BadRequestException('Invalid payment session');
    const session = await stripe.checkout.sessions.retrieve(sessionId);
    if (session?.metadata?.advanceId !== String(adv._id)) throw new BadRequestException('This payment belongs to another order');
    if (session.payment_status === 'paid' && Math.round(Number(session.amount_total)) === Math.round(adv.amount * 100)) {
      const pi = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id ?? null;
      await this.markPaid(String(adv._id), { method: 'card', stripePaymentIntentId: pi, by: 'stripe' });
    }
    return this.buyerGet(userId, orderId);
  }

  @OnEvent('stripe.payment_intent.succeeded')
  async onStripePaid(pi: any): Promise<void> {
    if (pi?.metadata?.purpose !== 'cod_advance' || !pi.metadata.advanceId) return;
    const adv: any = await this.advanceModel.findById(pi.metadata.advanceId).lean().catch(() => null);
    if (!adv) return;
    if (Math.round(Number(pi.amount_received ?? pi.amount)) !== Math.round(adv.amount * 100)) {
      this.logger.error(`Advance ${adv._id}: card amount ${pi.amount_received} does not match ${adv.amount}`);
      return;
    }
    await this.markPaid(String(adv._id), { method: 'card', stripePaymentIntentId: pi.id, by: 'stripe' }).catch((err) =>
      this.logger.error(`Advance ${adv._id} could not be recorded: ${err?.message}`));
  }

  async startHosted(userId: string, orderId: string, providerId: string, env: Record<string, string | undefined> = process.env) {
    const adv = await this.ownAdvance(userId, orderId);
    this.assertPayable(adv);
    const provider = getHostedProvider(providerId, env);
    if (!provider || !provider.isConfigured() || !provider.supportsCurrency(adv.currency)) throw new BadRequestException('This payment method is not available');
    const apiBase = (env.API_PUBLIC_URL ?? '').trim().replace(/\/$/, '');
    if (!apiBase) throw new ServiceUnavailableException('Online payment is not fully configured');
    // ADV prefix: the shared JazzCash/Easypaisa callback routes these here instead of to checkout orders.
    const txnRef = `ADV${Date.now()}${Math.floor(Math.random() * 900 + 100)}`;
    adv.providerTxnRef = txnRef;
    adv.method = provider.id;
    await adv.save();
    const user: any = await this.r.userModel.findById(userId).select('email phone phoneNumber').lean().catch(() => null);
    const redirect = provider.buildRedirect({
      txnRef, amountMinor: Math.round(adv.amount * 100), currency: adv.currency, description: `Advance, Edudeen order ${adv.orderNumber}`,
      buyerEmail: user?.email ?? null, buyerPhone: user?.phone ?? user?.phoneNumber ?? null, returnUrl: `${apiBase}/api/payment/pk/${provider.id}/callback`,
    });
    return { success: true, data: { ...redirect, txnRef, amount: adv.amount, currency: adv.currency } };
  }

  /** Verified JazzCash / Easypaisa callback for an ADV… reference. Returns the order to send the buyer back to. */
  async handleHostedCallback(providerId: string, verified: VerifiedCallback): Promise<{ outcome: 'success' | 'failed' | 'invalid'; orderId: string | null }> {
    const adv: any = await this.advanceModel.findOne({ providerTxnRef: verified.txnRef, method: providerId }).lean();
    if (!adv) return { outcome: 'invalid', orderId: null };
    if (!verified.success) return { outcome: 'failed', orderId: adv.orderId };
    if (verified.amountMinor !== null && verified.amountMinor !== Math.round(adv.amount * 100)) {
      this.logger.error(`Advance ${adv._id}: ${providerId} paid ${verified.amountMinor} instead of ${Math.round(adv.amount * 100)}`);
      return { outcome: 'failed', orderId: adv.orderId };
    }
    await this.markPaid(String(adv._id), { method: providerId, providerRef: verified.providerRef ?? null, by: providerId });
    return { outcome: 'success', orderId: adv.orderId };
  }

  async submitProof(userId: string, orderId: string, body: any, file?: Express.Multer.File) {
    const adv = await this.ownAdvance(userId, orderId);
    if (adv.status === 'proof_submitted') throw new BadRequestException('Your bank transfer is already being checked');
    this.assertPayable(adv);
    if (!file) throw new BadRequestException('Attach the bank receipt (photo or PDF)');
    if (!this.uploads) throw new ServiceUnavailableException('Uploads are not available right now');
    const kind = sniffKind(file.buffer);
    if (!['jpeg', 'png', 'webp', 'pdf'].includes(kind)) throw new BadRequestException('The receipt must be a photo (jpg, png, webp) or a PDF');
    const up = await this.uploads.uploadPrivateFile(file, 'private/cod-advance-proofs');
    const res = await this.advanceModel.updateOne(
      { _id: adv._id, status: { $in: ['requested'] } },
      { $set: { status: 'proof_submitted', method: 'bank', proof: { file: `${up.resourceType}|${up.publicId}`, reference: str(body?.reference, 120), submittedAt: new Date(), rejectReason: null } },
        $push: { history: { at: new Date(), by: userId, text: 'Bank transfer receipt sent for checking' } } },
    );
    if (!res.modifiedCount) throw new ConflictException('This advance changed meanwhile. Reload the page.');
    await this.r.orderModel.updateOne({ _id: adv.orderId }, { $set: { 'codAdvance.status': 'proof_submitted' } });
    await this.trust.notifyTeam(`Advance to check: order #${adv.orderNumber}`, `${adv.currency} ${adv.amount} bank transfer receipt from the buyer. Check it and approve it.`, `/admin/trust?case=${await this.caseIdFor(adv.orderId)}`);
    return this.buyerGet(userId, orderId);
  }

  // ── paid ──────────────────────────────────────────────────────────────────

  /**
   * Marks the advance paid exactly once: records it on each package (the rider/courier collect the rest), books it,
   * updates rider jobs already created, releases the order and tells everyone.
   */
  async markPaid(advanceId: string, how: { method: string; by: string; stripePaymentIntentId?: string | null; providerRef?: string | null; note?: string }): Promise<boolean> {
    const now = new Date();
    const adv: any = await this.advanceModel.findOneAndUpdate(
      { _id: advanceId, status: { $in: OPEN } },
      { $set: { status: 'paid', paidAt: now, method: how.method, confirmedBy: how.by, ...(how.stripePaymentIntentId ? { stripePaymentIntentId: how.stripePaymentIntentId } : {}), ...(how.providerRef ? { providerRef: how.providerRef } : {}) },
        $push: { history: { at: now, by: how.by, text: `Advance received (${how.method})${how.note ? `: ${how.note}` : ''}` } } },
      { new: true },
    ).lean();
    if (!adv) return false;
    const set: Record<string, unknown> = { 'codAdvance.status': 'paid', 'codAdvance.paidAt': now };
    const order: any = await this.r.orderModel.findById(adv.orderId).lean();
    if (!order) return true;
    for (const p of adv.packages) {
      const idx = (order.sellerOrders ?? []).findIndex((so: any) => String(so._id) === p.sellerOrderId);
      if (idx >= 0) set[`sellerOrders.${idx}.advancePaid`] = p.amount;
    }
    await this.r.orderModel.updateOne({ _id: order._id }, { $set: set });
    // Card money is booked by the Stripe settlement sync (classified by metadata.purpose); other rails land in the bank.
    if (how.method !== 'card') {
      const pkr = await this.toPKR(adv.amount, adv.currency);
      await this.journal('cod_advance', String(adv._id), `Advance received (${how.method}) — order #${adv.orderNumber}`, [
        { accountCode: '1010', debit: pkr, description: `Advance paid by ${how.method}` },
        { accountCode: '2050', credit: pkr, party: { type: 'customer', id: adv.userId }, description: `Advance on order #${adv.orderNumber}` },
      ]);
    }
    await this.refreshRiderJobs(adv.orderId);
    await this.release(adv, `Advance of ${adv.currency} ${adv.amount} paid (${how.method})`);
    await this.closeCase(adv.orderId, 'approved', how.by, 'Advance paid');
    void this.activity.log({ category: 'trust', action: 'cod_advance_paid', description: `Advance ${adv.currency} ${adv.amount} paid on order #${adv.orderNumber} (${how.method})`, actorId: how.by, actorRole: how.by === 'stripe' || how.by.startsWith('jazz') || how.by.startsWith('easy') ? 'system' : 'admin', targetId: adv.orderId, targetType: 'order' } as any).catch(() => undefined);
    await this.tellBuyer(order, adv, 'paid');
    if (order.deliveryOffer?.status === 'advance_due') await this.deliveryOffer?.onAdvancePaid(String(order._id)).catch((err: any) => this.logger.warn(`Free delivery not confirmed for ${order._id}: ${err?.message}`));
    return true;
  }

  /** Rider jobs snapshot the cash due when assigned; bring open ones in line with the advance. */
  private async refreshRiderJobs(orderId: string) {
    try {
      const jobs: any = (this.advanceModel.db as any).models?.DispatchJob;
      if (!jobs) return;
      const order: any = await this.r.orderModel.findById(orderId).lean();
      if (!order) return;
      for (const so of order.sellerOrders ?? []) {
        await jobs.updateMany(
          { orderId: String(order._id), sellerOrderId: String(so._id), riderStatus: { $nin: ['delivered', 'returned'] } },
          { $set: { codDue: codDueFor(order, so) } },
        );
      }
    } catch (err: any) {
      this.logger.warn(`Rider jobs not updated for ${orderId}: ${err?.message}`);
    }
  }

  private async release(adv: any, note: string) {
    const order: any = await this.r.orderModel.findById(adv.orderId).select('adminHold').lean();
    if (!order?.adminHold?.onHold || order.adminHold.heldBy !== HOLD_BY) return;
    await this.orderActions.release(adv.orderId, { id: 'system' }, { note }).catch((err: any) => this.logger.warn(`Hold not released for ${adv.orderId}: ${err?.message}`));
  }

  private async caseIdFor(orderId: string): Promise<string> {
    const c: any = await this.caseModel.findOne({ orderId, waitingFor: 'advance' }).sort({ createdAt: -1 }).select('_id').lean();
    return c ? String(c._id) : '';
  }

  private async closeCase(orderId: string, status: 'approved' | 'rejected', by: string, note: string, byName?: string) {
    await this.caseModel.updateMany({ orderId, waitingFor: 'advance', status: 'open' }, { $set: { status, decidedBy: by, decidedByName: byName ?? null, decidedAt: new Date(), decisionNote: note } });
  }

  // ── admin ─────────────────────────────────────────────────────────────────

  async adminGet(orderId: string) {
    const adv: any = await this.advanceModel.findOne({ orderId }).lean();
    return adv ? { ...this.view(adv), history: adv.history, hasProof: !!adv.proof?.file, stripePaymentIntentId: adv.stripePaymentIntentId, packages: adv.packages } : null;
  }

  async adminProofUrl(id: string) {
    const adv: any = await this.advanceModel.findById(id).lean();
    if (!adv?.proof?.file || !this.uploads) throw new NotFoundException('No receipt');
    const [resourceType, publicId] = String(adv.proof.file).split('|');
    return { url: this.uploads.generateSignedUrl(publicId, resourceType || 'raw', 600, `advance-${adv.orderNumber}`, true) };
  }

  /** The team checked the bank receipt (or the money came another way, e.g. cash at the office). */
  async adminConfirm(me: Me, id: string, body: any) {
    const adv: any = await this.advanceModel.findById(id).lean();
    if (!adv) throw new NotFoundException('Advance not found');
    if (!OPEN.includes(adv.status)) throw new BadRequestException(`This advance is ${adv.status}`);
    const method = adv.status === 'proof_submitted' ? 'bank' : (['bank', 'jazzcash', 'easypaisa', 'cash'].includes(body?.method) ? body.method : 'bank');
    const ok = await this.markPaid(id, { method, by: me.id, note: str(body?.note, 200) });
    if (!ok) throw new ConflictException('This advance changed meanwhile. Reload.');
    return this.adminGet(adv.orderId);
  }

  async adminRejectProof(me: Me, id: string, body: any) {
    const reason = str(body?.reason, 300);
    if (!reason) throw new BadRequestException('Say what is wrong with the receipt (the buyer sees it)');
    const adv: any = await this.advanceModel.findOneAndUpdate(
      { _id: id, status: 'proof_submitted' },
      { $set: { status: 'requested', 'proof.rejectReason': reason }, $push: { history: { at: new Date(), by: me.id, text: `Receipt not accepted: ${reason}` } } },
      { new: true },
    ).lean();
    if (!adv) throw new BadRequestException('There is no receipt waiting on this advance');
    await this.r.orderModel.updateOne({ _id: adv.orderId }, { $set: { 'codAdvance.status': 'requested' } });
    const order: any = await this.r.orderModel.findById(adv.orderId).select('userId orderNumber').lean();
    if (order) await this.tellBuyer(order, adv, 'proof_rejected', reason);
    return this.adminGet(adv.orderId);
  }

  /** Release the order without an advance (e.g. the buyer was reached and confirmed by phone). */
  async adminWaive(me: Me, id: string, body: any) {
    const now = new Date();
    const note = str(body?.note, 300) || 'Advance waived by Edudeen';
    const adv: any = await this.advanceModel.findOneAndUpdate(
      { _id: id, status: { $in: OPEN } },
      { $set: { status: 'waived' }, $push: { history: { at: now, by: me.id, text: note } } },
      { new: true },
    ).lean();
    if (!adv) throw new BadRequestException('This advance is no longer waiting');
    await this.r.orderModel.updateOne({ _id: adv.orderId }, { $set: { 'codAdvance.status': 'waived' } });
    await this.release(adv, note);
    await this.closeCase(adv.orderId, 'approved', me.id, note, me.name);
    return this.adminGet(adv.orderId);
  }

  /** The team approved the held order in the review queue: an unpaid advance is no longer needed. */
  async waiveIfOpen(orderId: string, me: Me, note: string) {
    const adv: any = await this.advanceModel.findOneAndUpdate(
      { orderId: String(orderId), status: { $in: OPEN } },
      { $set: { status: 'waived' }, $push: { history: { at: new Date(), by: me.id, text: note || 'Approved in the review queue without an advance' } } },
      { new: true },
    ).lean();
    if (adv) await this.r.orderModel.updateOne({ _id: adv.orderId }, { $set: { 'codAdvance.status': 'waived' } });
  }

  /** A bank / wallet refund the team sent by hand. */
  async adminMarkRefunded(me: Me, id: string, body: any) {
    const reference = str(body?.reference, 120);
    if (!reference) throw new BadRequestException('Enter the refund reference (transaction ID)');
    const adv: any = await this.advanceModel.findById(id);
    if (!adv) throw new NotFoundException('Advance not found');
    const due = adv.packages.filter((p: any) => p.outcome === 'refund_due');
    if (!due.length) throw new BadRequestException('No refund is due on this advance');
    const amount = due.reduce((s: number, p: any) => s + p.amount, 0);
    for (const p of due) { p.outcome = 'refunded'; p.outcomeAt = new Date(); }
    adv.history.push({ at: new Date(), by: me.id, text: `Refund of ${adv.currency} ${amount} sent (${reference})` });
    adv.markModified('packages');
    await adv.save();
    const pkr = await this.toPKR(amount, adv.currency);
    await this.journal('cod_advance_refund', `${adv._id}:manual:${due.map((p: any) => p.sellerOrderId).join(',')}`, `Advance refunded — order #${adv.orderNumber} (${reference})`, [
      { accountCode: '2050', debit: pkr, party: { type: 'customer', id: adv.userId }, description: 'Advance refunded to the buyer' },
      { accountCode: '1010', credit: pkr, description: `Refund ${reference}` },
    ]);
    return this.adminGet(adv.orderId);
  }

  async refundsDue() {
    return this.advanceModel.find({ 'packages.outcome': 'refund_due' }).select('orderId orderNumber currency packages method').limit(100).lean();
  }

  // ── settlement, cancellation, refusal (called by orders, couriers, the console) ──

  /** A package was paid / completed: the advance on it leaves Customer advances. Once per package. */
  async settle(orderId: string, sellerOrderIds?: string[]) {
    try {
      const adv: any = await this.advanceModel.findOne({ orderId: String(orderId), status: 'paid' });
      if (!adv) return;
      const order: any = await this.r.orderModel.findById(orderId).select('orderNumber currency sellerOrders._id sellerOrders.settlementCurrency').lean();
      for (const p of adv.packages) {
        if (p.outcome || !(p.amount > 0) || (sellerOrderIds && !sellerOrderIds.map(String).includes(p.sellerOrderId))) continue;
        const claim = await this.advanceModel.updateOne({ _id: adv._id, packages: { $elemMatch: { sellerOrderId: p.sellerOrderId, outcome: null } } }, { $set: { 'packages.$.outcome': 'applied', 'packages.$.outcomeAt': new Date() } });
        if (!claim.modifiedCount) continue;
        const pkr = await this.toPKR(p.amount, adv.currency);
        if (p.codCollector === 'platform') {
          // The sale debited COD receivable for the full package; the rider/courier cleared the rest, the advance clears this.
          await this.journal('cod_advance_applied', `${adv._id}:${p.sellerOrderId}`, `Advance applied — order #${adv.orderNumber}`, [
            { accountCode: '2050', debit: pkr, party: { type: 'customer', id: adv.userId }, storeId: p.storeId, description: 'Advance applied to the package' },
            { accountCode: '1110', credit: pkr, storeId: p.storeId, description: 'Part of the COD paid in advance online' },
          ]);
        } else {
          // The seller collected only the rest in cash: the advance is theirs (Dr 2050 / Cr Seller payables via the ledger).
          const so = (order?.sellerOrders ?? []).find((x: any) => String(x._id) === p.sellerOrderId);
          const currency = String(so?.settlementCurrency ?? order?.currency ?? adv.currency);
          const amount = currency === adv.currency ? p.amount : Math.round((await this.fx.convert(p.amount, adv.currency, currency)) * 100) / 100;
          await this.finance.creditCodAdvance({ storeId: p.storeId, sellerId: p.sellerId, orderId: adv.orderId, orderNumber: adv.orderNumber, sellerOrderId: p.sellerOrderId, amount, currency });
        }
      }
    } catch (err: any) {
      this.logger.error(`Advance not settled for order ${orderId}: ${err?.message}`);
    }
  }

  /** Packages cancelled before delivery: an unpaid advance is dropped; a paid one is refunded (card) or flagged to refund. */
  async onCancelled(orderId: string, sellerOrderIds: string[]) {
    try {
      const adv: any = await this.advanceModel.findOne({ orderId: String(orderId) });
      if (!adv) return;
      if (OPEN.includes(adv.status)) {
        const order: any = await this.r.orderModel.findById(orderId).select('orderStatus').lean();
        if (order?.orderStatus === 'cancelled') {
          adv.status = 'cancelled';
          adv.history.push({ at: new Date(), by: 'system', text: 'Order cancelled before the advance was paid' });
          await adv.save();
          await this.r.orderModel.updateOne({ _id: orderId }, { $set: { 'codAdvance.status': 'cancelled' } });
          await this.closeCase(String(orderId), 'rejected', 'system', 'Order cancelled');
        }
        return;
      }
      if (adv.status !== 'paid') return;
      // Only packages now cancelled as a whole (a single cancelled item leaves the advance on what is still coming).
      const order: any = await this.r.orderModel.findById(orderId).select('sellerOrders._id sellerOrders.status').lean();
      const whole = (order?.sellerOrders ?? []).filter((so: any) => so.status === 'cancelled' && sellerOrderIds.map(String).includes(String(so._id))).map((so: any) => String(so._id));
      if (whole.length) await this.refund(adv, whole, 'Order cancelled');
    } catch (err: any) {
      this.logger.error(`Advance not handled for cancelled order ${orderId}: ${err?.message}`);
    }
  }

  /** Parcel refused / returned: keep the advance to cover delivery (setting), or refund it. */
  async onReturned(orderId: string, sellerOrderId: string) {
    try {
      const adv: any = await this.advanceModel.findOne({ orderId: String(orderId), status: 'paid' });
      if (!adv) return;
      const cfg = await this.trust.getSettings();
      if (!cfg.advance.keepOnRefusal) return this.refund(adv, [sellerOrderId], 'Parcel returned');
      const p = adv.packages.find((x: any) => x.sellerOrderId === String(sellerOrderId));
      if (!p || p.outcome || !(p.amount > 0)) return;
      const claim = await this.advanceModel.updateOne({ _id: adv._id, packages: { $elemMatch: { sellerOrderId: p.sellerOrderId, outcome: null } } }, { $set: { 'packages.$.outcome': 'kept', 'packages.$.outcomeAt': new Date() } });
      if (!claim.modifiedCount) return;
      const pkr = await this.toPKR(p.amount, adv.currency);
      if (p.codCollector === 'platform') {
        await this.journal('cod_advance_kept', `${adv._id}:${p.sellerOrderId}`, `Advance kept, parcel refused — order #${adv.orderNumber}`, [
          { accountCode: '2050', debit: pkr, party: { type: 'customer', id: adv.userId }, storeId: p.storeId, description: 'Advance kept: parcel refused or returned' },
          { accountCode: '4300', credit: pkr, storeId: p.storeId, description: 'Covers delivery and return of a refused parcel' },
        ]);
      } else {
        await this.finance.creditCodAdvance({ storeId: p.storeId, sellerId: p.sellerId, orderId: adv.orderId, orderNumber: adv.orderNumber, sellerOrderId: p.sellerOrderId, amount: p.amount, currency: adv.currency, kept: true });
      }
    } catch (err: any) {
      this.logger.error(`Advance not handled for returned parcel ${orderId}: ${err?.message}`);
    }
  }

  private async refund(adv: any, sellerOrderIds: string[], why: string) {
    const ids = sellerOrderIds.map(String);
    const targets = adv.packages.filter((p: any) => !p.outcome && p.amount > 0 && ids.includes(p.sellerOrderId));
    if (!targets.length) return;
    const amount = targets.reduce((s: number, p: any) => s + p.amount, 0);
    let outcome: 'refunded' | 'refund_due' = 'refund_due';
    if (adv.method === 'card' && adv.stripePaymentIntentId && this.gateway?.stripeClient) {
      try {
        await this.gateway.stripeClient.refunds.create(
          { payment_intent: adv.stripePaymentIntentId, amount: Math.round(amount * 100), metadata: { purpose: 'cod_advance', advanceId: String(adv._id) } },
          { idempotencyKey: `cod-adv-refund-${adv._id}-${targets.map((p: any) => p.sellerOrderId).join('-')}` },
        );
        outcome = 'refunded'; // booked by the Stripe settlement sync (refund of a cod_advance charge)
      } catch (err: any) {
        this.logger.error(`Card refund failed for advance ${adv._id}: ${err?.message}`);
      }
    }
    for (const p of targets) {
      await this.advanceModel.updateOne({ _id: adv._id, packages: { $elemMatch: { sellerOrderId: p.sellerOrderId, outcome: null } } }, { $set: { 'packages.$.outcome': outcome, 'packages.$.outcomeAt': new Date() } });
    }
    await this.advanceModel.updateOne({ _id: adv._id }, { $push: { history: { at: new Date(), by: 'system', text: `${why}: ${adv.currency} ${amount} ${outcome === 'refunded' ? 'refunded to the card' : 'to refund by hand'}` } } });
    if (outcome === 'refund_due') {
      await this.trust.notifyTeam(`Refund the advance: order #${adv.orderNumber}`, `${why}. The buyer paid ${adv.currency} ${amount} by ${adv.method}; send it back and mark it refunded.`, `/admin/trust?case=${await this.caseIdFor(adv.orderId)}`);
    }
    const order: any = await this.r.orderModel.findById(adv.orderId).select('userId orderNumber').lean();
    if (order) await this.tellBuyer(order, { ...adv, amount }, outcome === 'refunded' ? 'refunded' : 'refund_due');
  }

  // ── expiry ────────────────────────────────────────────────────────────────

  @Cron('*/15 * * * *')
  async expiryCron() {
    const run = async () => {
      const now = new Date();
      // Reminder halfway; cancel at the deadline (a receipt waiting for the team is never cancelled).
      const due: any[] = await this.advanceModel.find({ status: 'requested', dueBy: { $lte: now } }).limit(50).lean();
      for (const a of due) {
        if (a.purpose === 'delivery_offer') {
          // Free delivery advance not paid: the order goes ahead as normal cash on delivery with the delivery fee.
          const won = await this.advanceModel.updateOne({ _id: a._id, status: 'requested' }, { $set: { status: 'expired' }, $push: { history: { at: now, by: 'system', text: 'Not paid in time: delivery fee added, order goes ahead as cash on delivery' } } });
          if (!won.modifiedCount) continue;
          await this.r.orderModel.updateOne({ _id: a.orderId }, { $set: { 'codAdvance.status': 'expired' } });
          await this.deliveryOffer?.onAdvanceExpired(a.orderId).catch((err: any) => this.logger.error(`Delivery fee not restored on ${a.orderId}: ${err?.message}`));
          await this.release(a, 'Free delivery advance not paid: delivery fee added, cash on delivery');
          await this.closeCase(a.orderId, 'approved', 'system', 'Free delivery advance not paid: delivery fee added, order goes ahead');
          continue;
        }
        const claim = await this.advanceModel.updateOne({ _id: a._id, status: 'requested' }, { $set: { status: 'expired' }, $push: { history: { at: now, by: 'system', text: 'Not paid in time: order cancelled' } } });
        if (!claim.modifiedCount) continue;
        await this.r.orderModel.updateOne({ _id: a.orderId }, { $set: { 'codAdvance.status': 'expired' } });
        try {
          await this.orders.cancelOrder('system', a.orderId, { reason: 'The advance payment was not made in time' }, { role: 'admin' });
        } catch (err: any) {
          this.logger.warn(`Order ${a.orderId} not cancelled after the advance expired: ${err?.message}`);
        }
        await this.closeCase(a.orderId, 'rejected', 'system', 'Advance not paid in time');
      }
      const remind: any[] = await this.advanceModel.find({ status: 'requested', reminded: false, dueBy: { $gt: now } }).limit(100).lean();
      for (const a of remind) {
        const created = new Date(a.createdAt ?? now).getTime();
        if (now.getTime() < created + (new Date(a.dueBy).getTime() - created) / 2) continue;
        await this.advanceModel.updateOne({ _id: a._id }, { $set: { reminded: true } });
        const order: any = await this.r.orderModel.findById(a.orderId).select('userId orderNumber').lean();
        if (order) await this.tellBuyer(order, a, 'reminder');
      }
    };
    try {
      if (this.redis) await this.redis.withLock('cron-lock:trust-advance', 10 * 60_000, run);
      else await run();
    } catch (err: any) {
      this.logger.warn(`Advance expiry run failed: ${err?.message}`);
    }
  }

  // ── helpers ───────────────────────────────────────────────────────────────

  private async journal(type: string, id: string, memo: string, lines: any[]) {
    if (!lines.every((l) => (l.debit ?? l.credit ?? 0) > 0)) return;
    try {
      await this.accounting.postJournal({ date: new Date(), memo: memo.slice(0, 500), lines, kind: 'auto', preparedBy: 'system', approvedBy: 'system', source: { type, id, ref: null } });
    } catch (err: any) {
      this.logger.error(`Advance journal ${type} ${id} not posted: ${err?.message}`);
    }
  }

  private async tellBuyer(order: any, adv: any, what: 'requested' | 'reminder' | 'paid' | 'proof_rejected' | 'refunded' | 'refund_due', reason?: string) {
    const link = `/pay-advance/${adv.orderId}`;
    const money = `${adv.currency} ${Number(adv.amount).toLocaleString('en-US')}`;
    const due = new Date(adv.dueBy).toLocaleString('en-PK', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Karachi' });
    const offer = adv.purpose === 'delivery_offer';
    const text = offer ? {
      requested: { title: `Pay ${money} for free delivery on order #${adv.orderNumber}`, body: `Pay ${money} online by ${due} and your delivery is free. You pay the rest in cash on delivery. If it isn't paid by then, your order still comes with the normal delivery charge.` },
      reminder: { title: `Reminder: pay ${money} for free delivery`, body: `Pay ${money} by ${due} to keep free delivery on order #${adv.orderNumber}. After that the normal delivery charge applies.` },
      paid: { title: `Free delivery confirmed for order #${adv.orderNumber}`, body: `Thank you. We received ${money}; your delivery is free and the seller is preparing your order. Pay the rest in cash on delivery.` },
      proof_rejected: { title: `We could not confirm your transfer for order #${adv.orderNumber}`, body: `${reason ?? 'The receipt could not be matched.'} Please send it again or pay another way by ${due} to keep free delivery.` },
      refunded: { title: `Advance refunded for order #${adv.orderNumber}`, body: `Your advance of ${money} was refunded to your card. It can take a few days to show.` },
      refund_due: { title: `Your advance for order #${adv.orderNumber} will be refunded`, body: `The order was cancelled. We will send your advance of ${money} back to you shortly.` },
    }[what] : {
      requested: { title: `Pay ${money} to confirm order #${adv.orderNumber}`, body: `To confirm this cash-on-delivery order, please pay an advance of ${money} online by ${due}. You pay the rest in cash on delivery. Unpaid orders are cancelled.` },
      reminder: { title: `Reminder: pay the advance for order #${adv.orderNumber}`, body: `Your order is waiting for an advance of ${money}. Pay by ${due} or it will be cancelled.` },
      paid: { title: `Advance received for order #${adv.orderNumber}`, body: `Thank you. We received ${money}; the seller is preparing your order. Pay the rest in cash on delivery.` },
      proof_rejected: { title: `We could not confirm your transfer for order #${adv.orderNumber}`, body: `${reason ?? 'The receipt could not be matched.'} Please send it again or pay another way by ${due}.` },
      refunded: { title: `Advance refunded for order #${adv.orderNumber}`, body: `Your advance of ${money} was refunded to your card. It can take a few days to show.` },
      refund_due: { title: `Your advance for order #${adv.orderNumber} will be refunded`, body: `The order was cancelled. We will send your advance of ${money} back to you shortly.` },
    }[what];
    void offer;
    await this.notifications.notify({
      recipientId: String(order.userId), recipientRole: 'user', type: NOTIFICATION_TYPES.COD_ADVANCE, title: text.title, body: text.body,
      data: { orderId: adv.orderId, link },
      email: { subject: text.title, html: `<p>${escapeHtml(text.body)}</p>${['requested', 'reminder', 'proof_rejected'].includes(what) ? `<p><a href="${WEB()}${link}">Pay the advance</a></p>` : ''}` },
    }).catch(() => undefined);
  }
}
