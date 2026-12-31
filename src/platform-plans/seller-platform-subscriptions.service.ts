/* eslint-disable prettier/prettier */
import { reserveInvoiceRefund, releaseInvoiceRefund, invoiceRefundKey } from 'src/common/invoice-refund.util';
import { Injectable, NotFoundException, BadRequestException, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { DatabaseService } from 'src/database/databaseservice';
import { ActivityLogService } from 'src/activity-log/activity-log.service';
import { PlatformPlanNotificationsService } from './platform-plan-notifications.service';
import { PaymentGatewayService } from 'src/stripe-billing/payment-gateway/payment-gateway.service';
import { verifyStoreOwnershipStrict } from 'src/common/store-ownership.util';
import { SubscribePlatformPlanDto, ChangePlatformPlanDto } from './dto/subscribe-platform-plan.dto';
import { NotificationsService } from 'src/notifications/notifications.service';
import { NOTIFICATION_TYPES } from 'src/notifications/notification.types';

import { clampInt } from 'src/common/query-safety.util';
import { syncStoreListings, NO_PLAN_STATUSES } from './plan-listing-sync.util';
const MAX_RENEWAL_ATTEMPTS = 3;
const RETRY_INTERVAL_DAYS = 1;
// Every Stripe object created by THIS module is tagged with this so the shared
// webhook processor can tell a platform-plan event apart from a buyer-VIP-plan
// event (both flow through the same Stripe account/webhook endpoint).
export const PLATFORM_PLAN_STRIPE_METADATA_KIND = 'platform_plan';

@Injectable()
export class SellerPlatformSubscriptionsService {
  private readonly logger = new Logger(SellerPlatformSubscriptionsService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly gateway: PaymentGatewayService,
    private readonly activityLogService: ActivityLogService,
    private readonly notifications: PlatformPlanNotificationsService,
    private readonly notificationsService: NotificationsService,
  ) {}

  private get planModel() { return this.db.repositories.platformPlanModel; }
  private get subModel() { return this.db.repositories.sellerPlatformSubscriptionModel; }
  private get invoiceModel() { return this.db.repositories.platformPlanInvoiceModel; }
  private get attemptModel() { return this.db.repositories.platformPlanPaymentAttemptModel; }
  private get storeModel() { return this.db.repositories.storeModel; }
  private get counterModel() { return this.db.repositories.subscriptionCounterModel; } // reused — generic atomic counter

  private round(n: number) { return Math.round(n * 100) / 100; }

  private addPeriod(date: Date, interval: 'monthly' | 'yearly'): Date {
    const d = new Date(date);
    if (interval === 'monthly') d.setMonth(d.getMonth() + 1);
    else d.setFullYear(d.getFullYear() + 1);
    return d;
  }

  private async generateInvoiceNumber(): Promise<string> {
    const now = new Date();
    const key = `platform-invoice-${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}`;
    const counter: any = await (this.counterModel as any).findOneAndUpdate({ _id: key }, { $inc: { seq: 1 } }, { upsert: true, returnDocument: 'after' });
    return `PINV-${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}-${String(counter.seq).padStart(6, '0')}`;
  }

  // Not private: also called directly by SellerPlatformSubscriptionsController's
  // getEntitlements route, which reads from EntitlementsService rather than this
  // service and otherwise has no ownership check of its own.
  async verifyStoreOwnership(storeId: string, sellerId: string) {
    return verifyStoreOwnershipStrict(this.storeModel, storeId, sellerId);
  }

  /** Keeps Store.badges in sync with the `marketplaceFeaturedBadge` entitlement — reuses the existing admin-badge-driven marketplace sort/highlight logic verbatim, no changes needed there. */
  private async syncFeaturedBadge(storeId: string, plan: any) {
    // A plan without the loyalty feature can't keep a running loyalty program (e.g. after a downgrade).
    if (!plan?.limits?.loyaltyProgramAllowed) {
      await this.db.repositories.loyaltyProgramModel.updateMany({ storeId, isEnabled: true }, { $set: { isEnabled: false } }).catch(() => undefined);
    }
    try {
      const store = await this.storeModel.findById(storeId);
      if (!store) return;
      const shouldBeFeatured = !!plan?.limits?.marketplaceFeaturedBadge;
      const currentlyFeatured = (store.badges ?? []).includes('featured');
      if (shouldBeFeatured && !currentlyFeatured) {
        store.badges = [...(store.badges ?? []), 'featured'];
        await store.save();
      } else if (!shouldBeFeatured && currentlyFeatured) {
        store.badges = (store.badges ?? []).filter((b: string) => b !== 'featured');
        await store.save();
      }
    } catch (err: any) {
      this.logger.warn(`Featured-badge sync failed for store ${storeId}: ${err?.message}`);
    }
  }

  /**
   * Pure proration math, no side effects — shared by `changePlan` (which acts
   * on it) and `previewChangePlan` (which only shows it to the seller before
   * they confirm). Keeping this in one place is what guarantees the preview
   * the seller sees is EXACTLY what they'll be charged, never an approximation.
   */
  private computeProration(sub: any, newPlan: any, newInterval: 'monthly' | 'yearly') {
    const newAmountUSD = newPlan.isFree
      ? 0
      : (newInterval === 'yearly' ? (newPlan.yearlyPriceUSD ?? this.round((newPlan.monthlyPriceUSD ?? 0) * 12)) : (newPlan.monthlyPriceUSD ?? 0));

    const now = new Date();
    const totalPeriodMs = sub.currentPeriodEnd.getTime() - sub.currentPeriodStart.getTime();
    const remainingMs = Math.max(0, sub.currentPeriodEnd.getTime() - now.getTime());
    const remainingRatio = totalPeriodMs > 0 ? Math.min(1, remainingMs / totalPeriodMs) : 0;
    const unusedCredit = this.round((sub.amountUSD ?? 0) * remainingRatio);
    const totalCreditAvailable = this.round(unusedCredit + (sub.creditBalanceUSD ?? 0));
    const netDue = this.round(newAmountUSD - totalCreditAvailable);

    return {
      newAmountUSD, remainingRatio, unusedCredit,
      existingCreditBalanceUSD: this.round(sub.creditBalanceUSD ?? 0),
      totalCreditAvailable, netDue, isFreeMoveIn: newAmountUSD === 0,
      willChargeUSD: netDue > 0 ? netDue : 0,
      willCreditUSD: netDue < 0 ? this.round(-netDue) : 0,
    };
  }

  /**
   * Moves a store to the platform's free plan — the terminal state for both
   * "dunning exhausted" (applyDunningFailure) and "cancellation reached period
   * end" (finalizeScheduledCancellations). No store is ever left with zero
   * plan record; it always lands on whichever plan has `isFree: true`.
   */
  private async downgradeToFree(sub: any): Promise<any | null> {
    const freePlan = await this.planModel.findOne({ isFree: true, status: 'active', isDelete: false });
    if (!freePlan) return null;
    // A store on the free plan must not keep being billed by Stripe (dunning exhausted
    // locally while Stripe's own retries continue, then a late success revived a paid charge).
    if (sub.providerSubscriptionId) {
      await this.gateway.cancelProviderSubscription(sub.providerSubscriptionId).catch(() => undefined);
      sub.providerSubscriptionId = null;
    }
    sub.pendingPlanChange = null;
    sub.platformPlanId = (freePlan as any)._id.toString();
    sub.amountUSD = 0;
    // A lapse (cancellation reached its end, failed payments, ended admin grant) always lands as
    // 'expired': the store has no usable plan, its listings are hidden until a plan is chosen.
    sub.status = 'expired';
    sub.failedPaymentAttempts = 0;
    sub.cancelAtPeriodEnd = false;
    sub.canceledAt = null;
    sub.cancelReason = null;
    await this.syncFeaturedBadge(sub.storeId, freePlan);
    return freePlan;
  }

  /** E-mail with an "Upgrade plan" button: the plan ended, products are hidden until a plan is chosen. */
  private async emailPlanEnded(sub: any, reason: 'cancelled' | 'grant' | 'subscription_ended') {
    const { sellerName, sellerEmail, storeName } = await this.getSellerAndStoreNames(sub.sellerId, sub.storeId);
    if (!sellerEmail) return;
    await this.notifications.sendPlanEnded(sellerEmail, { sellerName, storeName, reason, billingPath: `/store/${sub.storeId}/plan-billing` }).catch(() => undefined);
  }

  private async getSellerAndStoreNames(sellerId: string, storeId: string) {
    const [seller, store] = await Promise.all([
      this.db.repositories.sellerModel.findById(sellerId).select('name email').lean(),
      this.storeModel.findById(storeId).select('name').lean(),
    ]);
    return {
      sellerName: (seller as any)?.name ?? 'there',
      sellerEmail: (seller as any)?.email ?? null,
      storeName: (store as any)?.name ?? 'your store',
    };
  }

  private async recordAttempt(params: {
    storeId: string; sellerId: string; attemptType: 'initial' | 'renewal' | 'proration';
    outcome: 'success' | 'failed'; amountUSD: number; failureReason?: string | null; failureCode?: string | null;
    invoiceId?: string | null; providerChargeId?: string | null;
  }) {
    try {
      const attemptNumber = (await this.attemptModel.countDocuments({ storeId: params.storeId })) + 1;
      await this.attemptModel.create({ ...params, attemptNumber, failureReason: params.failureReason ?? null });
    } catch {
      // audit logging must never break billing
    }
  }

  private async applyDunningFailure(sub: any, chargeAmount?: number) {
    sub.failedPaymentAttempts = (sub.failedPaymentAttempts ?? 0) + 1;
    const { sellerName, sellerEmail, storeName } = await this.getSellerAndStoreNames(sub.sellerId, sub.storeId);

    if (sub.failedPaymentAttempts >= MAX_RENEWAL_ATTEMPTS) {
      // Unlike the buyer system, we never fully "cancel" a store's platform
      // access — every store must always be on SOME tier. Exhausting
      // dunning demotes the store back to the free plan instead.
      const freePlan = await this.downgradeToFree(sub);
      if (freePlan) {
        if (sellerEmail) {
          await this.notifications.sendDowngradedDueToFailedPayments(sellerEmail, {
            sellerName, storeName, planName: freePlan.name, maxAttempts: MAX_RENEWAL_ATTEMPTS,
            billingPath: `/store/${sub.storeId}/plan-billing`,
          });
        }
        this.notificationsService.notify({
          recipientId: sub.sellerId,
          recipientRole: 'seller',
          type: NOTIFICATION_TYPES.PLATFORM_PLAN_PAYMENT_FAILED,
          title: 'Plan downgraded',
          body: `${storeName} was moved to the ${freePlan.name} plan after ${MAX_RENEWAL_ATTEMPTS} failed payment attempts.`,
          data: { subscriptionId: String(sub._id) },
        }).catch(() => {});
        this.activityLogService.log({
          storeId: sub.storeId, category: 'platform_plans', action: 'plan_downgraded_payment_failure',
          description: `Store auto-downgraded to free plan after ${MAX_RENEWAL_ATTEMPTS} failed payment attempts`,
          actorRole: 'system', targetId: sub._id.toString(), targetType: 'seller_platform_subscription',
        });
        return;
      }
    }

    sub.status = 'past_due';
    const retryAt = new Date();
    retryAt.setDate(retryAt.getDate() + RETRY_INTERVAL_DAYS);
    sub.nextBillingDate = retryAt;

    if (sellerEmail) {
      const plan = await this.planModel.findById(sub.platformPlanId).select('name').lean();
      await this.notifications.sendPaymentFailed(sellerEmail, {
        sellerName, storeName, planName: (plan as any)?.name ?? 'your plan',
        amountUSD: chargeAmount ?? sub.amountUSD, attemptNumber: sub.failedPaymentAttempts,
        maxAttempts: MAX_RENEWAL_ATTEMPTS, nextRetryDate: retryAt,
        billingPath: `/store/${sub.storeId}/plan-billing`,
      });
    }
    this.notificationsService.notify({
      recipientId: sub.sellerId,
      recipientRole: 'seller',
      type: NOTIFICATION_TYPES.PLATFORM_PLAN_PAYMENT_FAILED,
      title: 'Plan payment failed',
      body: `We couldn't process your ${storeName} plan payment — we'll retry on ${retryAt.toDateString()}.`,
      data: { subscriptionId: String(sub._id) },
    }).catch(() => {});
  }

  // ═══════════════════════════════════════════════════════════════════════
  // Lifecycle
  // ═══════════════════════════════════════════════════════════════════════

  /** Called by StoreService right after a new store is created — every store always has exactly one of these. */
  async ensureDefaultSubscription(storeId: string, sellerId: string) {
    const existing = await this.subModel.findOne({ storeId });
    if (existing) return existing;

    const freePlan = await this.planModel.findOne({ isFree: true, status: 'active', isDelete: false });
    if (!freePlan) {
      this.logger.warn(`No free PlatformPlan exists yet — store ${storeId} created without a platform-plan record (admin must create one)`);
      return null;
    }

    // A seller who already put a card on file during onboarding (see
    // createOnboardingSetupIntent/confirmOnboardingPaymentMethod below) has a
    // Stripe customer waiting — seed it onto the free-plan record now so a
    // later upgrade never has to create a second customer for the same seller.
    const seller = await this.db.repositories.sellerModel.findById(sellerId).lean();
    const stripeCustomerId = (seller as any)?.stripeCustomerId ?? null;

    const now = new Date();
    // A free plan with trial days is a time-limited trial: the store runs on it
    // for that many days (see expireTrials) and must pick a paid plan after.
    const trialDays = Number((freePlan as any).trialDays) || 0;
    // The free trial is one per seller: a seller who already had it starts expired.
    const trialAlreadyUsed = trialDays > 0 && !!(seller as any)?.freeTrialUsedAt;
    if (trialDays > 0 && !trialAlreadyUsed) {
      await this.db.repositories.sellerModel.updateOne({ _id: sellerId }, { $set: { freeTrialUsedAt: now } });
    }
    return this.subModel.create({
      storeId, sellerId, platformPlanId: (freePlan as any)._id.toString(),
      billingInterval: 'monthly', amountUSD: 0, status: trialDays > 0 ? (trialAlreadyUsed ? 'expired' : 'trialing') : 'active',
      trialEndsAt: trialDays > 0 ? (trialAlreadyUsed ? now : new Date(now.getTime() + trialDays * 24 * 60 * 60 * 1000)) : null,
      startedAt: now, currentPeriodStart: now, currentPeriodEnd: this.addPeriod(now, 'monthly'),
      nextBillingDate: this.addPeriod(now, 'monthly'),
      stripeCustomerId,
      paymentProvider: stripeCustomerId ? 'stripe' : 'manual',
    });
  }

  // ═══════════════════════════════════════════════════════════════════════
  // Onboarding wizard — Payment step (before any store exists yet)
  // ═══════════════════════════════════════════════════════════════════════

  /** Creates (or reuses) this seller's Stripe customer and a SetupIntent so
   *  the onboarding wizard's Payment step can collect a card via Stripe
   *  Elements — called before the store itself has been created. */
  async createOnboardingSetupIntent(sellerId: string) {
    const seller = await this.db.repositories.sellerModel.findById(sellerId);
    if (!seller) throw new NotFoundException('Seller account not found');

    if (!seller.stripeCustomerId) {
      const { providerCustomerId } = await this.gateway.getOrCreateCustomer(sellerId, seller.email, seller.name ?? '');
      seller.stripeCustomerId = providerCustomerId;
      await seller.save();
    }

    const setupIntent = await this.gateway.createSetupIntent(seller.stripeCustomerId);
    return { success: true, data: { clientSecret: setupIntent.clientSecret, customerId: seller.stripeCustomerId } };
  }

  /** Verifies (server-side, against Stripe — never trusting the client's word
   *  that a card was saved) that the SetupIntent Stripe.js just confirmed
   *  really succeeded for THIS seller's customer, sets it as the customer's
   *  default payment method (so a later off-session platform-plan charge can
   *  find it — see chargeSubscription), and flips
   *  `Seller.hasPlatformPaymentMethod`, which is what lets StoreService.createStore
   *  activate the new store immediately instead of queuing it for admin review. */
  async confirmOnboardingPaymentMethod(sellerId: string, setupIntentId: string) {
    const seller = await this.db.repositories.sellerModel.findById(sellerId);
    if (!seller?.stripeCustomerId) throw new BadRequestException('No Stripe customer on file for this seller — start the Payment step again');

    const stripe = this.gateway.stripeClient;
    if (stripe) {
      const setupIntent = await stripe.setupIntents.retrieve(setupIntentId);
      if (setupIntent.customer !== seller.stripeCustomerId || setupIntent.status !== 'succeeded' || !setupIntent.payment_method) {
        throw new BadRequestException('Card setup was not completed successfully');
      }
      await stripe.customers.update(seller.stripeCustomerId, {
        invoice_settings: { default_payment_method: setupIntent.payment_method as string },
      });
    }
    // Manual provider (local dev/CI, no real Stripe client) — same
    // always-succeeds stub philosophy as every other ManualPaymentProvider
    // method, nothing real to verify against.

    seller.hasPlatformPaymentMethod = true;
    await seller.save();

    return { success: true };
  }

  /** What the onboarding wizard needs on load to resume exactly where the
   *  seller left off — their saved draft (if any) and whether the Payment
   *  step can be shown as already-done instead of asking for a card again. */
  async getOnboardingProgress(sellerId: string) {
    const seller = await this.db.repositories.sellerModel
      .findById(sellerId)
      .select('onboardingDraft hasPlatformPaymentMethod')
      .lean();
    if (!seller) throw new NotFoundException('Seller account not found');

    return {
      success: true,
      data: {
        draft: (seller as any).onboardingDraft ?? null,
        hasPlatformPaymentMethod: !!(seller as any).hasPlatformPaymentMethod,
      },
    };
  }

  /** Saved on every wizard step transition (not on every keystroke) — enough
   *  to survive a reload/lost connection without saving on every keystroke. */
  async saveOnboardingDraft(sellerId: string, step: number, maxReached: number, form: Record<string, unknown>) {
    await this.db.repositories.sellerModel.updateOne(
      { _id: sellerId },
      { $set: { onboardingDraft: { step, maxReached, form } } },
    );
    return { success: true };
  }

  async getStorePlan(sellerId: string, storeId: string) {
    await this.verifyStoreOwnership(storeId, sellerId);
    const sub = await this.subModel.findOne({ storeId, isDelete: false }).lean();
    // A store with no plan record yet (e.g. activated without a subscription) is not an error:
    // it simply runs on the default plan. Returning 200/null keeps the seller dashboard and
    // Plan & Billing working instead of failing on a 404.
    if (!sub) return { success: true, data: null };
    const plan = await this.planModel.findById((sub as any).platformPlanId).lean();
    return { success: true, data: { ...sub, plan } };
  }

  /** Seller's own platform-plan billing history for one store — invoice list + download links. */
  async listInvoices(sellerId: string, storeId: string, query: any) {
    await this.verifyStoreOwnership(storeId, sellerId);

    const page = Math.max(1, clampInt(query.page, 1, 1, 100000));
    const limit = Math.min(50, clampInt(query.limit, 20, 1, 100));
    const skip = (page - 1) * limit;

    const filter: any = { storeId, isDelete: false };
    if (query.status) filter.status = query.status;

    const [invoices, total] = await Promise.all([
      this.invoiceModel.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      this.invoiceModel.countDocuments(filter),
    ]);

    return { success: true, data: { invoices, total, page, limit, pages: Math.ceil(total / limit) } };
  }

  /**
   * Admin-only refund for a platform-plan invoice (seller-to-Edudeen billing
   * — there is no seller-balance credit to reverse here, unlike buyer-VIP-plan
   * invoices, since platform-plan revenue never touches SellerBalance).
   */
  async adminRefundInvoice(adminId: string, invoiceId: string, amountUSD?: number, reason?: string) {
    const invoice = await this.invoiceModel.findOne({ _id: invoiceId, isDelete: false });
    if (!invoice) throw new NotFoundException('Invoice not found');
    if (!['paid', 'partially_refunded'].includes(invoice.status)) {
      throw new BadRequestException(`Cannot refund an invoice with status "${invoice.status}"`);
    }
    if (!invoice.providerChargeId) {
      throw new BadRequestException('This invoice has no associated charge to refund');
    }

    const remaining = this.round(invoice.amountUSD - (invoice.refundedAmountUSD ?? 0));
    const refundAmount = amountUSD != null ? this.round(amountUSD) : remaining;
    if (refundAmount <= 0 || refundAmount > remaining) {
      throw new BadRequestException(`Refund amount must be between $0.01 and $${remaining.toFixed(2)}`);
    }

    const before = await reserveInvoiceRefund(this.invoiceModel, invoiceId, refundAmount);
    if (!before) throw new BadRequestException('This refund exceeds the refundable amount (or the invoice was just refunded) — reload and try again');
    const result = await this.gateway.refund(invoice.providerChargeId, refundAmount, reason, invoiceRefundKey(invoiceId, before.refundedAmountUSD ?? 0, refundAmount));
    if (!result.success) {
      await releaseInvoiceRefund(this.invoiceModel, invoiceId, refundAmount);
      throw new BadRequestException(`Refund failed: ${result.failureReason ?? 'declined by payment provider'}`);
    }
    if (result.providerRefundId) await this.invoiceModel.updateOne({ _id: invoiceId }, { $set: { providerRefundId: result.providerRefundId } });
    const refreshed = await this.invoiceModel.findById(invoiceId);
    if (refreshed) invoice.set(refreshed.toObject());

    this.activityLogService.log({
      storeId: invoice.storeId, category: 'platform_plans', action: 'invoice_refunded',
      description: `Platform-plan invoice ${invoice.invoiceNumber} — $${refundAmount.toFixed(2)} refunded${reason ? ` (${reason})` : ''}`,
      actorId: adminId, actorRole: 'admin', targetId: (invoice as any)._id.toString(), targetType: 'platform_plan_invoice',
    });

    return { success: true, message: `$${refundAmount.toFixed(2)} refunded`, data: invoice };
  }

  /**
   * Upgrade/downgrade/first-paid-purchase for a store's platform plan.
   * Proration math: unused-time credit + net-due charge or credit carryover.
   */
  async changePlan(sellerId: string, storeId: string, dto: ChangePlatformPlanDto | SubscribePlatformPlanDto, idempotencyKey?: string) {
    await this.verifyStoreOwnership(storeId, sellerId);

    let sub = await this.subModel.findOne({ storeId, isDelete: false });
    if (!sub) sub = await this.ensureDefaultSubscription(storeId, sellerId) as any;
    if (!sub) throw new BadRequestException('No platform plans have been configured yet — contact support');

    const newPlanId = 'newPlatformPlanId' in dto ? dto.newPlatformPlanId : dto.platformPlanId;
    const newInterval = 'newBillingInterval' in dto ? dto.newBillingInterval : dto.billingInterval;

    const [oldPlan, newPlan] = await Promise.all([
      this.planModel.findById(sub.platformPlanId),
      this.planModel.findOne({ _id: newPlanId, isDelete: false, status: 'active' }),
    ]);
    if (!newPlan) throw new NotFoundException('Target platform plan not found or inactive');
    if (newPlan.isCustomPricing) throw new BadRequestException('This plan requires contacting sales — it has no self-serve checkout');
    if (newPlan.isFree && (newPlan.trialDays ?? 0) > 0 && String(sub.platformPlanId) !== String(newPlanId)) {
      throw new BadRequestException('The free trial can only be used once. Please choose a paid plan.');
    }
    if (String(sub.platformPlanId) === String(newPlanId) && sub.billingInterval === newInterval) {
      throw new BadRequestException('This is already your current plan');
    }

    const now = new Date();
    const { newAmountUSD, totalCreditAvailable, netDue, isFreeMoveIn } = this.computeProration(sub, newPlan, newInterval);
    void totalCreditAvailable; // surfaced via previewChangePlan; changePlan itself only needs netDue

    const historyEntry = {
      fromPlanId: sub.platformPlanId, fromPlanName: oldPlan?.name ?? 'Unknown',
      toPlanId: newPlanId, toPlanName: newPlan.name, proratedAmountUSD: netDue, changedAt: now,
    };

    let invoice: any = null;
    let message: string;

    if (isFreeMoveIn) {
      sub.creditBalanceUSD = 0; // moving to free forfeits any remaining paid-tier credit
      message = `Moved to the free "${newPlan.name}" plan`;
      if (sub.providerSubscriptionId) {
        await this.gateway.cancelProviderSubscription(sub.providerSubscriptionId);
        sub.providerSubscriptionId = null;
      }
    } else if (netDue > 0) {
      const isFirstPaidPurchase = !sub.stripeCustomerId && this.gateway.isProviderDrivenBilling;

      if (this.gateway.isProviderDrivenBilling && !sub.providerSubscriptionId) {
        // First time this store goes onto a paid Stripe-billed plan.
        const seller = await this.db.repositories.sellerModel.findById(sellerId);
        if (!seller) throw new NotFoundException('Seller account not found');
        if (!seller.stripeCustomerId) {
          const { providerCustomerId } = await this.gateway.getOrCreateCustomer(sellerId, seller.email, seller.name ?? '');
          seller.stripeCustomerId = providerCustomerId;
          await seller.save();
        }
        if (!newPlan[newInterval === 'yearly' ? 'stripeYearlyPriceId' : 'stripeMonthlyPriceId']) {
          const { providerProductId, providerPriceId } = await this.gateway.getOrCreatePrice({
            planId: newPlan._id.toString(), planName: `Platform: ${newPlan.name}`, storeId,
            amountUSD: newAmountUSD, interval: newInterval,
            existingProductId: newPlan.stripeProductId,
          });
          newPlan.stripeProductId = providerProductId;
          if (newInterval === 'yearly') newPlan.stripeYearlyPriceId = providerPriceId; else newPlan.stripeMonthlyPriceId = providerPriceId;
          await newPlan.save();
        }
        const providerPriceId = newInterval === 'yearly' ? newPlan.stripeYearlyPriceId : newPlan.stripeMonthlyPriceId;

        const created = await this.gateway.createProviderSubscription(
          sub._id.toString(), `Platform: ${newPlan.name}`, newAmountUSD, newInterval,
          { providerCustomerId: seller.stripeCustomerId, providerPriceId, idempotencyKey, metadata: { kind: PLATFORM_PLAN_STRIPE_METADATA_KIND, storeId }, chargeSavedCard: true },
        );
        sub.stripeCustomerId = seller.stripeCustomerId;
        sub.paymentProvider = 'stripe';

        if (created.status === 'active') {
          // Stripe already collected payment (saved card, no extra authentication) — safe to apply now.
          sub.providerSubscriptionId = created.providerSubscriptionId;
          sub.status = 'active';
          sub.pendingPlanChange = null;
          sub.platformPlanId = newPlanId;
          sub.billingInterval = newInterval;
          sub.amountUSD = this.round(newAmountUSD);
          sub.currentPeriodStart = now;
          sub.currentPeriodEnd = this.addPeriod(now, newInterval);
          sub.nextBillingDate = sub.currentPeriodEnd;
          sub.planHistory = [...(sub.planHistory ?? []), historyEntry];
        } else {
          // Payment not confirmed yet: do NOT switch the plan. Entitlements read platformPlanId, so
          // switching it here handed out the paid plan to anyone who abandoned the payment sheet.
          // The plan is applied by handleInvoicePaymentSucceeded once Stripe reports the invoice paid.
          const stale = sub.pendingPlanChange?.providerSubscriptionId;
          if (stale && stale !== created.providerSubscriptionId) {
            await this.gateway.cancelProviderSubscription(stale).catch(() => undefined);
          }
          sub.pendingPlanChange = {
            platformPlanId: String(newPlanId), billingInterval: newInterval, amountUSD: this.round(newAmountUSD),
            providerSubscriptionId: created.providerSubscriptionId, historyEntry, requestedAt: now,
          };
        }
        await sub.save();

        this.activityLogService.log({
          storeId, category: 'platform_plans', action: 'plan_changed',
          description: created.status === 'active' ? `Store moved to "${newPlan.name}"` : `Upgrade to "${newPlan.name}" started (plan applies once Stripe confirms payment)`,
          actorId: sellerId, actorRole: 'seller', targetId: sub._id.toString(), targetType: 'seller_platform_subscription',
        });

        return {
          success: true,
          message: created.status === 'active' ? `Subscribed to "${newPlan.name}"` : `Subscribing to "${newPlan.name}" — confirm payment to activate`,
          data: { subscription: sub, requiresAction: created.status !== 'active' && !!created.clientSecret, clientSecret: created.status !== 'active' ? created.clientSecret ?? null : null },
        };
      }

      // Manual provider (or Stripe subscription already exists — proration top-up charge)
      const charge = await this.gateway.chargeSubscription(sub._id.toString(), netDue, { providerCustomerId: sub.stripeCustomerId ?? undefined, idempotencyKey });
      invoice = await this.invoiceModel.create({
        storeId, sellerId, platformPlanId: newPlanId,
        invoiceNumber: await this.generateInvoiceNumber(), type: isFirstPaidPurchase ? 'initial' : 'proration',
        amountUSD: netDue, status: charge.success ? 'paid' : 'failed',
        paidAt: charge.success ? now : null, providerChargeId: charge.providerChargeId,
        paymentMethodType: charge.paymentMethodType ?? 'manual',
      });
      await this.recordAttempt({
        storeId, sellerId, attemptType: 'proration', outcome: charge.success ? 'success' : 'failed',
        amountUSD: netDue, failureReason: charge.success ? null : (charge.failureReason ?? 'Payment declined'),
        failureCode: charge.failureCode ?? null, invoiceId: invoice._id.toString(), providerChargeId: charge.providerChargeId,
      });
      if (!charge.success) throw new BadRequestException(`Payment of $${netDue.toFixed(2)} failed — plan was not changed`);

      sub.totalPaidUSD = this.round((sub.totalPaidUSD ?? 0) + netDue);
      sub.creditBalanceUSD = 0;
      message = `Changed to "${newPlan.name}" — $${netDue.toFixed(2)} charged`;
    } else {
      sub.creditBalanceUSD = this.round(-netDue);
      message = `Changed to "${newPlan.name}" — $${sub.creditBalanceUSD.toFixed(2)} credited to your account`;
    }

    sub.platformPlanId = newPlanId;
    sub.billingInterval = newInterval;
    sub.amountUSD = this.round(newAmountUSD);
    sub.currentPeriodStart = now;
    sub.currentPeriodEnd = this.addPeriod(now, newInterval);
    sub.nextBillingDate = sub.currentPeriodEnd;
    sub.failedPaymentAttempts = 0;
    sub.canceledAt = null;
    // Any change of plan — including re-subscribing before a scheduled
    // cancellation reached period end — implicitly clears that schedule.
    const hadPendingCancellation = sub.cancelAtPeriodEnd;
    sub.cancelAtPeriodEnd = false;
    sub.cancelReason = null;
    sub.status = 'active';
    sub.trialEndsAt = null;
    sub.complimentary = null;
    sub.planHistory = [...(sub.planHistory ?? []), historyEntry];
    await sub.save();
    await this.syncFeaturedBadge(storeId, newPlan);
    if (hadPendingCancellation && this.gateway.isProviderDrivenBilling && sub.providerSubscriptionId) {
      await this.gateway.unscheduleProviderCancellation(sub.providerSubscriptionId);
    }

    if (this.gateway.isProviderDrivenBilling && sub.providerSubscriptionId) {
      const newProviderPriceId = newInterval === 'yearly' ? newPlan.stripeYearlyPriceId : newPlan.stripeMonthlyPriceId;
      if (newProviderPriceId) {
        try {
          await this.gateway.updateProviderSubscriptionPrice(sub.providerSubscriptionId, newProviderPriceId, 'none');
        } catch (err: any) {
          this.logger.warn(`Failed to sync Stripe platform-plan price for store ${storeId}: ${err?.message}`);
        }
      }
    }

    this.activityLogService.log({
      storeId, category: 'platform_plans', action: 'plan_changed',
      description: message, actorId: sellerId, actorRole: 'seller',
      targetId: sub._id.toString(), targetType: 'seller_platform_subscription', metadata: historyEntry,
    });

    const { sellerName, sellerEmail, storeName } = await this.getSellerAndStoreNames(sellerId, storeId);
    if (sellerEmail) {
      if (isFreeMoveIn) {
        await this.notifications.sendMovedToFreePlan(sellerEmail, { sellerName, storeName, planName: newPlan.name });
      } else if (netDue > 0) {
        await this.notifications.sendPlanUpgraded(sellerEmail, {
          sellerName, storeName, fromPlanName: historyEntry.fromPlanName, toPlanName: newPlan.name, amountUSD: netDue,
        });
      } else {
        await this.notifications.sendPlanChangeCredited(sellerEmail, {
          sellerName, storeName, fromPlanName: historyEntry.fromPlanName, toPlanName: newPlan.name, creditUSD: sub.creditBalanceUSD,
        });
      }
    }

    return { success: true, message, data: { subscription: sub, invoice } };
  }

  /**
   * Dry-run of `changePlan`'s exact proration math — no DB write, no charge,
   * no Stripe call. This is what the seller-facing "confirm your plan change"
   * modal calls before showing an amount, so the number it shows can never
   * drift from what `changePlan` actually charges a moment later.
   */
  async previewChangePlan(sellerId: string, storeId: string, dto: ChangePlatformPlanDto | SubscribePlatformPlanDto) {
    await this.verifyStoreOwnership(storeId, sellerId);

    const sub = await this.subModel.findOne({ storeId, isDelete: false }).lean();
    if (!sub) throw new NotFoundException('This store has no platform-plan record yet');

    const newPlanId = 'newPlatformPlanId' in dto ? dto.newPlatformPlanId : dto.platformPlanId;
    const newInterval = ('newBillingInterval' in dto ? dto.newBillingInterval : dto.billingInterval);

    const [currentPlan, newPlan] = await Promise.all([
      this.planModel.findById((sub as any).platformPlanId).lean(),
      this.planModel.findOne({ _id: newPlanId, isDelete: false, status: 'active' }).lean(),
    ]);
    if (!newPlan) throw new NotFoundException('Target platform plan not found or inactive');
    if ((newPlan as any).isCustomPricing) throw new BadRequestException('This plan requires contacting sales — it has no self-serve checkout');
    if (String((sub as any).platformPlanId) === String(newPlanId) && (sub as any).billingInterval === newInterval) {
      throw new BadRequestException('This is already your current plan');
    }

    const proration = this.computeProration(sub, newPlan, newInterval);
    const direction = String((sub as any).platformPlanId) === String(newPlanId)
      ? (newInterval === 'yearly' ? 'billing_interval_change' : 'billing_interval_change')
      : (proration.newAmountUSD > ((sub as any).amountUSD ?? 0) ? 'upgrade' : 'downgrade');

    return {
      success: true,
      data: {
        direction,
        currentPlanName: (currentPlan as any)?.name ?? 'Unknown',
        currentAmountUSD: (sub as any).amountUSD ?? 0,
        newPlanName: newPlan.name,
        newAmountUSD: proration.newAmountUSD,
        newBillingInterval: newInterval,
        remainingDaysInCurrentPeriod: Math.max(0, Math.ceil((new Date((sub as any).currentPeriodEnd).getTime() - Date.now()) / (24 * 60 * 60 * 1000))),
        unusedCreditFromCurrentPlanUSD: proration.unusedCredit,
        existingCreditBalanceUSD: proration.existingCreditBalanceUSD,
        totalCreditAppliedUSD: proration.totalCreditAvailable,
        amountDueTodayUSD: proration.willChargeUSD,
        creditAppliedToBalanceUSD: proration.willCreditUSD,
        effectiveImmediately: true,
      },
    };
  }

  /**
   * Explicit "Cancel Subscription" — schedules a downgrade to the free plan
   * at the end of the period the seller already paid for (Stripe/Shopify/
   * Paddle convention). Access and entitlements are unaffected until then;
   * `finalizeScheduledCancellations()` executes the actual downgrade.
   */
  async cancelSubscription(sellerId: string, storeId: string, reason?: string) {
    await this.verifyStoreOwnership(storeId, sellerId);

    const sub = await this.subModel.findOne({ storeId, isDelete: false });
    if (!sub) throw new NotFoundException('This store has no platform-plan record yet');
    if ((sub.amountUSD ?? 0) === 0) throw new BadRequestException('You are already on the free plan — there is nothing to cancel');
    if (sub.cancelAtPeriodEnd) throw new BadRequestException(`Cancellation is already scheduled for ${sub.currentPeriodEnd.toDateString()}`);

    sub.cancelAtPeriodEnd = true;
    sub.canceledAt = new Date();
    sub.cancelReason = reason?.trim() || null;
    await sub.save();

    if (this.gateway.isProviderDrivenBilling && sub.providerSubscriptionId) {
      await this.gateway.scheduleProviderCancellation(sub.providerSubscriptionId);
    }

    this.activityLogService.log({
      storeId, category: 'platform_plans', action: 'plan_cancel_scheduled',
      description: `Cancellation scheduled — plan reverts to the free tier on ${sub.currentPeriodEnd.toDateString()}${reason ? ` (reason: ${reason})` : ''}`,
      actorId: sellerId, actorRole: 'seller', targetId: sub._id.toString(), targetType: 'seller_platform_subscription',
    });
    this.notificationsService.notify({
      recipientId: sellerId, recipientRole: 'seller',
      type: NOTIFICATION_TYPES.PLATFORM_PLAN_RENEWAL_REMINDER,
      title: 'Cancellation scheduled',
      body: `Your plan will revert to the free tier on ${sub.currentPeriodEnd.toDateString()}. You keep full access until then.`,
      data: { subscriptionId: String(sub._id) },
    }).catch(() => {});

    return {
      success: true,
      message: `Your plan will move to the free tier on ${sub.currentPeriodEnd.toDateString()} — you keep full access until then.`,
      data: { subscription: sub },
    };
  }

  /** Undoes a still-pending `cancelSubscription` — the subscription keeps renewing normally. */
  async reactivateSubscription(sellerId: string, storeId: string) {
    await this.verifyStoreOwnership(storeId, sellerId);

    const sub = await this.subModel.findOne({ storeId, isDelete: false });
    if (!sub) throw new NotFoundException('This store has no platform-plan record yet');
    if (!sub.cancelAtPeriodEnd) {
      throw new BadRequestException('There is no pending cancellation to undo — choose a plan to subscribe instead.');
    }

    sub.cancelAtPeriodEnd = false;
    sub.canceledAt = null;
    sub.cancelReason = null;
    await sub.save();

    if (this.gateway.isProviderDrivenBilling && sub.providerSubscriptionId) {
      await this.gateway.unscheduleProviderCancellation(sub.providerSubscriptionId);
    }

    this.activityLogService.log({
      storeId, category: 'platform_plans', action: 'plan_cancel_reversed',
      description: 'Scheduled cancellation reversed — plan continues renewing normally',
      actorId: sellerId, actorRole: 'seller', targetId: sub._id.toString(), targetType: 'seller_platform_subscription',
    });

    return { success: true, message: 'Your subscription will continue renewing as normal.', data: { subscription: sub } };
  }

  /** Stripe-hosted self-service portal for platform-plan billing — card updates, past invoices — same gateway method the buyer-billing system already uses. */
  async createBillingPortalSession(sellerId: string, storeId: string, returnUrl: string) {
    await this.verifyStoreOwnership(storeId, sellerId);
    const sub = await this.subModel.findOne({ storeId, isDelete: false }).lean();
    if (!sub || !(sub as any).stripeCustomerId) {
      throw new BadRequestException('No Stripe billing profile exists yet for this store — subscribe to a paid plan first.');
    }
    const result = await this.gateway.createBillingPortalSession((sub as any).stripeCustomerId, returnUrl);
    return { success: true, data: result };
  }

  // ═══════════════════════════════════════════════════════════════════════
  // Bank-transfer payments (see src/bank-payments): quote, activate, reverse, lapse
  // ═══════════════════════════════════════════════════════════════════════

  /**
   * What a bank transfer for this plan costs in USD. Same plan + interval = a renewal at full price (the paid
   * period is extended). A different plan = the same prorated amount a card change would charge. Never throws
   * for a renewal of the current plan (unlike changePlan).
   */
  async bankPlanQuote(sellerId: string, storeId: string, planId: string, interval: 'monthly' | 'yearly') {
    await this.verifyStoreOwnership(storeId, sellerId);
    let sub: any = await this.subModel.findOne({ storeId, isDelete: false });
    if (!sub) sub = await this.ensureDefaultSubscription(storeId, sellerId);
    if (!sub) throw new BadRequestException('No platform plans have been configured yet — contact support');
    const [oldPlan, plan]: any[] = await Promise.all([
      this.planModel.findById(sub.platformPlanId).lean(),
      this.planModel.findOne({ _id: planId, isDelete: false, status: 'active' }).lean(),
    ]);
    if (!plan) throw new NotFoundException('That plan is not available');
    if (plan.isCustomPricing) throw new BadRequestException('This plan has custom pricing — please contact Edudeen sales');
    if (plan.isFree) throw new BadRequestException('The free plan needs no payment');
    const renewal = String(sub.platformPlanId) === String(plan._id) && sub.billingInterval === interval && sub.status !== 'trialing' && sub.status !== 'expired';
    const proration = this.computeProration(sub, plan, interval);
    const amountUSD = renewal ? this.round(proration.newAmountUSD) : this.round(Math.max(0, proration.netDue));
    if (amountUSD <= 0) throw new BadRequestException('Nothing to pay — your account credit covers this change. Use "Change plan" instead.');
    return { plan, amountUSD, renewal, fromPlanName: oldPlan?.name ?? null, sellerId: String(sub.sellerId ?? sellerId) };
  }

  /**
   * Gives the store the paid plan after a matching bank transfer. A renewal extends from the current period end;
   * a change starts a fresh period now. Cancels any Stripe subscription (the store now pays by bank) and books
   * a paid invoice (paymentMethodType bank_transfer → the accounting runner posts it to the bank account).
   */
  async activateBankPaidPlan(input: {
    storeId: string; sellerId: string; planId: string; interval: 'monthly' | 'yearly'; amountUSD: number; amountPKR: number; bankPaymentId: string; reference?: string | null;
  }): Promise<{ invoiceId: string; invoiceNumber: string; periodEnd: Date; renewal: boolean }> {
    const plan: any = await this.planModel.findOne({ _id: input.planId, isDelete: false }).lean();
    if (!plan) throw new NotFoundException('Plan not found');
    let sub: any = await this.subModel.findOne({ storeId: input.storeId, isDelete: false });
    if (!sub) sub = await this.ensureDefaultSubscription(input.storeId, input.sellerId);
    if (!sub) throw new BadRequestException('This store has no platform subscription record');
    // A retried activation for the same transfer must not extend twice.
    const existing: any = await this.invoiceModel.findOne({ storeId: input.storeId, providerChargeId: `bank:${input.bankPaymentId}` }).lean();
    if (existing) return { invoiceId: String(existing._id), invoiceNumber: existing.invoiceNumber, periodEnd: sub.currentPeriodEnd, renewal: false };

    const now = new Date();
    const live = ['active', 'past_due'].includes(sub.status) && sub.currentPeriodEnd && new Date(sub.currentPeriodEnd) > now;
    const renewal = live && String(sub.platformPlanId) === String(plan._id) && sub.billingInterval === input.interval;
    const oldPlan: any = await this.planModel.findById(sub.platformPlanId).select('name').lean();

    if (sub.providerSubscriptionId) {
      // Unlink first: Stripe's "subscription deleted" webhook must not find this store and move it to the free plan.
      const stripeId = sub.providerSubscriptionId;
      await this.subModel.updateOne({ _id: sub._id }, { $set: { providerSubscriptionId: null } });
      sub.providerSubscriptionId = null;
      await this.gateway.cancelProviderSubscription(stripeId).catch((err: any) => this.logger.warn(`Stripe cancel on bank switch failed for ${input.storeId}: ${err?.message}`));
    }
    const invoice: any = await this.invoiceModel.create({
      storeId: input.storeId, sellerId: input.sellerId, platformPlanId: String(plan._id),
      invoiceNumber: await this.generateInvoiceNumber(), type: renewal ? 'recurring' : 'initial',
      amountUSD: this.round(input.amountUSD), status: 'paid', paidAt: now,
      providerChargeId: `bank:${input.bankPaymentId}`, paymentMethodType: 'bank_transfer',
    });
    const start = renewal ? new Date(sub.currentPeriodEnd) : now;
    if (!renewal) {
      sub.planHistory = [...(sub.planHistory ?? []), {
        fromPlanId: String(sub.platformPlanId), fromPlanName: oldPlan?.name ?? 'Unknown', toPlanId: String(plan._id), toPlanName: plan.name,
        proratedAmountUSD: this.round(input.amountUSD), changedAt: now,
      }];
      sub.currentPeriodStart = now;
      sub.creditBalanceUSD = 0;
    }
    sub.platformPlanId = String(plan._id);
    sub.billingInterval = input.interval;
    sub.amountUSD = this.round(plan.isFree ? 0 : (input.interval === 'yearly' ? (plan.yearlyPriceUSD ?? (plan.monthlyPriceUSD ?? 0) * 12) : (plan.monthlyPriceUSD ?? 0)));
    sub.currentPeriodEnd = this.addPeriod(start, input.interval);
    sub.nextBillingDate = sub.currentPeriodEnd;
    sub.paymentProvider = 'bank';
    sub.pendingPlanChange = null;
    sub.status = 'active';
    sub.trialEndsAt = null;
    sub.complimentary = null;
    sub.failedPaymentAttempts = 0;
    sub.cancelAtPeriodEnd = false;
    sub.canceledAt = null;
    sub.cancelReason = null;
    sub.totalPaidUSD = this.round((sub.totalPaidUSD ?? 0) + input.amountUSD);
    await sub.save();
    await this.syncFeaturedBadge(input.storeId, plan);
    this.activityLogService.log({
      storeId: input.storeId, category: 'platform_plans', action: renewal ? 'plan_renewed_bank' : 'plan_changed_bank',
      description: `${renewal ? 'Renewed' : 'Moved to'} "${plan.name}" (${input.interval}) by bank transfer — PKR ${Math.round(input.amountPKR).toLocaleString()} ($${input.amountUSD.toFixed(2)})`,
      actorRole: 'system', targetId: String(sub._id), targetType: 'seller_platform_subscription',
      metadata: { bankPaymentId: input.bankPaymentId, invoiceId: String(invoice._id), reference: input.reference ?? null },
    });
    const { sellerName, sellerEmail, storeName } = await this.getSellerAndStoreNames(input.sellerId, input.storeId);
    if (sellerEmail && !renewal) {
      await this.notifications.sendPlanUpgraded(sellerEmail, { sellerName, storeName, fromPlanName: oldPlan?.name ?? 'your previous plan', toPlanName: plan.name, amountUSD: input.amountUSD }).catch(() => undefined);
    }
    return { invoiceId: String(invoice._id), invoiceNumber: invoice.invoiceNumber, periodEnd: sub.currentPeriodEnd, renewal };
  }

  /**
   * Undoes a bank-paid plan the team found was never received: the invoice is marked refunded (the accounting
   * runner reverses the income) and, when it is still the plan that payment bought, the store returns to the free plan.
   */
  async reverseBankPaidPlan(invoiceId: string): Promise<{ downgraded: boolean }> {
    const before: any = await this.invoiceModel.findOne({ _id: invoiceId, status: 'paid' }).lean();
    if (!before) return { downgraded: false };
    const inv: any = await this.invoiceModel.findOneAndUpdate(
      { _id: invoiceId, status: 'paid' },
      { $set: { status: 'refunded', refundedAmountUSD: before.amountUSD, refundedAt: new Date() } },
      { returnDocument: 'after' },
    ).lean();
    if (!inv) return { downgraded: false };
    const sub: any = await this.subModel.findOne({ storeId: inv.storeId, isDelete: false });
    if (!sub || sub.paymentProvider !== 'bank' || String(sub.platformPlanId) !== String(inv.platformPlanId)) return { downgraded: false };
    sub.totalPaidUSD = this.round(Math.max(0, (sub.totalPaidUSD ?? 0) - inv.amountUSD));
    // A renewal stacked on an earlier paid period: take back only this payment's period, when time is still left after it.
    if (inv.type === 'recurring' && sub.currentPeriodEnd) {
      const back = new Date(sub.currentPeriodEnd);
      if (sub.billingInterval === 'yearly') back.setFullYear(back.getFullYear() - 1); else back.setMonth(back.getMonth() - 1);
      if (back > new Date()) {
        sub.currentPeriodEnd = back; sub.nextBillingDate = back;
        await sub.save();
        return { downgraded: false };
      }
    }
    const free = await this.downgradeToFree(sub);
    if (!free) return { downgraded: false };
    await sub.save();
    await this.emailPlanEnded(sub, 'subscription_ended');
    return { downgraded: true };
  }

  /** Bank-paid stores whose period ended more than `graceDays` ago move to the free plan. */
  async expireLapsedBankPlans(graceDays: number, now = new Date()): Promise<{ expired: number; storeIds: string[] }> {
    const cutoff = new Date(now.getTime() - graceDays * 86_400_000);
    const due: any[] = await this.subModel.find({
      paymentProvider: 'bank', status: { $in: ['active', 'past_due'] }, amountUSD: { $gt: 0 }, currentPeriodEnd: { $lte: cutoff }, isDelete: false,
    }).limit(200);
    const storeIds: string[] = [];
    for (const sub of due) {
      const free = await this.downgradeToFree(sub);
      if (!free) continue;
      await sub.save();
      storeIds.push(String(sub.storeId));
      await this.emailPlanEnded(sub, 'subscription_ended');
      this.activityLogService.log({
        storeId: sub.storeId, category: 'platform_plans', action: 'plan_lapsed_bank',
        description: `Bank-paid plan was not renewed within ${graceDays} days of its end — store moved to the ${free.name} plan`,
        actorRole: 'system', targetId: String(sub._id), targetType: 'seller_platform_subscription',
      });
    }
    return { expired: storeIds.length, storeIds };
  }

  // ═══════════════════════════════════════════════════════════════════════
  // Billing automation (renewals)
  // ═══════════════════════════════════════════════════════════════════════

  async processRenewals(): Promise<{ processed: number; succeeded: number; failed: number }> {
    const now = new Date();
    const due = await this.subModel.find({
      status: { $in: ['active', 'past_due'] },
      paymentProvider: 'manual',
      providerSubscriptionId: null, // Stripe-billed stores renew via Stripe's own invoices, never this cron
      amountUSD: { $gt: 0 }, // free-plan stores never "renew" a charge
      cancelAtPeriodEnd: { $ne: true }, // a scheduled cancellation reverts to free at period end instead of renewing
      nextBillingDate: { $lte: now },
      isDelete: false,
    });

    let succeeded = 0, failed = 0;
    for (const sub of due) {
      try {
        const creditToApply = this.round(Math.min(sub.creditBalanceUSD ?? 0, sub.amountUSD));
        const chargeAmount = this.round(sub.amountUSD - creditToApply);
        // Deterministic per billing period: a crash after the charge but before sub.save() (or two
        // instances) re-issues the SAME key, so the provider returns the original charge instead of
        // charging again. (It used to be Date.now()-based, i.e. never deduplicated.)
        const idempotencyKey = `platform_renew_${sub._id.toString()}_${new Date(sub.nextBillingDate as Date).getTime()}`;
        const charge = chargeAmount > 0
          ? await this.gateway.chargeSubscription(sub._id.toString(), chargeAmount, { providerCustomerId: sub.stripeCustomerId ?? undefined, idempotencyKey })
          : { success: true, providerChargeId: null as string | null, paymentMethodType: 'manual' };

        // Same charge already turned into an invoice by an interrupted earlier attempt → reuse it.
        const existing = charge.providerChargeId ? await this.invoiceModel.findOne({ providerChargeId: charge.providerChargeId, storeId: sub.storeId }) : null;
        const invoice = existing ?? await this.invoiceModel.create({
          storeId: sub.storeId, sellerId: sub.sellerId, platformPlanId: sub.platformPlanId,
          invoiceNumber: await this.generateInvoiceNumber(), type: 'recurring',
          amountUSD: chargeAmount, status: charge.success ? 'paid' : 'failed',
          paidAt: charge.success ? now : null, providerChargeId: charge.providerChargeId,
          paymentMethodType: (charge as any).paymentMethodType ?? 'manual',
        });

        if (!existing) {
          await this.recordAttempt({
            storeId: sub.storeId, sellerId: sub.sellerId, attemptType: 'renewal',
            outcome: charge.success ? 'success' : 'failed', amountUSD: chargeAmount,
            failureReason: charge.success ? null : ((charge as any).failureReason ?? 'Payment declined'),
            invoiceId: invoice._id.toString(), providerChargeId: charge.providerChargeId,
          });
        }

        if (charge.success) {
          const periodEnd = this.addPeriod(now, sub.billingInterval as 'monthly' | 'yearly');
          sub.status = 'active';
          sub.currentPeriodStart = now;
          sub.currentPeriodEnd = periodEnd;
          sub.nextBillingDate = periodEnd;
          sub.totalPaidUSD = this.round(sub.totalPaidUSD + chargeAmount);
          sub.creditBalanceUSD = this.round((sub.creditBalanceUSD ?? 0) - creditToApply);
          sub.failedPaymentAttempts = 0;
          succeeded++;
        } else {
          await this.applyDunningFailure(sub, chargeAmount);
          failed++;
        }
        await sub.save();
      } catch (err: any) {
        this.logger.error(`Platform-plan renewal failed for store ${sub.storeId}: ${err?.message}`);
        failed++;
      }
    }

    return { processed: due.length, succeeded, failed };
  }

  /**
   * Admin gives a store free access to any active plan for 1-31 days. No charge, no renewal
   * (amountUSD 0); expireComplimentary() moves the store to the free plan when it ends.
   * Refused while the store is billed by a live Stripe subscription (would double-bill / drop it).
   */
  async adminGrantPlan(adminId: string, storeId: string, planId: string, days: number, reason?: string) {
    const d = Number(days);
    if (!Number.isInteger(d) || d < 1 || d > 31) throw new BadRequestException('Days must be a whole number from 1 to 31');
    const plan: any = await this.planModel.findOne({ _id: planId, status: 'active', isDelete: false });
    if (!plan) throw new NotFoundException('Plan not found or not active');
    const store: any = await this.storeModel.findById(storeId).lean();
    if (!store) throw new NotFoundException('Store not found');
    const sellerId = String(store.sellerId ?? store.seller ?? '');
    let sub: any = await this.subModel.findOne({ storeId, isDelete: false });
    if (!sub) sub = await this.ensureDefaultSubscription(storeId, sellerId);
    if (!sub) throw new BadRequestException('This store has no platform subscription record yet');
    if (sub.providerSubscriptionId) {
      throw new BadRequestException('This store has a live paid subscription. Ask the seller to cancel it first, or wait until it ends.');
    }
    if (sub.paymentProvider === 'bank' && (sub.amountUSD ?? 0) > 0 && sub.currentPeriodEnd && new Date(sub.currentPeriodEnd) > new Date()) {
      throw new BadRequestException(`This store paid for its plan by bank transfer until ${new Date(sub.currentPeriodEnd).toDateString()}. Reverse that payment first, or wait until it ends.`);
    }

    const now = new Date();
    const until = new Date(now.getTime() + d * 24 * 60 * 60 * 1000);
    const fromPlan: any = await this.planModel.findById(sub.platformPlanId).lean();
    sub.planHistory = [...(sub.planHistory ?? []), {
      fromPlanId: String(sub.platformPlanId), fromPlanName: fromPlan?.name ?? '', toPlanId: String(plan._id), toPlanName: plan.name,
      proratedAmountUSD: 0, changedAt: now,
    }];
    sub.platformPlanId = String(plan._id);
    sub.billingInterval = 'monthly';
    sub.amountUSD = 0;
    sub.status = 'active';
    sub.paymentProvider = 'manual';
    sub.trialEndsAt = null;
    sub.currentPeriodStart = now;
    sub.currentPeriodEnd = until;
    sub.nextBillingDate = until;
    sub.cancelAtPeriodEnd = false;
    sub.canceledAt = null;
    sub.cancelReason = null;
    sub.failedPaymentAttempts = 0;
    sub.pendingPlanChange = null;
    sub.complimentary = { until, grantedBy: adminId, reason: reason?.trim().slice(0, 300) || null, grantedAt: now, days: d };
    await sub.save();
    await this.syncFeaturedBadge(storeId, plan);

    await this.activityLogService.log({
      storeId, category: 'platform_plans', action: 'plan_granted_by_admin',
      description: `Admin gave the "${plan.name}" plan free for ${d} day(s), until ${until.toDateString()}${reason ? ` (${reason})` : ''}`,
      actorId: adminId, actorRole: 'admin', targetId: String(sub._id), targetType: 'seller_platform_subscription',
    } as any);
    this.notificationsService.notify({
      recipientId: sub.sellerId, recipientRole: 'seller',
      type: NOTIFICATION_TYPES.PLATFORM_PLAN_RENEWAL_REMINDER,
      title: `You have free ${plan.name} access`,
      body: `Edudeen gave ${store.name ?? 'your store'} the ${plan.name} plan for ${d} day(s), until ${until.toDateString()}.`,
      data: { subscriptionId: String(sub._id), link: `/store/${storeId}/plan-billing` },
    }).catch(() => {});
    return { storeId, planId: String(plan._id), planName: plan.name, until, days: d };
  }

  /** Daily: an admin-granted plan that has run out drops back to the free plan. */
  async expireComplimentary(): Promise<{ expired: number }> {
    const now = new Date();
    const due = await this.subModel.find({ 'complimentary.until': { $lte: now }, isDelete: false });
    let expired = 0;
    for (const sub of due) {
      const freePlan = await this.downgradeToFree(sub);
      if (!freePlan) continue;
      sub.complimentary = null;
      sub.currentPeriodStart = now;
      sub.currentPeriodEnd = this.addPeriod(now, 'monthly');
      sub.nextBillingDate = sub.currentPeriodEnd;
      await sub.save();
      expired++;
      await this.emailPlanEnded(sub, 'grant');
      this.activityLogService.log({
        storeId: sub.storeId, category: 'platform_plans', action: 'plan_grant_expired',
        description: `Admin-granted plan ended — store moved to the ${freePlan.name} plan`,
        actorRole: 'system', targetId: String(sub._id), targetType: 'seller_platform_subscription',
      } as any);
      this.notificationsService.notify({
        recipientId: sub.sellerId, recipientRole: 'seller',
        type: NOTIFICATION_TYPES.PLATFORM_PLAN_RENEWAL_REMINDER,
        title: 'Your free plan access has ended',
        body: 'Choose a plan to keep your plan features.',
        data: { subscriptionId: String(sub._id), link: `/store/${sub.storeId}/plan-billing` },
      }).catch(() => {});
    }
    return { expired };
  }

  /** Trials that have run out and were never converted to a paid card get moved to the free plan (not deleted/blocked). */
  async expireTrials(): Promise<{ expired: number }> {
    const now = new Date();
    const due = await this.subModel.find({ status: 'trialing', trialEndsAt: { $lte: now }, isDelete: false });
    const freePlan = await this.planModel.findOne({ isFree: true, status: 'active', isDelete: false });

    let expired = 0;
    for (const sub of due) {
      if (sub.paymentProvider === 'stripe' && sub.providerSubscriptionId) {
        // A real Stripe subscription exists — Stripe itself will invoice at
        // trial end and we react via webhook; just clear our local flag.
        sub.status = 'active';
      } else if (freePlan && String(sub.platformPlanId) === String((freePlan as any)._id) && ((freePlan as any).trialDays ?? 0) > 0) {
        // The free trial ran out and no paid plan was chosen.
        sub.status = 'expired';
        await sub.save();
        expired++;
        const billingPath = `/store/${sub.storeId}/plan-billing`;
        const { sellerName, sellerEmail, storeName } = await this.getSellerAndStoreNames(sub.sellerId, sub.storeId);
        if (sellerEmail) {
          await this.notifications.sendTrialEnded(sellerEmail, { sellerName, storeName, billingPath }).catch(() => undefined);
        }
        this.notificationsService.notify({
          recipientId: sub.sellerId, recipientRole: 'seller',
          type: NOTIFICATION_TYPES.PLATFORM_PLAN_RENEWAL_REMINDER,
          title: 'Your free trial has ended',
          body: `Choose a plan to keep ${storeName} selling.`,
          data: { subscriptionId: String(sub._id), link: billingPath },
        }).catch(() => {});
        continue;
      } else if (freePlan) {
        sub.platformPlanId = (freePlan as any)._id.toString();
        sub.amountUSD = 0;
        sub.status = 'active';
      } else {
        // No active free plan to move to: leave the record as it is. Clearing the date here used to
        // leave a 'trialing' subscription with no end date ("ends Invalid Date").
        continue;
      }
      sub.trialEndsAt = null;
      await sub.save();
      expired++;
    }
    return { expired };
  }

  /**
   * Safety net for the save hook (webhook / update-query paths, hook failures): stores with an
   * expired plan lose their live listings, stores with a usable plan get paused ones back.
   * Only touches stores that actually need it.
   */
  async reconcileListingsWithPlans(): Promise<{ paused: number; restored: number; stores: number }> {
    const productModel = this.db.repositories.productModel as any;
    const total = { paused: 0, restored: 0, stores: 0 };
    // Trials are also expired here (every minute) so a missed daily 02:45 run can never leave an ended trial live.
    await this.expireTrials().catch((e: any) => this.logger.error(`expireTrials from reconcile failed: ${e?.message}`));
    const [expiredSubs, pausedStoreIds] = await Promise.all([
      this.subModel.find({ status: { $in: [...NO_PLAN_STATUSES] }, isDelete: false }).select('storeId status').lean(),
      productModel.distinct('storeId', { pausedFromStatus: { $ne: null }, isDelete: { $ne: true } }),
    ]);
    const expiredIds = new Set((expiredSubs as any[]).map(s => String(s.storeId)));
    const targets = new Set<string>([...expiredIds, ...(pausedStoreIds as any[]).map(String)]);
    for (const storeId of targets) {
      const status = expiredIds.has(storeId) ? 'expired' : 'active';
      const r = await syncStoreListings(productModel, storeId, status);
      if (r.paused || r.restored) { total.stores++; total.paused += r.paused; total.restored += r.restored; }
    }
    return total;
  }

  /**
   * Executes `cancelSubscription()`'s promise once the paid period the seller
   * already covered actually ends — for manual-provider subs only (a
   * Stripe-driven cancellation resolves itself via the `customer.subscription.deleted`
   * webhook once Stripe's own `cancel_at_period_end` fires). Runs daily via SchedulerService.
   */
  async finalizeScheduledCancellations(): Promise<{ downgraded: number }> {
    const now = new Date();
    const due = await this.subModel.find({
      cancelAtPeriodEnd: true,
      currentPeriodEnd: { $lte: now },
      isDelete: false,
      $or: [{ paymentProvider: 'manual' }, { providerSubscriptionId: null }],
    });

    let downgraded = 0;
    for (const sub of due) {
      const freePlan = await this.downgradeToFree(sub);
      if (!freePlan) continue;
      await sub.save();
      downgraded++;
      await this.emailPlanEnded(sub, 'cancelled');
      this.activityLogService.log({
        storeId: sub.storeId, category: 'platform_plans', action: 'plan_downgraded_cancellation',
        description: `Scheduled cancellation reached period end — store moved to the ${freePlan.name} plan`,
        actorRole: 'system', targetId: sub._id.toString(), targetType: 'seller_platform_subscription',
      });
    }
    return { downgraded };
  }

  /** Sends a one-time "trial ends in ≤3 days" email per store — runs daily via SchedulerService. */
  async sendTrialEndingReminders(): Promise<{ sent: number }> {
    const REMINDER_WINDOW_DAYS = 3;
    const now = new Date();
    const windowEnd = new Date(now.getTime() + REMINDER_WINDOW_DAYS * 24 * 60 * 60 * 1000);

    const due = await this.subModel.find({
      status: 'trialing', trialReminderSent: false,
      trialEndsAt: { $gte: now, $lte: windowEnd }, isDelete: false,
    });

    let sent = 0;
    for (const sub of due) {
      const [{ sellerName, sellerEmail, storeName }, plan] = await Promise.all([
        this.getSellerAndStoreNames(sub.sellerId, sub.storeId),
        this.planModel.findById(sub.platformPlanId).select('name').lean(),
      ]);
      const trialEndsAt: Date = sub.trialEndsAt ?? now;
      const daysLeft = Math.max(0, Math.round((trialEndsAt.getTime() - now.getTime()) / (24 * 60 * 60 * 1000)));
      const billingPath = `/store/${sub.storeId}/plan-billing`;
      if (sellerEmail) {
        await this.notifications.sendTrialEndingSoon(sellerEmail, {
          sellerName, storeName, planName: (plan as any)?.name ?? 'your plan',
          amountUSD: sub.amountUSD, daysLeft, trialEndsAt, billingPath,
        });
      }
      this.notificationsService.notify({
        recipientId: sub.sellerId,
        recipientRole: 'seller',
        type: NOTIFICATION_TYPES.PLATFORM_PLAN_RENEWAL_REMINDER,
        title: 'Your free trial is ending',
        body: `Your ${storeName} free trial ends in ${daysLeft} day(s). Choose a plan to keep selling.`,
        data: { subscriptionId: String(sub._id), link: billingPath },
      }).catch(() => {});
      sub.trialReminderSent = true;
      await sub.save();
      sent++;
    }
    return { sent };
  }

  // ═══════════════════════════════════════════════════════════════════════
  // Stripe webhook handlers
  // ═══════════════════════════════════════════════════════════════════════

  @OnEvent('stripe.invoice.payment_succeeded')
  async handleInvoicePaymentSucceeded(invoice: any): Promise<void> {
    const providerSubscriptionId: string | undefined = typeof invoice.subscription === 'string' ? invoice.subscription : invoice.subscription?.id;
    if (!providerSubscriptionId) return;
    const sub = await this.subModel.findOne({
      isDelete: false,
      $or: [{ providerSubscriptionId }, { 'pendingPlanChange.providerSubscriptionId': providerSubscriptionId }],
    });
    if (!sub) return; // not one of ours — belongs to the buyer-VIP-plan system instead
    if (await this.invoiceModel.exists({ stripeInvoiceId: invoice.id })) return; // duplicate webhook delivery

    // Payment for a purchase that was waiting on Stripe confirmation: NOW the plan changes.
    const pending = sub.pendingPlanChange;
    if (pending && pending.providerSubscriptionId === providerSubscriptionId) {
      sub.platformPlanId = pending.platformPlanId;
      sub.billingInterval = pending.billingInterval;
      sub.amountUSD = pending.amountUSD;
      sub.providerSubscriptionId = pending.providerSubscriptionId;
      sub.paymentProvider = 'stripe';
      sub.planHistory = [...(sub.planHistory ?? []), pending.historyEntry as any];
      sub.pendingPlanChange = null;
      sub.creditBalanceUSD = 0;
      sub.cancelAtPeriodEnd = false;
      sub.canceledAt = null;
      sub.cancelReason = null;
    }

    const amountUSD = this.round((invoice.amount_paid ?? 0) / 100);
    const line = invoice.lines?.data?.[0];
    const periodEnd = line?.period?.end ? new Date(line.period.end * 1000) : this.addPeriod(new Date(), sub.billingInterval as any);
    const providerChargeId = typeof invoice.payment_intent === 'string' ? invoice.payment_intent : invoice.payment_intent?.id ?? null;

    await this.invoiceModel.create({
      storeId: sub.storeId, sellerId: sub.sellerId, platformPlanId: sub.platformPlanId,
      invoiceNumber: await this.generateInvoiceNumber(),
      type: invoice.billing_reason === 'subscription_create' ? 'initial' : 'recurring',
      amountUSD, status: 'paid', paidAt: new Date(), providerChargeId, stripeInvoiceId: invoice.id,
      hostedInvoiceUrl: invoice.hosted_invoice_url ?? null, invoicePdfUrl: invoice.invoice_pdf ?? null,
      paymentMethodType: 'card',
    });

    sub.status = 'active';
    sub.currentPeriodStart = new Date();
    sub.currentPeriodEnd = periodEnd;
    sub.nextBillingDate = periodEnd;
    sub.totalPaidUSD = this.round(sub.totalPaidUSD + amountUSD);
    sub.failedPaymentAttempts = 0;
    await sub.save();

    const plan = await this.planModel.findById(sub.platformPlanId).lean();
    await this.syncFeaturedBadge(sub.storeId, plan);

    this.activityLogService.log({
      storeId: sub.storeId, category: 'platform_plans', action: 'plan_renewed',
      description: `Platform-plan Stripe invoice ${invoice.id} paid — $${amountUSD.toFixed(2)}`,
      actorRole: 'system', targetId: sub._id.toString(), targetType: 'seller_platform_subscription',
    });
  }

  @OnEvent('stripe.invoice.payment_failed')
  async handleInvoicePaymentFailed(invoice: any): Promise<void> {
    const providerSubscriptionId: string | undefined = typeof invoice.subscription === 'string' ? invoice.subscription : invoice.subscription?.id;
    if (!providerSubscriptionId) return;
    const sub = await this.subModel.findOne({
      isDelete: false,
      $or: [{ providerSubscriptionId }, { 'pendingPlanChange.providerSubscriptionId': providerSubscriptionId }],
    });
    if (!sub) return; // not one of ours
    // The FIRST payment of a not-yet-applied upgrade failed: the store never had that plan, so
    // there is nothing to dun or downgrade — it just stays on its current plan.
    if (sub.pendingPlanChange?.providerSubscriptionId === providerSubscriptionId) return;
    const amountUSD = this.round((invoice.amount_due ?? 0) / 100);
    await this.applyDunningFailure(sub, amountUSD);
    await sub.save();
  }

  @OnEvent('stripe.customer.subscription.deleted')
  async handleSubscriptionDeleted(subscription: any): Promise<void> {
    const sub = await this.subModel.findOne({ providerSubscriptionId: subscription.id, isDelete: false });
    if (!sub) return;
    // Covers both a scheduled cancelSubscription() reaching its period end on
    // Stripe's side and any other way a Stripe subscription ends — either way
    // the store lands on the free plan, never with no plan at all.
    await this.downgradeToFree(sub);
    sub.providerSubscriptionId = null;
    await sub.save();
    await this.emailPlanEnded(sub, 'subscription_ended');
  }

  // ═══════════════════════════════════════════════════════════════════════
  // Seller Overview — cross-store view
  // ═══════════════════════════════════════════════════════════════════════

  async getSellerOverview(sellerId: string) {
    const stores = await this.storeModel.find({ sellerId, isDelete: false }).select('name slug logo status').lean();
    const storeIds = stores.map((s: any) => s._id.toString());

    const [subs, plans] = await Promise.all([
      this.subModel.find({ storeId: { $in: storeIds }, isDelete: false }).lean(),
      this.planModel.find({ isDelete: false }).lean(),
    ]);
    const subByStore = Object.fromEntries(subs.map((s: any) => [s.storeId, s]));
    const planMap = Object.fromEntries(plans.map((p: any) => [p._id.toString(), p]));

    const rows = stores.map((store: any) => {
      const sub = subByStore[store._id.toString()];
      const plan = sub ? planMap[sub.platformPlanId] : null;
      return {
        storeId: store._id, storeName: store.name, storeSlug: store.slug, storeStatus: store.status,
        platformPlan: plan ? { id: plan._id, name: plan.name, isFree: plan.isFree } : null,
        subscriptionStatus: sub?.status ?? 'none', nextBillingDate: sub?.nextBillingDate ?? null,
        totalPaidUSD: sub?.totalPaidUSD ?? 0,
      };
    });

    return {
      success: true,
      data: {
        storeCount: stores.length,
        totalPlatformSpendUSD: this.round(rows.reduce((s, r) => s + r.totalPaidUSD, 0)),
        stores: rows,
      },
    };
  }
}
