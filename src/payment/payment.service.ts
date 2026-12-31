import { EventEmitter2 } from '@nestjs/event-emitter';
import { resolvePackageDispatchDays } from 'src/common/dispatch.util';
import { STORE_SHIPPING_SELECT, isStoreShippingConfigured } from 'src/store/store-shipping.util';
import {
  Injectable,
  Optional,
  BadRequestException,
  NotFoundException,
  ConflictException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DatabaseService } from 'src/database/databaseservice';
import { NotificationsService } from 'src/notifications/notifications.service';
import { NOTIFICATION_TYPES } from 'src/notifications/notification.types';
import { isLowStock } from 'src/inventory/stock-threshold.util';
import { PromotionsService } from 'src/promotions/promotions.service';
import { FinanceService } from 'src/finance/finance.service';
import { AdminConfigService } from 'src/admin-config/admin-config.service';
import { ExchangeRateService } from 'src/exchange-rate/exchange-rate.service';
import { ActivityLogService } from 'src/activity-log/activity-log.service';
import { GiftCardsService } from 'src/gift-cards/gift-cards.service';
import { StripeConnectService } from 'src/stripe-connect/stripe-connect.service';
import { CommissionRulesService } from 'src/commission-rules/commission-rules.service';
import Stripe from 'stripe';
import { orderPlacedEmail } from 'src/notifications/templates/notification-email.template';
import { getHostedProvider } from './providers/hosted-providers.registry';
import { CARD_UNAVAILABLE_MESSAGE, isStripeCheckoutEnabled } from './stripe-checkout.flag';
import { evaluateCod, withCodFee } from './cod-rules.util';
import { TrustService } from '../trust/trust.service';
import { DeliveryOfferService } from '../delivery-offer/delivery-offer.service';
import { TrustAdvanceService } from '../trust/trust-advance.service';
import { ShippingRatesService } from 'src/checkout/shipping-rates.service';
import { ShippingQuoteService } from 'src/checkout/shipping-quote.service';
import type { CodCollector } from 'src/checkout/courier-settings.util';
import type { HostedRedirect, VerifiedCallback } from './providers/payment-provider.types';
import { WalletService } from '../wallet/wallet.service';

/** Order.shippingAddress.zipCode is required; pickup-point parcels carry this instead of the buyer's zip. */
export const PICKUP_ZIP_PLACEHOLDER = '-';

/** The id of the Order that actually holds this store's items (a checkout yields up to two Orders —
 *  digital and physical — and a gift card / reward voucher belongs to ONE store). Falls back to the
 *  first Order only if no sub-order matches. */
export function orderIdForStore(createdOrders: any[], storeId: string | null | undefined): string {
  const match = storeId ? createdOrders.find((o: any) => (o.sellerOrders ?? []).some((so: any) => so.storeId === storeId)) : null;
  return String((match ?? createdOrders[0])?._id ?? '');
}

/** Default cap on free orders one buyer may place in a rolling 24h (env FREE_ORDERS_PER_USER_PER_DAY overrides it). */
export const DEFAULT_FREE_ORDERS_PER_USER_PER_DAY = 20;

@Injectable()
export class PaymentService {
  private stripe: InstanceType<typeof Stripe> | undefined;
  // Derived once from the actual configured secret key, not a second env
  // var someone has to remember to keep in sync — see stripeWebhook() below
  // for why this matters.
  private isLiveMode = false;

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly notificationsService: NotificationsService,
    private readonly configService: ConfigService,
    private readonly promotionsService: PromotionsService,
    private readonly financeService: FinanceService,
    private readonly adminConfigService: AdminConfigService,
    private readonly exchangeRateService: ExchangeRateService,
    private readonly activityLogService: ActivityLogService,
    private readonly giftCardsService: GiftCardsService,
    private readonly stripeConnectService: StripeConnectService,
    private readonly commissionRulesService: CommissionRulesService,
    @Optional() private readonly shippingRates?: ShippingRatesService,
    @Optional() private readonly shippingQuotes?: ShippingQuoteService,
    @Optional() private readonly events?: EventEmitter2,
    @Optional() private readonly trust?: TrustService,
    @Optional() private readonly trustAdvance?: TrustAdvanceService,
    @Optional() private readonly deliveryOffer?: DeliveryOfferService,
    @Optional() private readonly wallet?: WalletService,
  ) {
    const secretKey = this.configService
      .get<string>('STRIPE_SECRET_KEY')
      ?.trim();
    if (secretKey) {
      this.isLiveMode = secretKey.startsWith('sk_live_');
      this.stripe = new Stripe(secretKey, {
        apiVersion: '2025-04-30.basil' as any,
      });
      if (!(this.configService.get<string>('STRIPE_PUBLISHABLE_KEY') ?? '').trim()) {
        console.warn(
          '[PaymentService] STRIPE_PUBLISHABLE_KEY not set — card is reported as UNAVAILABLE to the web/admin until it is set (use the same pk_ key as VITE_STRIPE_PUBLISHABLE_KEY).',
        );
      }
    } else {
      // Matches the pattern in subscriptions/payment-gateway — degrade
      // gracefully rather than crash the whole app when the key hasn't
      // been provisioned yet. Cash on Delivery keeps working regardless.
      console.warn(
        '[PaymentService] STRIPE_SECRET_KEY not set — online card payments are disabled. Cash on Delivery still works.',
      );
    }
  }

  private round(n: number) {
    return Math.round(n * 100) / 100;
  }

  /**
   * Tells a seller when an order takes a physical variant to "low" or "out of stock".
   * Fires only on the crossing (stock was above the line before this order), one notice per variant.
   */
  private async notifyStockCrossings(createdOrders: any[]) {
    const lines: { variantId: string; qty: number; storeId: string; sellerId: string; name: string }[] = [];
    for (const o of createdOrders) {
      for (const so of o.sellerOrders ?? []) {
        for (const it of so.items ?? []) {
          if (it.type === 'physical' && it.variantId) {
            lines.push({ variantId: String(it.variantId), qty: Number(it.quantity) || 0, storeId: String(so.storeId), sellerId: String(so.sellerId), name: String(it.name ?? 'A product') });
          }
        }
      }
    }
    if (!lines.length) return;
    const variants: any[] = await this.databaseService.repositories.productVariantModel
      .find({ _id: { $in: [...new Set(lines.map((l) => l.variantId))] } })
      .select('stock unlimitedStock productId')
      .lean();
    const byId = new Map(variants.map((v) => [String(v._id), v]));
    // Each product may have its own "running low" line; the rule itself is the shared isLowStock helper.
    const prodRows: any[] = await (this.databaseService.repositories.productModel as any)
      .find({ _id: { $in: [...new Set(variants.map((v) => String(v.productId)))] } })
      .select('lowStockThreshold')
      .lean();
    const thresholdOf = new Map(prodRows.map((p) => [String(p._id), p.lowStockThreshold]));
    // When the WHOLE product is now empty the stock-visibility sync hides it and sends its own "out of stock" notice + e-mail
    // (inventory/stock-visibility.service), so the per-variant notice below is skipped for that case (no double message).
    const siblings: any[] = await this.databaseService.repositories.productVariantModel
      .find({ productId: { $in: [...new Set(variants.map((v) => String(v.productId)))] }, isDelete: false })
      .select('productId stock unlimitedStock')
      .lean();
    const productTotal = new Map<string, number>();
    const productUnlimited = new Set<string>();
    for (const s of siblings) {
      const k = String(s.productId);
      if (s.unlimitedStock) productUnlimited.add(k);
      productTotal.set(k, (productTotal.get(k) ?? 0) + Number(s.stock ?? 0));
    }
    const done = new Set<string>();
    for (const l of lines) {
      const v = byId.get(l.variantId);
      if (!v || v.unlimitedStock || done.has(l.variantId)) continue;
      const now = Number(v.stock ?? 0);
      const before = now + l.qty;
      const limit = thresholdOf.get(String(v.productId));
      const wholeProductEmpty = !productUnlimited.has(String(v.productId)) && (productTotal.get(String(v.productId)) ?? 0) <= 0;
      const out = now <= 0 && before > 0;
      if (out && wholeProductEmpty) continue;
      const low = !out && isLowStock(now, limit) && !isLowStock(before, limit) && before > 0;
      if (!out && !low) continue;
      done.add(l.variantId);
      this.notificationsService
        .notify({
          recipientId: l.sellerId,
          recipientRole: 'seller',
          type: out ? NOTIFICATION_TYPES.OUT_OF_STOCK : NOTIFICATION_TYPES.LOW_STOCK,
          title: out ? 'Out of stock' : 'Running low on stock',
          body: out ? `"${l.name}" is out of stock. Restock it so buyers can keep ordering.` : `"${l.name}" has only ${now} left.`,
          data: { storeId: l.storeId, variantId: l.variantId, link: `/store/${l.storeId}/inventory` },
        })
        .catch(() => {});
    }
  }

  /**
   * Stripe Connect destination-charge routing switch — env
   * `STRIPE_CONNECT_DIRECT_CHARGES`, off unless explicitly 'true'. When off
   * the platform collects every payment and pays sellers from the internal
   * ledger (see FinanceService.processScheduledPayouts); the Connect path in
   * `initiatePayment` is kept intact behind this flag.
   */
  private get connectDirectChargesEnabled(): boolean {
    const raw = this.configService.get<string>('STRIPE_CONNECT_DIRECT_CHARGES');
    return String(raw ?? '').trim().toLowerCase() === 'true';
  }

  /**
   * Issues a real Stripe refund for a specific amount against an already-
   * completed PaymentTransaction — used by the admin/seller-initiated
   * refund-request flow (RefundRequestService), which needs a targeted,
   * item-level refund rather than the whole charge. `amountInPaymentCurrency`
   * must already be in the same currency Stripe actually charged
   * (PaymentTransaction.currency — always USD, per the currency-rail
   * guard in `initiatePayment`) — Stripe enforces it can never exceed the
   * original charge or be issued in a different currency, which is exactly
   * the "refund never uses today's FX rate" guarantee for this rail.
   */
  /** Issues a targeted Stripe refund for a caller (e.g. RefundRequestService)
   *  that has ALREADY done its own correctly-attributed ledger reversal.
   *  Stripe will still emit a `charge.refunded` webhook for this refund —
   *  we immediately bump `PaymentTransaction.amountRefunded` here (rather
   *  than waiting for that webhook) so `handleChargeRefunded`'s
   *  `newRefundDelta` computes to ~0 and skips re-reversing the ledger a
   *  second time via its own proportional-across-all-sellers math. Without
   *  this, the caller's precise per-seller reversal gets silently redone
   *  (and double-counted) by the generic webhook handler once it lands. */
  async refundStripePaymentIntent(
    stripePaymentIntentId: string,
    amountInPaymentCurrency: number,
    idempotencyKey: string,
  ): Promise<{ id: string } | null> {
    if (!this.stripe) return null;

    // A Connect-settled charge already transferred the buyer's money to the
    // seller's own account — a plain refund would try to pull it back out of
    // the PLATFORM's balance instead (which never received it), so it must
    // explicitly reverse the original transfer. `refund_application_fee`
    // likewise gives back Edudeen's own commission cut on the refunded
    // portion, matching real-world refund expectations.
    const transaction = await this.databaseService.repositories.paymentTransactionModel
      .findOne({ stripePaymentIntentId, isDelete: false })
      .select('settledViaConnect');
    const connectFlags = transaction?.settledViaConnect
      ? { reverse_transfer: true, refund_application_fee: true }
      : {};

    const refund = await this.stripe.refunds.create(
      {
        payment_intent: stripePaymentIntentId,
        amount: Math.round(amountInPaymentCurrency * 100),
        ...connectFlags,
      },
      { idempotencyKey },
    );
    await this.databaseService.repositories.paymentTransactionModel.findOneAndUpdate(
      { stripePaymentIntentId, isDelete: false },
      { $inc: { amountRefunded: this.round(amountInPaymentCurrency) } },
    );
    return { id: refund.id };
  }

  private assertStripeConfigured(): InstanceType<typeof Stripe> {
    if (!this.stripe) {
      throw new BadRequestException(
        'Online payments are not configured yet. Please use Cash on Delivery.',
      );
    }
    return this.stripe;
  }

  /** Creates (or reuses) a Stripe PaymentIntent for a checkout and returns
   *  the client secret the app needs to present Stripe's PaymentSheet. */
  /** The amount a Stripe charge for this checkout must be, derived from the
   *  checkout's CURRENT items/total. Used at initiate time and again at
   *  finalize time so a PaymentIntent can never be honoured for a total the
   *  checkout no longer has. */
  private computeChargeAmount(checkout: any, scope: 'full' | 'digital_only'): number {
    if (scope !== 'digital_only') return checkout.totalAmount;
    const digitalItems = (checkout.items as any[]).filter((i) => i.type === 'digital');
    // digitalItems[].totalPrice is each item's OWN native seller currency
    // (never converted at checkout-item level — only checkout.totalAmount
    // is) — convert per line into checkout.currency with this checkout's own
    // frozen fxSnapshots rather than a fresh rate.
    return this.round(
      digitalItems.reduce(
        (sum: number, i: any) =>
          sum +
          this.exchangeRateService.convertWithSnapshots(
            i.totalPrice,
            i.currency ?? checkout.currency,
            checkout.currency,
            (checkout.fxSnapshots as any) ?? [],
          ),
        0,
      ),
    );
  }

  async initiatePayment(userId: string, body: any) {
    // Buyer card checkout is switched off unless STRIPE_CHECKOUT_ENABLED=true (other Stripe features are unaffected).
    if (!isStripeCheckoutEnabled()) throw new BadRequestException(CARD_UNAVAILABLE_MESSAGE);
    const stripe = this.assertStripeConfigured();

    // For a mixed (digital + physical) cart the buyer can choose either
    // 'full' (pay the whole checkout online, no COD) or 'split' (digital
    // online now, physical COD on delivery) — defaults to 'full' so a
    // non-mixed cart's single "Pay Online" button needs no changes.
    const { checkoutId, paymentMode } = body;
    if (!checkoutId) throw new BadRequestException('checkoutId is required');

    const { checkoutModel, paymentTransactionModel, productVariantModel } =
      this.databaseService.repositories;

    const checkout = await checkoutModel.findOne({
      _id: checkoutId,
      userId,
      isDelete: false,
    });
    if (!checkout) throw new NotFoundException('Checkout not found');
    if (checkout.status === 'completed')
      throw new BadRequestException('Checkout already completed');
    if (checkout.status === 'cancelled')
      throw new BadRequestException('Checkout is cancelled');
    if (checkout.status === 'expired')
      throw new BadRequestException('Checkout has expired');
    if (checkout.expiredAt && checkout.expiredAt < new Date()) {
      await checkoutModel.findByIdAndUpdate(checkout._id, {
        status: 'expired',
      });
      throw new BadRequestException('Checkout has expired');
    }

    const physicalItems = checkout.items.filter(
      (i: any) => i.type === 'physical',
    );
    for (const item of physicalItems) {
      const variant = await productVariantModel.findOne({
        _id: item.variantId,
        isDelete: false,
      });
      if (!variant)
        throw new BadRequestException(`Item not available: ${item.name}`);
      if (!variant.unlimitedStock && variant.stock < item.quantity) {
        throw new BadRequestException(`Insufficient stock for ${item.name}`);
      }
    }

    await this.assertStoresStillActive(checkout);
    await this.assertAppliedCouponStillValid(checkout);
    // Free delivery offer: still qualifies, and a split (part cash on delivery) does not keep it.
    await this.deliveryOffer?.validateForPayment(
      checkout,
      paymentMode === 'split' ? 'split' : 'stripe',
    );

    // A mixed cart (physical + digital together) charges only the
    // digital-items subtotal online when the buyer picked 'split' — the
    // physical portion is then settled via COD once this payment succeeds
    // (see `createOrder`/`finalizePaymentIntent`). Picking 'full' (or a
    // non-mixed cart, where this flag is meaningless) charges everything.
    const digitalItems = checkout.items.filter((i: any) => i.type === 'digital');
    const isMixed = physicalItems.length > 0 && digitalItems.length > 0;
    const useSplit = isMixed && paymentMode === 'split';

    // 'split' settles its physical portion via COD on delivery — same
    // per-seller opt-out check as plain COD (codPayment, above). Checkout
    // creation already hides 'split' as an option when this would fail, but
    // this endpoint doesn't trust that client-side state alone.
    if (useSplit) {
      if ((checkout as any).deliveryType === 'pickup')
        throw new BadRequestException('Part cash on delivery is not available for pickup-point orders. Please pay the full amount online.');
      const physicalStoreIds = [...new Set(physicalItems.map((i: any) => i.storeId))];
      const codDisabledStores = await this.codBlockedStores(physicalStoreIds as string[]);
      if (codDisabledStores.length > 0) {
        throw new BadRequestException(
          `Cash on Delivery isn't available for: ${codDisabledStores.map((s: any) => s.name).join(', ')} — please pay the full amount online instead.`,
        );
      }
      // Admin's per-package COD limit (the fee is added later, when the orders are created).
      await this.prepareCodCheckout({ ...checkout.toObject?.() ?? checkout }, true);
      if (this.trust) {
        const physicalOnly = { ...(checkout.toObject?.() ?? checkout), items: physicalItems };
        const t = await this.trust.enforceCod(userId, physicalOnly);
        await this.databaseService.repositories.checkoutModel.updateOne({ _id: checkout._id }, { $set: { trustAssessment: t } });
      }
    }
    // digitalItems[].totalPrice is each item's OWN native seller currency
    // (never converted at checkout-item level — only checkout.totalAmount
    // is) — must be converted per line into checkout.currency before
    // summing, same rule as CheckoutService.convertedSubtotal, using this
    // checkout's own frozen fxSnapshots rather than a fresh rate.
    const chargeAmount = this.computeChargeAmount(checkout, useSplit ? 'digital_only' : 'full');
    // Nothing to charge: Stripe rejects a 0 amount. A fully-free checkout has its own confirmation endpoint.
    if (!(chargeAmount > 0)) {
      throw new BadRequestException(
        checkout.totalAmount === 0
          ? 'This order is free — confirm it without a payment (free checkout).'
          : 'There is nothing to pay online for this order — choose another payment option.',
      );
    }
    await this.assertGiftCardStillCovers(checkout);
    const paymentScope = useSplit ? 'digital_only' : 'full';

    const amountCents = Math.round(chargeAmount * 100);

    // Idempotency key includes the amount so a retry with the SAME total
    // safely dedupes (no duplicate PaymentIntents on a double-tap/network
    // retry), while a genuinely different total (e.g. shipping changed
    // after a first attempt was abandoned) gets a fresh key instead of
    // colliding with Stripe's idempotency cache of the old request.
    const idempotencyKey = `checkout_${checkout._id.toString()}_${amountCents}`;

    const existing = await paymentTransactionModel.findOne({
      checkoutId: checkout._id.toString(),
      status: 'pending',
      paymentType: 'stripe',
      isDelete: false,
    });

    if (existing?.stripePaymentIntentId) {
      try {
        const pi = await stripe.paymentIntents.retrieve(
          existing.stripePaymentIntentId,
        );
        const reusable = [
          'requires_payment_method',
          'requires_confirmation',
          'requires_action',
        ].includes(pi.status);
        const amountMatches = pi.amount === amountCents;
        if (reusable && amountMatches) {
          return {
            success: true,
            message: 'Payment already initiated',
            data: {
              clientSecret: pi.client_secret,
              paymentIntentId: pi.id,
              amount: chargeAmount,
              currency: checkout.currency,
            },
          };
        }
        if (reusable)
          await stripe.paymentIntents.cancel(pi.id).catch(() => null);
        await paymentTransactionModel.findByIdAndUpdate(existing._id, {
          status: 'failed',
        });
      } catch {
        await paymentTransactionModel.findByIdAndUpdate(existing._id, {
          status: 'failed',
        });
      }
    }

    // Seller's own payment gateway (Stripe Connect) — route the charge
    // directly to a connected seller's own account instead of the
    // platform's shared one, IF this checkout is single-store (a
    // PaymentIntent's `transfer_data.destination` only supports ONE
    // destination account, so a legacy/edge-case multi-store cart is never
    // routed this way — it falls back to today's shared-account + internal
    // ledger/payout flow, unchanged) AND the whole checkout is being paid
    // online in one go (not 'split' — a partial digital-only charge routed
    // to one seller while the rest settles via COD to nobody-in-particular
    // would be a confusing mix, so Connect only ever applies to a 'full'
    // charge). See StripeConnectService/OrdersService.recordSale's gate on
    // SellerOrder.settledViaConnect for the other half of this feature.
    //
    // OFF by default (platform-collects-all marketplace model): unless
    // STRIPE_CONNECT_DIRECT_CHARGES=true, every charge settles to the
    // platform's own Stripe account, `settledViaConnect` stays false, and the
    // sale flows through the internal ledger → monthly payout like any other.
    const checkoutStoreIds = [...new Set(checkout.items.map((i: any) => i.storeId))];
    let connectAccountId: string | null = null;
    let applicationFeeAmountCents = 0;
    if (this.connectDirectChargesEnabled && !useSplit && checkoutStoreIds.length === 1) {
      connectAccountId = await this.stripeConnectService.getEligibleConnectAccountForStore(checkoutStoreIds[0]);
      if (connectAccountId) {
        const { rate } = await this.commissionRulesService.resolveRate(checkoutStoreIds[0]);
        // Commission is on the sale only — never on shipping. A seller-fulfilled store keeps
        // the shipping line (no fee on it); on a platform-fulfilled store the platform keeps it
        // (the whole shipping amount goes in the application fee).
        const shippingCents = Math.min(amountCents, Math.round((checkout.shippingFee || 0) * 100));
        const storeDoc: any = await this.databaseService.repositories.storeModel.findById(checkoutStoreIds[0]).select('fulfillmentMode').lean();
        applicationFeeAmountCents =
          Math.round((amountCents - shippingCents) * rate) + (storeDoc?.fulfillmentMode === 'platform' ? shippingCents : 0);
      }
    }

    let paymentIntent: any;
    try {
      paymentIntent = await stripe.paymentIntents.create(
        {
          amount: amountCents,
          currency: checkout.currency?.toLowerCase() || 'usd',
          metadata: { checkoutId: checkout._id.toString(), userId },
          automatic_payment_methods: {
            enabled: true,
            allow_redirects: 'never',
          },
          ...(connectAccountId
            ? {
                transfer_data: { destination: connectAccountId },
                application_fee_amount: applicationFeeAmountCents,
              }
            : {}),
        },
        { idempotencyKey },
      );
    } catch (err: any) {
      throw new BadRequestException(
        `Payment initiation failed: ${err?.message || 'Stripe error'}`,
      );
    }

    await paymentTransactionModel.create({
      userId,
      checkoutId: checkout._id.toString(),
      paymentType: 'stripe',
      amount: chargeAmount,
      currency: checkout.currency,
      fxSnapshots: checkout.fxSnapshots,
      paymentScope,
      status: 'pending',
      stripePaymentIntentId: paymentIntent.id,
      stripeClientSecret: paymentIntent.client_secret,
      settledViaConnect: !!connectAccountId,
      stripeConnectedAccountId: connectAccountId,
    });

    await checkoutModel.findByIdAndUpdate(checkoutId, {
      paymentType: 'stripe',
      status: 'payment_pending',
    });

    return {
      success: true,
      message: 'Payment initiated',
      data: {
        clientSecret: paymentIntent.client_secret,
        paymentIntentId: paymentIntent.id,
        amount: chargeAmount,
        currency: checkout.currency,
      },
    };
  }

  /** Verifies the Stripe signature and finalizes the order on
   *  `payment_intent.succeeded`. This is the source of truth for turning a
   *  paid PaymentIntent into real order(s) — `getPaymentStatus` below can
   *  also trigger the same finalize path as a client-polling fallback in
   *  case the webhook is delayed or (in local dev, without a public URL)
   *  never arrives at all. */
  async stripeWebhook(rawBody: Buffer, signature: string) {
    const stripe = this.assertStripeConfigured();
    // A live STRIPE_SECRET_KEY always verifies against STRIPE_WEBHOOK_SECRET
    // only — never STRIPE_WEBHOOK_SECRET_TEST, even if that var is still
    // sitting in the environment from an earlier test-mode setup. Stripe
    // signs a live endpoint's events with that endpoint's own secret, so a
    // stale test secret taking priority here would fail every real webhook's
    // signature check in production. Test mode keeps preferring the TEST
    // secret (falling back to the general one) exactly as before.
    const webhookSecret = this.isLiveMode
      ? this.configService.get<string>('STRIPE_WEBHOOK_SECRET') || ''
      : this.configService.get<string>('STRIPE_WEBHOOK_SECRET_TEST') ||
        this.configService.get<string>('STRIPE_WEBHOOK_SECRET') ||
        '';

    let event: any;
    try {
      event = stripe.webhooks.constructEvent(rawBody, signature, webhookSecret);
    } catch {
      throw new BadRequestException('Invalid Stripe webhook signature');
    }

    // Dedup on the Stripe event id — a redelivered event fails this unique
    // insert and is treated as an already-processed no-op, independent of
    // the incidental protection PaymentTransaction's own status-transition
    // guard happens to provide. See StripeWebhookEvent's schema comment.
    try {
      await this.databaseService.repositories.stripeWebhookEventModel.create({
        eventId: event.id,
        eventType: event.type,
      });
    } catch (err: any) {
      if (err?.code === 11000) {
        return { received: true }; // already processed this exact event
      }
      throw err;
    }

    // Everything below used to swallow its own errors (`.catch(console.error)`)
    // and unconditionally `return { received: true }` regardless of outcome —
    // meaning a transient failure here (a DB hiccup, an unhandled edge case)
    // silently dropped the event forever: Stripe saw HTTP 200 so it never
    // retried, and there was no queue behind this handler to retry it either.
    // Now a failure here is rethrown (→ a non-2xx response), which puts the
    // event back into Stripe's own retry schedule — and the dedup row we just
    // inserted is deleted first so the retry isn't immediately swallowed as
    // "already processed" by the dedup check above.
    try {
      if (event.type === 'payment_intent.succeeded') {
        const paymentIntent = event.data.object;
        // A gift-card purchase (GiftCardsService.createPurchaseIntent) is a
        // standalone PaymentIntent with no PaymentTransaction/Checkout
        // behind it — route it to its own finalizer instead of
        // finalizePaymentIntent, which only knows about checkout orders.
        if (paymentIntent.metadata?.purpose === 'gift_card_purchase') {
          await this.giftCardsService.finalizeGiftCardPurchase(paymentIntent);
        } else if (paymentIntent.metadata?.purpose === 'cod_advance') {
          // Trust & Safety advance on a placed COD order: recorded by TrustAdvanceService (no checkout to finalize).
          await this.trustAdvance?.onStripePaid(paymentIntent);
        } else {
          await this.finalizePaymentIntent(paymentIntent);
        }
      } else if (event.type === 'payment_intent.payment_failed') {
        const paymentIntent = event.data.object;
        await this.databaseService.repositories.paymentTransactionModel.findOneAndUpdate(
          {
            stripePaymentIntentId: paymentIntent.id,
            status: 'pending',
            isDelete: false,
          },
          { status: 'failed' },
        );
      } else if (event.type === 'charge.refunded') {
        const charge = event.data.object;
        await this.handleChargeRefunded(charge);
      } else if (event.type === 'charge.dispute.created') {
        const dispute = event.data.object;
        await this.handleChargeDispute(dispute);
      } else if (event.type === 'account.updated') {
        // Stripe Connect account status change (KYC completed, a capability
        // revoked, etc.) — arrives on the platform's own webhook endpoint
        // for every connected account, not a per-account one.
        await this.stripeConnectService.handleAccountUpdated(event.data.object);
      }
    } catch (err: any) {
      console.error(`Stripe webhook handling failed (${event.type}):`, err?.message, { eventId: event.id });
      await this.databaseService.repositories.stripeWebhookEventModel
        .deleteOne({ eventId: event.id })
        .catch(() => {});
      await this.activityLogService.log({
        storeId: 'platform',
        category: 'finance',
        action: 'stripe_webhook_processing_failed',
        description: `Stripe webhook ${event.type} (event ${event.id}) failed to process: ${err?.message}`,
        actorId: 'system',
        actorRole: 'system',
        isSecurityAlert: true,
        targetId: event.id,
        targetType: 'stripe_webhook_event',
      });
      throw err;
    }

    return { received: true };
  }

  /**
   * `charge.refunded` fires on every refund against a charge, with
   * `amount_refunded` always being the CUMULATIVE total refunded so far —
   * tracking `PaymentTransaction.amountRefunded` and only reversing the NEW
   * delta makes this safe against both partial refunds and a redelivered
   * webhook for the same event. Reverses each affected seller's ledger
   * proportional to their sellerOrder's share of the whole charge — the
   * platform's commission on that share is not clawed back (same policy as
   * `FinanceService.recordRefund` everywhere else).
   */
  private async handleChargeRefunded(charge: any) {
    const paymentIntentId = typeof charge.payment_intent === 'string' ? charge.payment_intent : charge.payment_intent?.id;
    if (!paymentIntentId) return;

    const { paymentTransactionModel } = this.databaseService.repositories;
    const transaction = await paymentTransactionModel.findOne({
      stripePaymentIntentId: paymentIntentId, status: 'completed', isDelete: false,
    });
    if (!transaction || transaction.orderIds.length === 0) return;

    const totalRefundedSoFar = this.round((charge.amount_refunded ?? 0) / 100);
    const previouslyRefunded = transaction.amountRefunded ?? 0;
    const newRefundDelta = this.round(totalRefundedSoFar - previouslyRefunded);
    if (newRefundDelta <= 0) return; // already processed — replayed webhook or no new refund since last event

    await paymentTransactionModel.findByIdAndUpdate(transaction._id, { amountRefunded: totalRefundedSoFar });
    await this.reverseSellerLedgerForOrders(transaction.orderIds, newRefundDelta, 'Stripe refund');
  }

  /**
   * `charge.dispute.created` — a buyer-initiated chargeback. `dispute.amount`
   * is the disputed amount (not cumulative); `disputedChargeIds` on the
   * transaction guards against the same dispute event being redelivered.
   * Same proportional-reversal logic as refunds — see `recordRefund`'s
   * negative-balance/debt handling for what happens if the seller already
   * withdrew the funds being clawed back.
   */
  private async handleChargeDispute(dispute: any) {
    const paymentIntentId = typeof dispute.payment_intent === 'string' ? dispute.payment_intent : dispute.payment_intent?.id;
    if (!paymentIntentId) return;

    const { paymentTransactionModel } = this.databaseService.repositories;
    const transaction = await paymentTransactionModel.findOne({
      stripePaymentIntentId: paymentIntentId, status: 'completed', isDelete: false,
    });
    if (!transaction || transaction.orderIds.length === 0) return;
    if ((transaction.disputedChargeIds ?? []).includes(dispute.id)) return;

    const disputeAmount = this.round((dispute.amount ?? 0) / 100);
    if (disputeAmount <= 0) return;

    await paymentTransactionModel.findByIdAndUpdate(transaction._id, { $addToSet: { disputedChargeIds: dispute.id } });
    await this.reverseSellerLedgerForOrders(transaction.orderIds, disputeAmount, 'Stripe dispute/chargeback');
  }

  /**
   * Distributes a charge-level refund/dispute amount across every affected
   * sellerOrder, proportional to its share of the orders' combined total.
   * `refundAmountTotal` is always in the ORDER's own currency (Stripe only
   * ever processes USD checkouts in this codebase — see initiatePayment's
   * currency-rail guard — so this is always USD). Each seller's share is
   * then converted from that order currency into THEIR OWN settlement
   * currency (so.settlementCurrency) using the order's own frozen
   * fxSnapshots before being recorded against their wallet — a seller
   * priced in PKR must never have their ledger debited in USD.
   */
  private async reverseSellerLedgerForOrders(orderIds: string[], refundAmountTotal: number, reason: string) {
    const { orderModel } = this.databaseService.repositories;
    const orders = await orderModel.find({ _id: { $in: orderIds }, isDelete: false }).lean();
    if (orders.length === 0) return;

    const grandTotal = (orders as any[]).reduce((s: number, o: any) => s + o.totalAmount, 0);
    if (grandTotal <= 0) return;

    for (const order of orders as any[]) {
      for (const so of order.sellerOrders) {
        // A Connect-settled sellerOrder was never credited to the internal
        // ledger in the first place (OrdersService.recordSale skips it) —
        // the real Stripe-side reversal already happened via
        // refundStripePaymentIntent's reverse_transfer flag, so there is
        // nothing here to reverse. Ledger-reversing it anyway would either
        // no-op against a balance that was never incremented, or worse,
        // push it negative.
        if (so.settledViaConnect) continue;
        const shareInOrderCurrency = this.round((so.subtotal / grandTotal) * refundAmountTotal);
        if (shareInOrderCurrency <= 0) continue;
        const settlementCurrency = so.settlementCurrency ?? order.currency ?? 'USD';
        const share = this.exchangeRateService.convertWithSnapshots(
          shareInOrderCurrency,
          order.currency || 'USD',
          settlementCurrency,
          (order.fxSnapshots as any) ?? [],
        );
        try {
          await this.financeService.recordRefund(
            so.storeId, so.sellerId, order._id.toString(), share,
            'system', 'system',
            { description: `${reason} — Order #${order._id}`, targetType: 'order', currency: settlementCurrency },
          );
        } catch (err: any) {
          console.error(`${reason} ledger reversal failed:`, err?.message, { orderId: order._id, storeId: so.storeId });
        }
      }
    }
  }

  /** Turns a succeeded PaymentIntent into real order(s), idempotently.
   *  Shared by the webhook handler and `getPaymentStatus`'s polling
   *  fallback — the `findOneAndUpdate({status:'pending'})` guard means
   *  whichever caller gets there first wins; the other sees no matching
   *  document and just returns the already-finalized order ids. */
  /** Fetches order docs by id and shapes them the same way COD orders are
   *  shaped (`formatOrder`) — the frontend's order-success screen renders
   *  Stripe and COD orders identically, so both paths must hand it the same shape. */
  private async formatOrdersByIds(orderIds: string[]) {
    if (!orderIds.length) return [];
    const { orderModel } = this.databaseService.repositories;
    const orders = await orderModel
      .find({ _id: { $in: orderIds }, isDelete: false })
      .lean();
    return orders.map((o: any) => this.formatOrder(o));
  }

  /** `paymentIntent` is the full Stripe object (from the webhook event or a
   *  direct `retrieve()`), not just an id — its own `amount`/`currency` are
   *  cross-checked against the stored Checkout below before any order is
   *  created, so a bug elsewhere in the amount-computation path can never
   *  silently produce an order whose value disagrees with what Stripe
   *  actually confirmed it charged. */
  private async finalizePaymentIntent(
    paymentIntent: { id: string; amount?: number; currency?: string },
  ): Promise<{ orderIds: string[] } | null> {
    const paymentIntentId = paymentIntent.id;
    const {
      checkoutModel,
      paymentTransactionModel,
      orderModel,
      addressModel,
      cartModel,
    } = this.databaseService.repositories;

    // 'failed' is claimable too: a PaymentIntent that first declined
    // (payment_failed) can be retried by the buyer on the same intent and then
    // SUCCEED — ignoring that would keep the money with no order and no refund.
    const transaction = await paymentTransactionModel.findOneAndUpdate(
      {
        stripePaymentIntentId: paymentIntentId,
        status: { $in: ['pending', 'failed'] },
        isDelete: false,
      },
      { status: 'completed', paidAt: new Date() },
      { returnDocument: 'after' },
    );

    if (!transaction) {
      const existing = await paymentTransactionModel.findOne({
        stripePaymentIntentId: paymentIntentId,
        isDelete: false,
      });
      if (existing?.status === 'completed') return { orderIds: existing.orderIds };
      // Stripe says this intent is paid but we have nothing we can attach it to.
      // Never drop that silently — surface it for manual review / refund.
      await this.activityLogService.log({
        storeId: 'platform',
        category: 'finance',
        action: 'stripe_payment_without_transaction',
        description: `Stripe PaymentIntent ${paymentIntentId} succeeded but no claimable payment transaction exists — buyer may be charged with no order`,
        actorId: 'system',
        actorRole: 'system',
        isSecurityAlert: true,
        targetId: paymentIntentId,
        targetType: 'payment_intent',
      });
      return null;
    }

    const checkout = await checkoutModel.findOne({
      _id: transaction.checkoutId,
      isDelete: false,
    });
    // The buyer switched to COD / bank transfer / a free order for this same checkout after the card
    // intent was created, and that path already placed the orders: this charge has no order behind it.
    // Refund it instead of silently keeping the money (the checkout itself stays as it is).
    if (checkout && checkout.status === 'completed' && (transaction.orderIds ?? []).length === 0 && checkout.paymentType && checkout.paymentType !== 'stripe') {
      let refunded = false;
      try {
        if (this.stripe) {
          await this.stripe.refunds.create(
            { payment_intent: paymentIntentId },
            { idempotencyKey: `duplicate-pay-refund-${paymentIntentId}` },
          );
          refunded = true;
        }
      } catch { /* logged below for manual refund */ }
      if (refunded) {
        await paymentTransactionModel.findByIdAndUpdate(transaction._id, { status: 'failed', amountRefunded: transaction.amount });
      }
      await this.activityLogService.log({
        storeId: 'platform',
        category: 'finance',
        action: refunded ? 'duplicate_card_payment_refunded' : 'duplicate_card_payment_needs_refund',
        description: `Checkout ${checkout._id} was already placed as ${checkout.paymentType}, then a card payment (${paymentIntentId}) succeeded. ${refunded ? 'Charge refunded in full.' : 'Automatic refund FAILED - refund manually.'}`,
        actorId: 'system',
        actorRole: 'system',
        isSecurityAlert: !refunded,
        targetId: checkout._id.toString(),
        targetType: 'checkout',
      });
      return null;
    }    if (!checkout || checkout.status === 'completed') {
      return { orderIds: transaction.orderIds };
    }

    // Amount/currency safety net: what Stripe confirms it actually charged
    // must match what this checkout's own record says it should have
    // charged. A mismatch here means something upstream (a bug, a race, a
    // corrupted request) diverged from what was authorized — refuse to
    // create an order from it and surface it as a security alert rather
    // than silently trusting either side.
    if (typeof paymentIntent.amount === 'number' && typeof paymentIntent.currency === 'string') {
      // Bind to the checkout's CURRENT total, not just the snapshot stored
      // at initiate time — both must agree with what Stripe actually charged.
      const currentChargeCents = Math.round(
        this.computeChargeAmount(checkout, transaction.paymentScope === 'digital_only' ? 'digital_only' : 'full') * 100,
      );
      const expectedAmountCents = currentChargeCents !== Math.round(transaction.amount * 100)
        ? currentChargeCents
        : Math.round(transaction.amount * 100);
      const expectedCurrency = (checkout.currency || 'USD').toUpperCase();
      const actualCurrency = paymentIntent.currency.toUpperCase();
      if (paymentIntent.amount !== expectedAmountCents || actualCurrency !== expectedCurrency) {
        await paymentTransactionModel.findByIdAndUpdate(transaction._id, { status: 'pending', paidAt: null });
        await this.activityLogService.log({
          storeId: 'platform',
          category: 'finance',
          action: 'payment_amount_currency_mismatch',
          description: `Stripe confirmed ${paymentIntent.amount} ${actualCurrency} but checkout ${checkout._id} expected ${expectedAmountCents} ${expectedCurrency} — order NOT created, needs manual review`,
          actorId: 'system',
          actorRole: 'system',
          isSecurityAlert: true,
          targetId: checkout._id.toString(),
          targetType: 'checkout',
        });
        throw new BadRequestException('Payment amount/currency mismatch — this charge requires manual review');
      }
    }

    // A 'digital_only' transaction means this Stripe charge only covered the
    // digital items of a mixed cart — the physical items are unpaid/COD,
    // collected by the courier on delivery. Everything else (full-checkout
    // Stripe payments, digital-only carts) pays 'stripe'/paid on both sides.
    const digitalPayment = { paymentType: 'stripe', isPaid: true };
    const physicalPayment = transaction.paymentScope === 'digital_only'
      ? { paymentType: 'cash_on_delivery', isPaid: false }
      : { paymentType: 'stripe', isPaid: true };

    // Only ever set when initiatePayment gated this charge to a single-store
    // checkout and routed it via Stripe Connect — that gate guarantees every
    // item in `checkout.items` shares the same storeId, so the first item's
    // is safe to use here.
    const connectInfo = transaction.settledViaConnect && transaction.stripeConnectedAccountId
      ? { storeId: checkout.items[0]?.storeId, accountId: transaction.stripeConnectedAccountId }
      : null;

    // 'split': the physical part is COD, so the admin's per-package COD fee applies to it (the limit was already
    // enforced when the card payment was initiated - the buyer's money is captured by now, so no refusal here).
    const splitCodPatch = transaction.paymentScope === 'digital_only' ? await this.prepareCodCheckout(checkout, false) : null;

    let orders: any[];
    try {
      orders = await this.createOrder(transaction.userId, checkout, orderModel, addressModel, physicalPayment, digitalPayment, undefined, connectInfo);
    } catch (err: any) {
      // Stock ran out between checkout and the charge landing — retrying
      // can never succeed, and the buyer's money has already been captured.
      // Refund the whole charge right away instead of leaving it stuck in a
      // 'pending' retry loop with no order.
      if (typeof err?.message === 'string' && err.message.startsWith('Stock not available')) {
        const refunded = await this.refundUnfulfillablePayment(transaction, checkout, err.message);
        throw new BadRequestException(
          refunded
            ? `${err.message}. Your payment has been refunded in full.`
            : `${err.message}. Our team has been alerted and will refund your payment.`,
        );
      }
      await paymentTransactionModel.findByIdAndUpdate(transaction._id, {
        status: 'pending',
        paidAt: null,
      });
      console.error(
        'createOrder failed while finalizing payment:',
        err?.message,
        {
          checkoutId: checkout._id,
          paymentIntentId,
        },
      );
      throw new BadRequestException('Order creation failed, will retry');
    }

    await paymentTransactionModel.findByIdAndUpdate(transaction._id, {
      orderIds: orders.map((o: any) => o._id.toString()),
    });
    await checkoutModel.findByIdAndUpdate(checkout._id, {
      status: 'completed',
      ...(splitCodPatch ?? {}),
    });
    await this.removeCheckedOutItemsFromCart(
      transaction.userId,
      checkout,
      cartModel,
    );

    // Seller notifications are already sent inside `createOrder()` above —
    // no need to duplicate that here.
    return { orderIds: orders.map((o: any) => o._id.toString()) };
  }

  // ── JazzCash / Easypaisa (hosted redirect rails, PKR) ─────────────────────

  /** Starts a hosted-gateway payment for a checkout. Returns the form/redirect the browser must follow. */
  async startHostedPayment(
    userId: string,
    checkoutId: string,
    providerId: string,
    env: Record<string, string | undefined> = process.env,
  ): Promise<{ success: true; data: HostedRedirect & { txnRef: string; amount: number; currency: string } }> {
    const provider = getHostedProvider(providerId, env);
    if (!provider || !provider.isConfigured()) {
      throw new BadRequestException('This payment method is not available right now');
    }
    if (!checkoutId) throw new BadRequestException('checkoutId is required');
    const apiBase = (env.API_PUBLIC_URL ?? '').trim().replace(/\/$/, '');
    if (!apiBase) throw new BadRequestException('Online payment is not fully configured (API_PUBLIC_URL missing)');

    const { checkoutModel, paymentTransactionModel, productVariantModel, userModel } = this.databaseService.repositories;
    const checkout = await checkoutModel.findOne({ _id: checkoutId, userId, isDelete: false });
    if (!checkout) throw new NotFoundException('Checkout not found');
    if (checkout.status === 'completed') throw new BadRequestException('Checkout already completed');
    if (checkout.status === 'cancelled') throw new BadRequestException('Checkout is cancelled');
    if (checkout.status === 'expired') throw new BadRequestException('Checkout has expired');
    if (checkout.expiredAt && checkout.expiredAt < new Date()) {
      await checkoutModel.findByIdAndUpdate(checkout._id, { status: 'expired' });
      throw new BadRequestException('Checkout has expired');
    }
    if (!provider.supportsCurrency(checkout.currency)) {
      throw new BadRequestException(`${provider.label} is only available for PKR checkouts`);
    }

    const physicalItems = checkout.items.filter((i: any) => i.type === 'physical');
    if (physicalItems.length > 0) {
      const variants = await productVariantModel
        .find({ _id: { $in: [...new Set<string>(physicalItems.map((i: any) => i.variantId as string))] }, isDelete: false })
        .select('stock unlimitedStock')
        .lean();
      const byId = new Map<string, any>((variants as any[]).map((v: any) => [String(v._id), v]));
      for (const item of physicalItems) {
        const v = byId.get(String(item.variantId));
        if (!v) throw new BadRequestException(`Item not available: ${item.name}`);
        if (!v.unlimitedStock && v.stock < item.quantity) throw new BadRequestException(`Insufficient stock for ${item.name}`);
      }
    }
    await this.assertGiftCardStillCovers(checkout);
    await this.deliveryOffer?.validateForPayment(checkout, 'jazzcash');

    const amount = this.computeChargeAmount(checkout, 'full');
    const amountMinor = Math.round(amount * 100);
    if (amountMinor <= 0) throw new BadRequestException('Nothing to pay for this checkout');

    // A fresh reference per attempt; earlier unfinished attempts are closed.
    await paymentTransactionModel.updateMany(
      { checkoutId: checkout._id.toString(), paymentType: { $in: ['jazzcash', 'easypaisa'] }, status: 'pending', isDelete: false },
      { status: 'failed' },
    );
    const txnRef = `T${Date.now()}${Math.floor(Math.random() * 900 + 100)}`;
    await paymentTransactionModel.create({
      userId,
      checkoutId: checkout._id.toString(),
      paymentType: provider.id,
      amount,
      currency: checkout.currency,
      fxSnapshots: checkout.fxSnapshots,
      paymentScope: 'full',
      status: 'pending',
      providerTxnRef: txnRef,
    });
    await checkoutModel.findByIdAndUpdate(checkout._id, { paymentType: provider.id, status: 'payment_pending' });

    const user: any = await userModel.findById(userId).select('email phone phoneNumber').lean();
    const redirect = provider.buildRedirect({
      txnRef,
      amountMinor,
      currency: checkout.currency,
      description: `Edudeen order ${checkout._id.toString().slice(-6)}`,
      buyerEmail: user?.email ?? null,
      buyerPhone: user?.phone ?? user?.phoneNumber ?? null,
      returnUrl: `${apiBase}/api/payment/pk/${provider.id}/callback`,
    });
    return { success: true, data: { ...redirect, txnRef, amount, currency: checkout.currency } };
  }

  /** Callback from JazzCash/Easypaisa: verify with the adapter, then place the order. Never trusts the browser. */
  async handleHostedCallback(
    providerId: string,
    payload: Record<string, any>,
    env: Record<string, string | undefined> = process.env,
  ): Promise<{ outcome: 'success' | 'failed' | 'invalid'; checkoutId: string | null; advanceOrderId?: string | null }> {
    const provider = getHostedProvider(providerId, env);
    if (!provider || !provider.isConfigured()) return { outcome: 'invalid', checkoutId: null };
    const verified: VerifiedCallback = await provider.verifyCallback(payload);
    if (!verified.valid || !verified.txnRef) return { outcome: 'invalid', checkoutId: null };
    // ADV… references are Trust & Safety advances on placed COD orders, not checkouts.
    if (verified.txnRef.startsWith('ADV')) {
      if (!this.trustAdvance) return { outcome: 'invalid', checkoutId: null };
      const r = await this.trustAdvance.handleHostedCallback(provider.id, verified);
      return { outcome: r.outcome, checkoutId: null, advanceOrderId: r.orderId };
    }

    const { paymentTransactionModel } = this.databaseService.repositories;
    const tx: any = await paymentTransactionModel.findOne({ providerTxnRef: verified.txnRef, paymentType: provider.id, isDelete: false }).lean();
    if (!tx) return { outcome: 'invalid', checkoutId: null };

    if (!verified.success) {
      await paymentTransactionModel.updateOne({ _id: tx._id, status: 'pending' }, { status: 'failed' });
      return { outcome: 'failed', checkoutId: tx.checkoutId };
    }
    await this.finalizeHostedPayment(verified.txnRef, provider.id, { amountMinor: verified.amountMinor, providerRef: verified.providerRef });
    return { outcome: 'success', checkoutId: tx.checkoutId };
  }

  /** Places the order(s) for a hosted payment whose callback was VERIFIED. Idempotent per transaction. */
  async finalizeHostedPayment(
    txnRef: string,
    provider: string,
    paid: { amountMinor: number | null; providerRef: string | null },
  ): Promise<{ orderIds: string[] } | null> {
    const { checkoutModel, paymentTransactionModel, orderModel, addressModel, cartModel } = this.databaseService.repositories;

    const transaction = await paymentTransactionModel.findOneAndUpdate(
      { providerTxnRef: txnRef, paymentType: provider, status: { $in: ['pending', 'failed'] }, isDelete: false },
      { status: 'completed', paidAt: new Date(), providerRef: paid.providerRef },
      { returnDocument: 'after' },
    );
    if (!transaction) {
      const existing = await paymentTransactionModel.findOne({ providerTxnRef: txnRef, paymentType: provider, isDelete: false });
      if (existing?.status === 'completed') return { orderIds: existing.orderIds };
      await this.activityLogService.log({
        storeId: 'platform', category: 'finance', action: 'hosted_payment_without_transaction',
        description: `${provider} reported payment ${txnRef} but no claimable transaction exists`,
        actorId: 'system', actorRole: 'system', isSecurityAlert: true, targetId: txnRef, targetType: 'payment',
      });
      return null;
    }

    const checkout = await checkoutModel.findOne({ _id: transaction.checkoutId, isDelete: false });
    if (!checkout || checkout.status === 'completed') return { orderIds: transaction.orderIds };

    // Amount safety net: what the gateway says it captured must equal what this checkout asks for.
    const expectedMinor = Math.round(this.computeChargeAmount(checkout, 'full') * 100);
    if (paid.amountMinor == null || paid.amountMinor !== expectedMinor || (checkout.currency || '').toUpperCase() !== 'PKR') {
      await paymentTransactionModel.findByIdAndUpdate(transaction._id, { status: 'pending', paidAt: null });
      await this.activityLogService.log({
        storeId: 'platform', category: 'finance', action: 'payment_amount_currency_mismatch',
        description: `${provider} confirmed ${paid.amountMinor} but checkout ${checkout._id} expected ${expectedMinor} PKR (paisa) - order NOT created, needs manual review`,
        actorId: 'system', actorRole: 'system', isSecurityAlert: true, targetId: checkout._id.toString(), targetType: 'checkout',
      });
      throw new BadRequestException('Payment amount mismatch — this payment requires manual review');
    }

    const payInfo = { paymentType: provider, isPaid: true };
    let orders: any[];
    try {
      orders = await this.createOrder(transaction.userId, checkout, orderModel, addressModel, payInfo, payInfo);
    } catch (err: any) {
      if (typeof err?.message === 'string' && err.message.startsWith('Stock not available')) {
        // The buyer's money is captured but the goods are gone and these rails have no refund API here.
        await this.activityLogService.log({
          storeId: 'platform', category: 'finance', action: 'unfulfillable_payment_refund_needed',
          description: `${provider} payment ${txnRef} for checkout ${checkout._id} captured but ${err.message} - REFUND MANUALLY`,
          actorId: 'system', actorRole: 'system', isSecurityAlert: true, targetId: checkout._id.toString(), targetType: 'checkout',
        });
        throw new BadRequestException(`${err.message}. Our team has been alerted and will refund your payment.`);
      }
      await paymentTransactionModel.findByIdAndUpdate(transaction._id, { status: 'pending', paidAt: null });
      throw new BadRequestException('Order creation failed, will retry');
    }

    await paymentTransactionModel.findByIdAndUpdate(transaction._id, { orderIds: orders.map((o: any) => o._id.toString()) });
    await checkoutModel.findByIdAndUpdate(checkout._id, { status: 'completed' });
    await this.removeCheckedOutItemsFromCart(transaction.userId, checkout, cartModel);
    return { orderIds: orders.map((o: any) => o._id.toString()) };
  }

  /** Full refund for a captured charge that can't become an order (e.g. stock
   *  sold out after the buyer paid). Marks the transaction 'failed' with
   *  `amountRefunded` already bumped, so the `charge.refunded` webhook this
   *  refund triggers computes a ~0 delta and reverses nothing (no ledger was
   *  ever credited — no order exists). */
  private async refundUnfulfillablePayment(transaction: any, checkout: any, reason: string): Promise<boolean> {
    const { paymentTransactionModel, checkoutModel } = this.databaseService.repositories;
    let refundId: string | null = null;
    try {
      if (this.stripe && transaction.stripePaymentIntentId) {
        const refund = await this.stripe.refunds.create(
          {
            payment_intent: transaction.stripePaymentIntentId,
            ...(transaction.settledViaConnect
              ? { reverse_transfer: true, refund_application_fee: true }
              : {}),
          },
          { idempotencyKey: `unfulfillable-refund-${transaction.stripePaymentIntentId}` },
        );
        refundId = refund.id;
      }
    } catch (refundErr: any) {
      // Leave the transaction 'completed' + orderless so it's visible for a
      // manual refund, and raise it loudly rather than swallowing it.
      await this.activityLogService.log({
        storeId: 'platform',
        category: 'finance',
        action: 'unfulfillable_payment_refund_failed',
        description: `Checkout ${checkout._id} could not be fulfilled (${reason}) and the automatic Stripe refund FAILED: ${refundErr?.message} — refund manually`,
        actorId: 'system',
        actorRole: 'system',
        isSecurityAlert: true,
        targetId: checkout._id.toString(),
        targetType: 'checkout',
      });
      return false;
    }
    if (!refundId) return false;

    await paymentTransactionModel.findByIdAndUpdate(transaction._id, {
      status: 'failed',
      amountRefunded: transaction.amount,
    });
    await checkoutModel.findByIdAndUpdate(checkout._id, { status: 'cancelled' });
    await this.activityLogService.log({
      storeId: 'platform',
      category: 'finance',
      action: 'unfulfillable_payment_refunded',
      description: `Checkout ${checkout._id} could not be fulfilled (${reason}); charge refunded in full (${refundId})`,
      actorId: 'system',
      actorRole: 'system',
      isSecurityAlert: false,
      targetId: checkout._id.toString(),
      targetType: 'checkout',
    });
    return true;
  }

  /** Lets the app poll after `stripe.confirmPayment()` resolves client-side,
   *  since webhook delivery timing can't be relied on (and won't reach
   *  `localhost` in local dev without a tunnel/Stripe CLI at all). Actively
   *  re-checks Stripe if the webhook hasn't landed yet. Returns the same
   *  `orders` shape as `codPayment` so the order-success screen doesn't need
   *  a separate code path per payment method. */
  async getPaymentStatus(userId: string, checkoutId: string) {
    if (!checkoutId) throw new BadRequestException('checkoutId is required');

    const { checkoutModel, paymentTransactionModel } =
      this.databaseService.repositories;

    const checkout = await checkoutModel.findOne({
      _id: checkoutId,
      userId,
      isDelete: false,
    });
    if (!checkout) throw new NotFoundException('Checkout not found');

    if (checkout.status === 'completed') {
      // A multi-package COD checkout has one (pending-until-paid) row per package, none 'completed' yet.
      const transaction =
        (await paymentTransactionModel.findOne({ checkoutId, status: 'completed', isDelete: false })) ??
        (await paymentTransactionModel.findOne({ checkoutId, paymentType: 'cash_on_delivery', status: 'pending', isDelete: false }));
      const orders = await this.formatOrdersByIds(transaction?.orderIds ?? []);
      return { success: true, data: { status: 'completed', orders } };
    }

    const pending = await paymentTransactionModel.findOne({
      checkoutId,
      status: 'pending',
      paymentType: 'stripe',
      isDelete: false,
    });

    if (this.stripe && pending?.stripePaymentIntentId) {
      try {
        const pi = await this.stripe.paymentIntents.retrieve(
          pending.stripePaymentIntentId,
        );
        if (pi.status === 'succeeded') {
          const result = await this.finalizePaymentIntent(pi);
          const orders = await this.formatOrdersByIds(result?.orderIds ?? []);
          return { success: true, data: { status: 'completed', orders } };
        }
        if (pi.status === 'canceled') {
          return { success: true, data: { status: 'failed', orders: [] } };
        }
      } catch (err: any) {
        console.error('getPaymentStatus Stripe retrieve failed:', err?.message);
      }
    }

    // A declined hosted (JazzCash/Easypaisa) attempt with nothing newer pending.
    const hostedPending = await paymentTransactionModel.exists({
      checkoutId, status: 'pending', paymentType: { $in: ['jazzcash', 'easypaisa'] }, isDelete: false,
    });
    if (!hostedPending) {
      const hostedFailed = await paymentTransactionModel.exists({
        checkoutId, status: 'failed', paymentType: { $in: ['jazzcash', 'easypaisa'] }, isDelete: false,
      });
      if (hostedFailed) return { success: true, data: { status: 'failed', orders: [] } };
    }

    return { success: true, data: { status: 'pending', orders: [] } };
  }

  /** Gift-card balance that paid for `items` (cancelled / refunded / returned from one sub-order) goes
   *  back on the card: the buyer's refund covers only what they paid otherwise, so without this the
   *  card's value would simply vanish. Idempotent per `refKey`; never throws (the buyer's money has
   *  already moved by now) — a failure is logged for follow-up. */
  async restoreGiftCardForItems(order: any, sellerOrder: any, items: any[], refKey: string) {
    try {
      if (!order.giftCardCode) return;
      const share = this.round(items.reduce((sum: number, i: any) => sum + (i.giftCardDiscountUSD || 0), 0));
      if (!(share > 0)) return;
      // Item discounts are stored in the ORDER currency; the card is in its store's currency.
      const cardCurrency = sellerOrder.settlementCurrency ?? order.currency;
      const amount = this.exchangeRateService.convertWithSnapshots(share, order.currency, cardCurrency, (order.fxSnapshots as any) ?? []);
      const res = await this.giftCardsService.restoreBalance(
        sellerOrder.storeId,
        order.giftCardCode,
        amount,
        order.checkoutId,
        String(order._id),
        refKey,
      );
      // The seller may already have been credited for this gift card part: take the same share back.
      if (res?.restored > 0 && typeof this.financeService?.reverseGiftCardCredit === 'function') {
        await this.financeService
          .reverseGiftCardCredit({
            storeId: String(sellerOrder.storeId),
            orderId: String(order._id),
            restored: res.restored,
            currency: cardCurrency,
            refKey,
            fxSnapshots: (order.fxSnapshots as any) ?? [],
          })
          .catch((e: any) =>
            this.activityLogService
              .log({
                storeId: sellerOrder.storeId,
                category: 'finance',
                action: 'gift_card_credit_reversal_failed',
                description: `Could not take back the seller's gift card credit for order ${order._id} (${refKey}): ${e?.message}`,
                actorId: 'system',
                actorRole: 'system',
                isSecurityAlert: true,
                targetId: String(order._id),
                targetType: 'order',
              })
              .catch(() => undefined),
          );
      }
    } catch (err: any) {
      await this.activityLogService
        .log({
          storeId: sellerOrder?.storeId ?? 'platform',
          category: 'marketing',
          action: 'gift_card_restore_failed',
          description: `Could not restore gift card ${order.giftCardCode} for order ${order._id} (${refKey}): ${err?.message}`,
          actorId: 'system',
          actorRole: 'system',
          isSecurityAlert: true,
          targetId: String(order._id),
          targetType: 'order',
        })
        .catch(() => undefined);
    }
  }

  // Remove ONLY the lines that were part of this checkout — a checkout created
  // from selected cart items must leave the unselected lines in the cart.
  // Carts are one document per (user, store) and a checkout can span several
  // stores, so the purchased lines are grouped by their own storeId and pulled
  // from EACH store's cart. Idempotent ($pull of lines already gone is a no-op),
  // so a webhook replay or retry cannot over-clean.
  private async removeCheckedOutItemsFromCart(
    userId: string,
    checkout: any,
    cartModel: any,
  ) {
    if (checkout.isBuyNow) return; // Buy Now never came from the cart, so nothing in the cart was bought
    const linesByStore = new Map<string, { productId: string; productVariantId: string }[]>();
    for (const i of checkout.items as any[]) {
      if (!i.storeId) continue;
      const lines = linesByStore.get(i.storeId) ?? [];
      lines.push({ productId: i.productId, productVariantId: i.variantId });
      linesByStore.set(i.storeId, lines);
    }
    for (const [storeId, purchasedLines] of linesByStore) {
      await cartModel.updateOne(
        { userId, storeId, status: 'active', isDelete: false },
        { $pull: { items: { $or: purchasedLines } } },
      );
    }
  }

  /** A gift card discount was computed when the code was applied; before we
   *  take money / place an order, make sure the card still holds that much
   *  (another checkout may have spent it in the meantime). */
  private async assertGiftCardStillCovers(checkout: any) {
    if (!(checkout.giftCardCode && checkout.giftCardStoreId && checkout.giftCardDiscountTotalUSD > 0)) return;
    const card = await this.giftCardsService.findRedeemable(checkout.giftCardStoreId, checkout.giftCardCode);
    if (!card || card.balance < checkout.giftCardDiscountTotalUSD) {
      throw new BadRequestException('Your gift card no longer has enough balance — remove it or re-apply it, then try again');
    }
  }

  /** Exclusive, atomic claim for the "place order now" paths (COD, bank
   *  transfer). Only one concurrent request can win; the rest get a 409 instead
   *  of creating duplicate orders / double-decrementing stock / double-spending
   *  coupons and gift cards. Released again if order creation fails so the
   *  buyer can retry. */
  private async claimCheckoutForPlacement(checkoutId: string, userId: string, extraSet: Record<string, any> = {}) {
    const claimed = await this.databaseService.repositories.checkoutModel.findOneAndUpdate(
      {
        _id: checkoutId, userId, isDelete: false,
        status: { $in: ['pending', 'payment_pending'] },
        orderPlacementStartedAt: null,
      },
      { $set: { orderPlacementStartedAt: new Date(), ...extraSet } },
      { returnDocument: 'after' },
    );
    if (!claimed) throw new ConflictException('This checkout is already being processed');
    return claimed;
  }

  /** Called right after a COD / bank-transfer / free placement wins the claim: any card
   *  PaymentIntent the buyer opened earlier for this checkout is cancelled so it can no
   *  longer be paid. Best effort and never throws. If Stripe refuses (the intent already
   *  succeeded or is processing) the transaction stays pending, so `finalizePaymentIntent`
   *  sees the checkout was placed another way and refunds the charge. */
  private async cancelPendingCardIntents(checkoutId: string) {
    const stripe = this.stripe;
    if (!stripe) return;
    try {
      const { paymentTransactionModel } = this.databaseService.repositories;
      const pending = await paymentTransactionModel.find({
        checkoutId, status: 'pending', paymentType: 'stripe', isDelete: false,
      });
      for (const tx of pending) {
        if (!tx.stripePaymentIntentId) continue;
        try {
          await stripe.paymentIntents.cancel(tx.stripePaymentIntentId);
          await paymentTransactionModel.findByIdAndUpdate(tx._id, { status: 'failed' });
        } catch (err: any) {
          console.warn(`cancelPendingCardIntents: could not cancel ${tx.stripePaymentIntentId}: ${err?.message}`);
        }
      }
    } catch (err: any) {
      console.warn(`cancelPendingCardIntents failed for checkout ${checkoutId}: ${err?.message}`);
    }
  }

  private async releaseCheckoutPlacementClaim(checkoutId: string) {
    await this.databaseService.repositories.checkoutModel.updateOne(
      { _id: checkoutId, status: { $ne: 'completed' } },
      { $set: { orderPlacementStartedAt: null } },
    );
  }

  /** A store can be suspended after a checkout was created. Every path that places an order or takes
   *  money re-checks, so an order is never created for a store that is no longer live. */
  private async assertStoresStillActive(checkout: any) {
    const storeIds = [...new Set((checkout.items as any[]).map((i: any) => i.storeId))];
    const live = await this.databaseService.repositories.storeModel
      .find({ _id: { $in: storeIds }, status: 'active', isDelete: false })
      .select('_id')
      .lean();
    const liveIds = new Set((live as any[]).map((s: any) => String(s._id)));
    const gone = (checkout.items as any[]).find((i: any) => !liveIds.has(String(i.storeId)));
    if (gone) {
      throw new BadRequestException(
        `"${gone.name}" is no longer available because the seller's store is not active — please remove it from your cart and start a new checkout.`,
      );
    }
  }

  /** A coupon is checked when the buyer applies it, but an admin/seller can switch it off, delete it or let it expire
   *  (or its use limit can be reached by other buyers) before this checkout pays. Every path that takes money or places
   *  an order re-checks BEFORE anything is charged, so a revoked coupon is refused up front instead of being honoured
   *  after payment. Only when the checkout really carries a coupon discount. Reward vouchers must still be unused. */
  private async assertAppliedCouponStillValid(checkout: any) {
    if (!checkout?.couponCode) return;
    const hasDiscount = ((checkout.items ?? []) as any[]).some((i: any) => Number(i?.couponDiscountUSD ?? 0) > 0);
    if (!hasDiscount) return;
    const gone = () =>
      new BadRequestException(
        `Coupon ${checkout.couponCode} is no longer valid. Remove it (or choose another) and try again.`,
      );
    const { couponModel, rewardVoucherModel } = this.databaseService.repositories as any;

    if (checkout.couponSourceType === 'reward_voucher') {
      const v = await rewardVoucherModel.findOne({ storeId: checkout.couponStoreId, code: checkout.couponCode, status: 'active' }).select('_id').lean();
      if (!v) throw gone();
      return;
    }

    const filter = checkout.couponStoreId
      ? { storeId: checkout.couponStoreId, code: checkout.couponCode, scope: 'seller' }
      : { code: checkout.couponCode, scope: 'platform' };
    const coupon: any = await couponModel.findOne(filter).select('isActive isDelete expiresAt usageLimit usageCount').lean();
    if (
      !coupon ||
      coupon.isActive === false ||
      coupon.isDelete === true ||
      (coupon.expiresAt && new Date(coupon.expiresAt) < new Date()) ||
      (coupon.usageLimit != null && Number(coupon.usageCount ?? 0) >= coupon.usageLimit)
    ) {
      throw gone();
    }
  }

  /**
   * Admin's Cash-on-Delivery guard rails for this checkout. Throws a readable 400 when a package is over the limit
   * (`enforceLimit`); returns the fee-adjusted figures to persist (and applies them to the in-memory `checkout`,
   * so order creation sees them), or null when there is no fee / it is already on the checkout. Idempotent.
   * Nothing configured -> returns null and never touches the checkout (behaviour identical to before).
   */
  /** Who collects each physical package's COD cash (store -> 'seller' | 'platform'). Computed ONCE per checkout object
   *  (cached), so the COD fee and the order's `codCollector` can never disagree within one placement. */
  private readonly collectorCache = new WeakMap<object, Map<string, CodCollector>>();

  private async codCollectorsFor(checkout: any): Promise<Map<string, CodCollector>> {
    const hit = this.collectorCache.get(checkout);
    if (hit) return hit;
    const storeIds = [...new Set(((checkout.items ?? []) as any[]).filter((i: any) => i.type === 'physical').map((i: any) => String(i.storeId)))];
    const map = new Map<string, CodCollector>();
    if (storeIds.length) {
      const stores: any[] = await this.databaseService.repositories.storeModel
        .find({ _id: { $in: storeIds } }).select('deliveryMethod fulfillmentMode').lean();
      let settings: any = null;
      try { settings = this.shippingRates ? await this.shippingRates.getCourierSettings() : null; } catch { settings = null; }
      // No courier info available (module not wired / settings unreadable) = nothing usable: seller-collected unless the store is admin-'platform'.
      const resolved = this.shippingQuotes && settings
        ? this.shippingQuotes.codCollectors(stores, settings)
        : new Map<string, CodCollector>(stores.map((s: any) => [String(s._id), (s.fulfillmentMode === 'platform' ? 'platform' : 'seller') as CodCollector]));
      for (const id of storeIds) map.set(id, resolved.get(id) ?? 'seller');
    }
    this.collectorCache.set(checkout, map);
    return map;
  }

  private async prepareCodCheckout(checkout: any, enforceLimit = true) {
    const cfg = typeof (this.adminConfigService as any)?.getCodConfig === 'function'
      ? await this.adminConfigService.getCodConfig().catch(() => ({ maxPerPackagePKR: null, feePerPackagePKR: 0 }))
      : { maxPerPackagePKR: null, feePerPackagePKR: 0 };
    if (!cfg.maxPerPackagePKR && !(cfg.feePerPackagePKR > 0)) return null;
    const snaps = (checkout.fxSnapshots as any) ?? [];
    // The COD fee is only charged on packages whose cash lands with Edudeen (its courier).
    const collectors = cfg.feePerPackagePKR > 0 ? await this.codCollectorsFor(checkout) : null;
    const feeStoreIds = collectors ? [...collectors.entries()].filter(([, c]) => c === 'platform').map(([id]) => id) : undefined;
    const ev = evaluateCod(checkout, cfg, (n, from, to) => this.exchangeRateService.convertWithSnapshots(n, from, to, snaps), feeStoreIds);
    if (enforceLimit && !ev.available) throw new BadRequestException(ev.reason ?? 'Cash on Delivery is not available for this order.');
    const patch = withCodFee(checkout, ev.feePerPackage, feeStoreIds);
    if (patch) {
      checkout.shippingByStore = patch.shippingByStore;
      checkout.shippingFee = patch.shippingFee;
      checkout.totalAmount = patch.totalAmount;
      checkout.codFeeTotal = patch.codFeeTotal;
    }
    return patch;
  }

  /** One { storeId, amount } per COD package of the placed order(s). */
  private codPackageRows(orders: any[]): { storeId: string; amount: number }[] {
    const rows: { storeId: string; amount: number }[] = [];
    for (const o of orders) {
      for (const so of (o.sellerOrders ?? []) as any[]) {
        if (so.fulfillmentType && so.fulfillmentType !== 'physical') continue;
        rows.push({ storeId: String(so.storeId), amount: so.codAmount ?? this.round((so.subtotal ?? 0) + (so.shippingFee ?? 0)) });
      }
    }
    return rows;
  }

  /** The checkout's grand total recomputed from its own server-priced lines (each converted from its native
   *  currency with the checkout's frozen FX snapshots) plus shipping — never read from the client. */
  private recomputeCheckoutTotal(checkout: any): number {
    const subtotal = (checkout.items as any[]).reduce(
      (sum: number, i: any) =>
        sum +
        this.exchangeRateService.convertWithSnapshots(i.totalPrice, i.currency ?? checkout.currency, checkout.currency, (checkout.fxSnapshots as any) ?? []),
      0,
    );
    return this.round(subtotal + (checkout.shippingFee || 0));
  }

  /**
   * "Free" checkout: the grand total is exactly 0 after every discount (free resources, or a coupon / gift card /
   * subsidy that covers everything) — no payment provider is involved. The server decides eligibility: the total is
   * recomputed here from the checkout's own priced lines and must be 0; the request carries nothing but the id.
   * Orders are created already paid (digital access is granted exactly as for a paid order), then the same
   * bookkeeping as every other path runs: coupon / voucher usage, gift-card redemption, stock, cart cleanup.
   * Guarded by an atomic per-checkout claim (a replay or double-tap places one order set) and a per-user daily cap.
   */
  // Free orders of ONE buyer run one after another (per process), so two parallel requests - a double click, two tabs,
  // two checkouts for the same product - cannot both pass the "already owned" check below before either order exists.
  private readonly freeCheckoutTails = new Map<string, Promise<unknown>>();

  async freeCheckout(userId: string, body: any) {
    const prev = this.freeCheckoutTails.get(userId) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(() => this.freeCheckoutInner(userId, body));
    const tail = run.catch(() => undefined);
    this.freeCheckoutTails.set(userId, tail);
    void tail.then(() => { if (this.freeCheckoutTails.get(userId) === tail) this.freeCheckoutTails.delete(userId); });
    return run;
  }

  /** A free order may not hand a buyer something they already have, or their own listing. Digital/course lines only
   *  (a physical item can be bought again). Cancelled orders do not count. */
  private async assertFreeLinesAllowed(userId: string, checkout: any) {
    const digital = (checkout.items as any[]).filter((i: any) => i.type === 'digital');
    if (!digital.length) return;
    if (digital.some((i: any) => i.sellerId && String(i.sellerId) === String(userId))) {
      throw new BadRequestException('This is your own product - you cannot order it.');
    }
    const ids = [...new Set(digital.map((i: any) => String(i.productId)))];
    const owned: any[] = await this.databaseService.repositories.orderModel
      .find({
        userId, isDelete: false,
        orderStatus: { $nin: ['cancelled', 'canceled'] },
        $or: [{ isPaid: true }, { isFreeClaim: true }],
        'sellerOrders.items.productId': { $in: ids },
      })
      .select('sellerOrders.items.productId')
      .lean();
    const have = new Set<string>();
    for (const o of owned) for (const so of o.sellerOrders ?? []) for (const it of so.items ?? []) have.add(String(it.productId));
    const dup = digital.find((i: any) => have.has(String(i.productId)));
    if (dup) throw new BadRequestException(`You already have "${dup.name}" - find it in your Library.`);
  }

  private async freeCheckoutInner(userId: string, body: any) {
    const { checkoutId } = body ?? {};
    if (!checkoutId) throw new BadRequestException('checkoutId is required');

    const { checkoutModel, paymentTransactionModel, orderModel, addressModel, productVariantModel, cartModel } =
      this.databaseService.repositories;

    const checkout = await checkoutModel.findOne({ _id: checkoutId, userId, isDelete: false });
    if (!checkout) throw new NotFoundException('Checkout not found');
    if (checkout.status === 'completed') throw new BadRequestException('Checkout already completed');
    if (checkout.status === 'cancelled') throw new BadRequestException('Checkout is cancelled');
    if (checkout.status === 'expired') throw new BadRequestException('Checkout has expired');
    if (checkout.expiredAt && checkout.expiredAt < new Date()) {
      await checkoutModel.findByIdAndUpdate(checkout._id, { status: 'expired' });
      throw new BadRequestException('Checkout has expired');
    }

    // Eligibility is the server's call: both the stored total and a fresh recomputation from the lines must be 0.
    if (!(Math.round(this.recomputeCheckoutTotal(checkout) * 100) === 0) || !(Math.round((checkout.totalAmount ?? 0) * 100) === 0)) {
      throw new BadRequestException('This order is not free — please choose a payment method.');
    }

    await this.assertStoresStillActive(checkout);
    await this.assertAppliedCouponStillValid(checkout);
    await this.assertFreeLinesAllowed(userId, checkout);

    // Re-price against the live catalogue: a seller who raised a price after this checkout was created
    // must not hand the buyer the item at the old (free) price.
    for (const item of checkout.items as any[]) {
      const variant = await productVariantModel.findOne({ _id: item.variantId, isDelete: false });
      if (!variant) throw new BadRequestException(`Item not available: ${item.name}`);
      // Coupons / gift cards lower `price` to 0 but keep the pre-discount price in priceBefore*; the baseline is the highest one.
      const listPrice = Math.max(item.originalPrice ?? item.price ?? 0, item.priceBeforeCoupon ?? 0, item.priceBeforeGiftCard ?? 0);
      if (variant.price > listPrice) {
        throw new BadRequestException(`The price of "${item.name}" has changed — please start a new checkout.`);
      }
      if (item.type === 'physical' && !variant.unlimitedStock && variant.stock < item.quantity) {
        throw new BadRequestException(`Insufficient stock for ${item.name}. Available: ${variant.stock}, required: ${item.quantity}`);
      }
    }
    await this.assertGiftCardStillCovers(checkout);

    // Abuse limit: free orders per buyer per rolling 24h. Counted on completed free transactions.
    const dailyCap = Number(this.configService.get<string>('FREE_ORDERS_PER_USER_PER_DAY')) || DEFAULT_FREE_ORDERS_PER_USER_PER_DAY;
    const placedToday = await paymentTransactionModel.countDocuments({
      userId,
      paymentType: 'free',
      createdAt: { $gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
      isDelete: false,
    });
    if (placedToday >= dailyCap) {
      throw new BadRequestException(`You have reached today's limit of ${dailyCap} free orders — please try again tomorrow.`);
    }

    await this.claimCheckoutForPlacement(checkoutId, userId);

    let orders: any[];
    try {
      await checkoutModel.findByIdAndUpdate(checkoutId, { paymentType: 'free', status: 'payment_pending' });
      const paid = { paymentType: 'free', isPaid: true };
      orders = await this.createOrder(userId, checkout, orderModel, addressModel, paid, paid);
    } catch (err) {
      await this.releaseCheckoutPlacementClaim(checkoutId);
      throw err;
    }
    await this.cancelPendingCardIntents(checkoutId);

    // Every line free at LIST price (not just covered by a coupon) = an "avail", not a sale for the seller.
    const allListFree = (checkout.items as any[]).every((i: any) => i.type === 'digital' && (i.originalPrice ?? i.price ?? 0) <= 0);
    if (allListFree) {
      await orderModel.updateMany({ _id: { $in: orders.map((o: any) => o._id) } }, { $set: { isFreeClaim: true } });
    }

    await paymentTransactionModel.create({
      userId,
      checkoutId: checkout._id.toString(),
      orderIds: orders.map((o: any) => o._id.toString()),
      paymentType: 'free',
      amount: 0,
      currency: checkout.currency,
      fxSnapshots: checkout.fxSnapshots,
      status: 'completed',
      stripePaymentIntentId: null,
      stripeClientSecret: null,
      paidAt: new Date(),
    });

    await checkoutModel.findByIdAndUpdate(checkoutId, { status: 'completed' });
    await this.removeCheckedOutItemsFromCart(userId, checkout, cartModel);

    return {
      success: true,
      message: 'Order placed successfully',
      data: { orders: orders.map((o: any) => this.formatOrder(o)) },
    };
  }

  // ── Buyer wallet (store credit) ─────────────────────────────────────────────────────────────────────────────────────
  // The wallet pays the WHOLE order (no partial payments). It is a payment method, not a discount: item prices, fees and
  // seller credit are untouched, and the orders are created exactly like a paid card order (isPaid), so sellers are
  // credited on fulfilment the same way. Serialised per buyer (like free checkout) so two taps cannot both pass the
  // balance check.
  private readonly walletTails = new Map<string, Promise<unknown>>();

  async walletPayment(userId: string, body: any) {
    const prev = this.walletTails.get(userId) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(() => this.walletPaymentInner(userId, body));
    const tail = run.catch(() => undefined);
    this.walletTails.set(userId, tail);
    void tail.then(() => { if (this.walletTails.get(userId) === tail) this.walletTails.delete(userId); });
    return run;
  }

  private async walletPaymentInner(userId: string, body: any) {
    const { checkoutId, currency } = body ?? {};
    if (!checkoutId) throw new BadRequestException('checkoutId is required');
    if (!this.wallet) throw new BadRequestException('Wallet payments are not available right now');

    const { checkoutModel, paymentTransactionModel, orderModel, addressModel, productVariantModel, cartModel } =
      this.databaseService.repositories;

    const checkout = await checkoutModel.findOne({ _id: checkoutId, userId, isDelete: false });
    if (!checkout) throw new NotFoundException('Checkout not found');
    if (checkout.status === 'completed') throw new BadRequestException('Checkout already completed');
    if (checkout.status === 'cancelled') throw new BadRequestException('Checkout is cancelled');
    if (checkout.status === 'expired') throw new BadRequestException('Checkout has expired');
    if (checkout.expiredAt && checkout.expiredAt < new Date()) {
      await checkoutModel.findByIdAndUpdate(checkout._id, { status: 'expired' });
      throw new BadRequestException('Checkout has expired');
    }
    if (!WalletService.isSupportedCurrency(checkout.currency)) {
      throw new BadRequestException('Your wallet cannot pay for this order — please choose another payment method.');
    }
    if (currency && String(currency).toUpperCase() !== String(checkout.currency).toUpperCase()) {
      throw new BadRequestException('The wallet currency does not match this order — please refresh and try again.');
    }
    const total = this.round(checkout.totalAmount ?? 0);
    if (!(total > 0)) {
      throw new BadRequestException('There is nothing to pay for this order — if it is free, confirm it without a payment.');
    }

    await this.assertStoresStillActive(checkout);
    await this.assertAppliedCouponStillValid(checkout);
    await this.assertFreeLinesAllowed(userId, checkout);
    for (const item of checkout.items as any[]) {
      const variant = await productVariantModel.findOne({ _id: item.variantId, isDelete: false });
      if (!variant) throw new BadRequestException(`Item not available: ${item.name}`);
      const listPrice = Math.max(item.originalPrice ?? item.price ?? 0, item.priceBeforeCoupon ?? 0, item.priceBeforeGiftCard ?? 0);
      if (variant.price > listPrice) {
        throw new BadRequestException(`The price of "${item.name}" has changed — please start a new checkout.`);
      }
      if (item.type === 'physical' && !variant.unlimitedStock && variant.stock < item.quantity) {
        throw new BadRequestException(`Insufficient stock for ${item.name}. Available: ${variant.stock}, required: ${item.quantity}`);
      }
    }
    await this.assertGiftCardStillCovers(checkout);

    // Cheap early answer; the atomic guarded debit below is what really prevents overspending.
    const balance = await this.wallet.balanceOf(userId, checkout.currency);
    if (Math.round(balance * 100) < Math.round(total * 100)) {
      throw new BadRequestException('Your wallet balance is not enough for this order — please choose another payment method.');
    }

    const claimed: any = await this.claimCheckoutForPlacement(checkoutId, userId);
    // One key per placement attempt: a failed attempt that was undone must not make a later retry look "already paid".
    const attempt = new Date(claimed?.orderPlacementStartedAt ?? Date.now()).getTime();
    const payKey = `wallet-order-${checkoutId}-${attempt}`;
    const undoKey = `wallet-order-undo-${checkoutId}-${attempt}`;

    let debited = false;
    try {
      const res = await this.wallet.debit(userId, checkout.currency, total, payKey, 'order_payment', {
        checkoutId: String(checkoutId), note: 'Paid for an order with wallet credit',
      });
      if (res.insufficient) {
        throw new BadRequestException('Your wallet balance is not enough for this order — please choose another payment method.');
      }
      debited = res.applied === true || res.already === true;
    } catch (err) {
      await this.releaseCheckoutPlacementClaim(checkoutId);
      throw err;
    }

    let orders: any[];
    try {
      await checkoutModel.findByIdAndUpdate(checkoutId, { paymentType: 'wallet', status: 'payment_pending' });
      const paid = { paymentType: 'wallet', isPaid: true };
      orders = await this.createOrder(userId, checkout, orderModel, addressModel, paid, paid);
    } catch (err) {
      await this.releaseCheckoutPlacementClaim(checkoutId);
      if (debited) {
        // Put the money back; if even that fails the buyer's credit is stuck, which an admin must see.
        try {
          await this.wallet.credit(userId, checkout.currency, total, undoKey, 'order_refund', {
            checkoutId: String(checkoutId), note: 'The order could not be placed - credit returned',
          });
        } catch (undoErr: any) {
          await this.activityLogService
            .log({
              category: 'finance',
              action: 'wallet_undo_failed',
              description: `Wallet debit of ${total} ${checkout.currency} for checkout ${checkoutId} could not be returned after the order failed: ${undoErr?.message}`,
              actorId: 'system', actorRole: 'system', isSecurityAlert: true, targetId: String(userId), targetType: 'user',
            })
            .catch(() => undefined);
        }
      }
      throw err;
    }
    await this.cancelPendingCardIntents(checkoutId);

    // Link the ledger row to the order(s) (best effort - display only).
    try { await this.wallet.attachOrder(payKey, String(orders[0]?._id ?? '')); } catch { /* display only */ }

    await paymentTransactionModel.create({
      userId,
      checkoutId: checkout._id.toString(),
      orderIds: orders.map((o: any) => o._id.toString()),
      paymentType: 'wallet',
      amount: total,
      currency: checkout.currency,
      fxSnapshots: checkout.fxSnapshots,
      status: 'completed',
      stripePaymentIntentId: null,
      stripeClientSecret: null,
      paidAt: new Date(),
    });

    await checkoutModel.findByIdAndUpdate(checkoutId, { status: 'completed' });
    await this.removeCheckedOutItemsFromCart(userId, checkout, cartModel);

    return {
      success: true,
      message: 'Order placed successfully',
      data: { orders: orders.map((o: any) => this.formatOrder(o)) },
    };
  }

  /** Returns money to the buyer's wallet for a refund / cancellation / return of a WALLET-paid order. Idempotent per
   *  `refKey`; never throws (the refund flow must not break) - a failure is logged for follow-up and `false` returned. */
  async refundWalletForItems(order: any, amount: number, refKey: string): Promise<boolean> {
    try {
      if (!order || order.paymentType !== 'wallet') return false;
      const value = this.round(Number(amount) || 0);
      if (!(value > 0) || !this.wallet) return false;
      const res = await this.wallet.credit(String(order.userId), order.currency, value, `wallet-refund-${refKey}`, 'order_refund', {
        orderId: String(order._id), note: `Refund for order #${order.orderNumber ?? order._id}`,
      });
      return res.applied === true || res.already === true;
    } catch (err: any) {
      await this.activityLogService
        .log({
          storeId: order?.sellerOrders?.[0]?.storeId ?? 'platform',
          category: 'finance',
          action: 'wallet_refund_failed',
          description: `Could not return ${amount} ${order?.currency} to the buyer's wallet for order ${order?._id} (${refKey}): ${err?.message}`,
          actorId: 'system', actorRole: 'system', isSecurityAlert: true, targetId: String(order?._id ?? ''), targetType: 'order',
        })
        .catch(() => undefined);
      return false;
    }
  }

  /**
   * Stores that cannot take COD: the seller opted out (Store.codEnabled === false), or has not set up Shipping yet
   * (same rule as the seller checklist). Server-side gate; the checkout `cod.available` flag only mirrors it.
   */
  private async codBlockedStores(storeIds: string[]): Promise<any[]> {
    const storeModel = this.databaseService.repositories.storeModel;
    const optedOut = await storeModel.find({ _id: { $in: storeIds }, codEnabled: false }).select('name').lean();
    if (optedOut.length > 0) return optedOut as any[];
    const docs = (await storeModel.find({ _id: { $in: storeIds } }).select(`name ${STORE_SHIPPING_SELECT}`).lean()) as any[];
    return docs.filter((s) => !isStoreShippingConfigured(s));
  }

  async codPayment(userId: string, body: any, opts: { byAdmin?: boolean } = {}) {
    const { checkoutId } = body;
    if (!checkoutId) throw new BadRequestException('checkoutId is required');

    const {
      checkoutModel,
      paymentTransactionModel,
      orderModel,
      addressModel,
      productVariantModel,
      cartModel,
    } = this.databaseService.repositories;

    const checkout = await checkoutModel.findOne({
      _id: checkoutId,
      userId,
      isDelete: false,
    });
    if (!checkout) throw new NotFoundException('Checkout not found');
    if (checkout.status === 'completed')
      throw new BadRequestException('Checkout already completed');
    if (checkout.status === 'cancelled')
      throw new BadRequestException('Checkout is cancelled');
    if (checkout.status === 'expired')
      throw new BadRequestException('Checkout has expired');
    if (checkout.expiredAt && checkout.expiredAt < new Date()) {
      await checkoutModel.findByIdAndUpdate(checkout._id, {
        status: 'expired',
      });
      throw new BadRequestException('Checkout has expired');
    }

    const hasDigital = checkout.items.some((i: any) => i.type === 'digital');
    if (hasDigital)
      throw new BadRequestException(
        'Cash on Delivery is not available for digital products',
      );
    // Server-side rule (a crafted request must not get around the offer list): no COD for pickup-point orders.
    if ((checkout as any).deliveryType === 'pickup')
      throw new BadRequestException(
        'Cash on Delivery is not available when you collect from a pickup point. Please pay online.',
      );

    // Per-seller opt-out — a store can disable COD on its own listings.
    // No platform-wide order-value ceiling — COD is available for any amount.
    const storeIds = [...new Set(checkout.items.map((i: any) => i.storeId))];
    // Several sellers are fine: each package is its own COD collection (SellerOrder.isPaid / codAmount).
    const codDisabledStores = await this.codBlockedStores(storeIds as string[]);
    if (codDisabledStores.length > 0) {
      throw new BadRequestException(
        `Cash on Delivery isn't available for: ${codDisabledStores.map((s: any) => s.name).join(', ')} — please pay online, or remove those items from your cart.`,
      );
    }

    // One query for all variants instead of one per line.
    const codVariants = await productVariantModel
      .find({ _id: { $in: [...new Set<string>(checkout.items.map((i: any) => i.variantId as string))] }, isDelete: false })
      .select('stock unlimitedStock')
      .lean();
    const codVariantById = new Map<string, any>((codVariants as any[]).map((v: any) => [String(v._id), v]));
    await this.assertStoresStillActive(checkout);
    await this.assertAppliedCouponStillValid(checkout);
    // Free delivery offer: cash on delivery keeps it only with the advance choice (asked for after placement).
    if (!opts.byAdmin)
      await this.deliveryOffer?.validateForPayment(
        checkout,
        'cash_on_delivery',
      );

    for (const item of checkout.items) {
      const variant = codVariantById.get(String(item.variantId));
      if (!variant)
        throw new BadRequestException(`Item not available: ${item.name}`);
      if (!variant.unlimitedStock && variant.stock < item.quantity) {
        throw new BadRequestException(
          `Insufficient stock for ${item.name}. Available: ${variant.stock}, required: ${item.quantity}`,
        );
      }
    }

    await this.assertGiftCardStillCovers(checkout);
    // Trust & Safety: blocked buyers, store COD rules and the phone code for risky orders. The result rides on the
    // checkout (in memory) so createOrderInner can store the score and hold the order when needed.
    if (this.trust) (checkout as any).trustAssessment = await this.trust.enforceCod(userId, checkout, { byAdmin: opts.byAdmin === true });
    // Admin's COD limit (per package) is enforced here, server-side; the fee is folded into each package's
    // shipping line IN MEMORY and saved together with the completed checkout (so a failed attempt leaves no fee).
    const codPatch = await this.prepareCodCheckout(checkout);
    // The claim also records the payment type/status (was a separate update).
    await this.claimCheckoutForPlacement(checkoutId, userId, { paymentType: 'cash_on_delivery', status: 'payment_pending' });

    let orders: any[];
    try {
      const codPaymentInfo = { paymentType: 'cash_on_delivery', isPaid: false };
      orders = await this.createOrder(userId, checkout, orderModel, addressModel, codPaymentInfo, codPaymentInfo);
    } catch (err) {
      await this.releaseCheckoutPlacementClaim(checkoutId);
      throw err;
    }
    await this.cancelPendingCardIntents(checkoutId);
    // Free delivery offer taken with the advance: ask for it now (the order waits; unpaid = delivery charged).
    if (this.deliveryOffer)
      await this.deliveryOffer
        .afterCodOrders(orders)
        .catch((err: any) =>
          console.error('Free delivery advance:', err?.message),
        );

    // Independent writes: run them together.
    // 2+ packages: the cash is collected package by package, so each package gets its own row (pending until
    // that package is marked paid - OrdersService.markPackagePaid). One package: the single row as before.
    const codRows = this.codPackageRows(orders);
    await Promise.all([
      ...(codRows.length > 1
        ? codRows.map((r) => paymentTransactionModel.create({
            userId,
            checkoutId: checkout._id.toString(),
            orderIds: orders.map((o: any) => o._id.toString()),
            paymentType: 'cash_on_delivery',
            amount: r.amount,
            currency: checkout.currency,
            fxSnapshots: checkout.fxSnapshots,
            status: 'pending',
            storeId: r.storeId,
            stripePaymentIntentId: null,
            stripeClientSecret: null,
            paidAt: null,
          }))
        : [paymentTransactionModel.create({
            userId,
            checkoutId: checkout._id.toString(),
            orderIds: orders.map((o: any) => o._id.toString()),
            paymentType: 'cash_on_delivery',
            amount: checkout.totalAmount,
            currency: checkout.currency,
            fxSnapshots: checkout.fxSnapshots,
            status: 'completed',
            stripePaymentIntentId: null,
            stripeClientSecret: null,
            paidAt: null,
          })]),
      checkoutModel.findByIdAndUpdate(checkoutId, { status: 'completed', ...(codPatch ?? {}) }),
      this.removeCheckedOutItemsFromCart(userId, checkout, cartModel),
    ]);

    return {
      success: true,
      message: 'Order placed successfully (Cash on Delivery)',
      data: { orders: orders.map((o: any) => this.formatOrder(o)) },
    };
  }

  /**
   * The Pakistan "pay into the platform's own bank account" track — same
   * "place the order now, settle payment status later" shape as COD, except
   * the buyer has already sent money (just not yet admin-confirmed) rather
   * than paying on delivery. Called by ManualPaymentsService once it has a
   * proof image ready to attach; order creation itself lives here so all
   * three payment paths (Stripe, COD, manual-transfer) share one
   * `createOrder` implementation. Digital items ARE allowed (unlike COD) —
   * this is a Stripe-equivalent alternative, not a delivery-time settlement.
   */
  async manualBankTransferPayment(userId: string, checkoutId: string) {
    if (!checkoutId) throw new BadRequestException('checkoutId is required');

    const {
      checkoutModel,
      storeModel,
      paymentTransactionModel,
      orderModel,
      addressModel,
      productVariantModel,
      cartModel,
    } = this.databaseService.repositories;

    const checkout = await checkoutModel.findOne({
      _id: checkoutId,
      userId,
      isDelete: false,
    });
    if (!checkout) throw new NotFoundException('Checkout not found');
    if (checkout.status === 'completed')
      throw new BadRequestException('Checkout already completed');
    if (checkout.status === 'cancelled')
      throw new BadRequestException('Checkout is cancelled');
    if (checkout.status === 'expired')
      throw new BadRequestException('Checkout has expired');
    if (checkout.expiredAt && checkout.expiredAt < new Date()) {
      await checkoutModel.findByIdAndUpdate(checkout._id, { status: 'expired' });
      throw new BadRequestException('Checkout has expired');
    }

    if (!(checkout.totalAmount > 0)) {
      throw new BadRequestException('There is nothing to pay for this order — if it is free, confirm it without a payment.');
    }
    await this.assertStoresStillActive(checkout);
    await this.assertAppliedCouponStillValid(checkout);
    await this.deliveryOffer?.validateForPayment(
      checkout,
      'manual_bank_transfer',
    );
    // The buyer pays the PLATFORM's own account — the admin must have filled it in.
    if (!(await this.adminConfigService.isManualTransferAvailable())) {
      throw new BadRequestException('Bank transfer is not available right now — please use another payment method.');
    }

    for (const item of checkout.items) {
      if (item.type !== 'physical') continue;
      const variant = await productVariantModel.findOne({ _id: item.variantId, isDelete: false });
      if (!variant) throw new BadRequestException(`Item not available: ${item.name}`);
      if (!variant.unlimitedStock && variant.stock < item.quantity) {
        throw new BadRequestException(`Insufficient stock for ${item.name}. Available: ${variant.stock}, required: ${item.quantity}`);
      }
    }

    // If this checkout is already PKR-denominated (the normal case for a
    // Pakistani buyer post-multi-currency-checkout), no conversion is
    // needed at all — checkout.totalAmount already IS the PKR amount to
    // transfer. Only a USD-denominated checkout that still chose this rail
    // needs converting, and that conversion now uses THIS checkout's own
    // frozen fxSnapshots — never the separate, legacy
    // ManualPaymentConfig.usdToPkrRate, which this replaces as the
    // authoritative source (previously two disconnected PKR rates could
    // silently disagree; now there is exactly one).
    let currencyConversion: { code: string; rate: number } | undefined;
    let amountPKR: number;
    let effectiveSnapshots = (checkout.fxSnapshots as any) ?? [];
    if (checkout.currency === 'PKR') {
      amountPKR = checkout.totalAmount;
    } else {
      // PKR wasn't necessarily needed when this checkout's own fxSnapshots
      // were first built (e.g. an all-USD cart with no physical items) —
      // ensureCurrencyInSnapshots fetches+appends it now if missing, and the
      // extended array is persisted back onto the checkout below so this
      // addition becomes part of its permanent record too.
      effectiveSnapshots = await this.exchangeRateService.ensureCurrencyInSnapshots(effectiveSnapshots, 'PKR');
      const ratePerUSD = this.exchangeRateService.convertWithSnapshots(1, 'USD', 'PKR', effectiveSnapshots);
      currencyConversion = { code: 'PKR', rate: ratePerUSD };
      amountPKR = this.round(checkout.totalAmount * ratePerUSD);
    }

    await this.assertGiftCardStillCovers(checkout);
    await this.claimCheckoutForPlacement(checkoutId, userId);

    let orders: any[];
    try {
      await checkoutModel.findByIdAndUpdate(checkoutId, {
        paymentType: 'manual_bank_transfer',
        status: 'payment_pending',
        fxSnapshots: effectiveSnapshots,
      });
      checkout.fxSnapshots = effectiveSnapshots as any;

      const pendingVerificationInfo = { paymentType: 'manual_bank_transfer', isPaid: false, paymentStatus: 'pending_verification' };
      orders = await this.createOrder(
        userId, checkout, orderModel, addressModel,
        pendingVerificationInfo, pendingVerificationInfo,
        currencyConversion,
      );
    } catch (err) {
      await this.releaseCheckoutPlacementClaim(checkoutId);
      throw err;
    }
    await this.cancelPendingCardIntents(checkoutId);

    await paymentTransactionModel.create({
      userId,
      checkoutId: checkout._id.toString(),
      orderIds: orders.map((o: any) => o._id.toString()),
      paymentType: 'manual_bank_transfer',
      amount: amountPKR,
      currency: 'PKR',
      fxSnapshots: checkout.fxSnapshots,
      status: 'pending', // flips to 'completed' only once an admin approves the proof
      stripePaymentIntentId: null,
      stripeClientSecret: null,
      paidAt: null,
    });

    await checkoutModel.findByIdAndUpdate(checkoutId, { status: 'completed' });
    await this.removeCheckedOutItemsFromCart(userId, checkout, cartModel);

    return {
      orders,
      amountPKR,
      fxRate: currencyConversion?.rate ?? 1,
      // Kept as `amountUSD` for backward compatibility with existing
      // consumers (ManualPaymentsService.submitPayment → ManualPaymentProof
      // schema's `amountUSD` field) — now means "the checkout's original
      // amount before PKR conversion," which is only ever literally USD
      // when checkout.currency === 'USD'; equal to amountPKR (no
      // conversion) when the checkout was already PKR. Renaming the
      // ManualPaymentProof field itself is a separate, wider-blast-radius
      // change intentionally left out of this phase.
      amountUSD: checkout.totalAmount,
      originalCurrency: checkout.currency,
    };
  }

  private formatOrder(order: any) {
    const allItems = order.sellerOrders.flatMap((so: any) =>
      so.items.map((item: any) => ({
        productId: item.productId ? String(item.productId) : null,
        name: item.name,
        image: item.image ?? null,
        sku: item.sku ?? null,
        quantity: item.quantity,
        price: item.price,
        totalPrice: item.totalPrice,
        type: item.type,
        productType: item.productType ?? null,
      })),
    );

    return {
      orderId: order._id,
      orderNumber: order.orderNumber,
      orderDate: order.createdAt,
      paymentDate: order.paidAt ?? null,
      paymentMethod: order.paymentType,
      isPaid: order.isPaid,
      paymentStatus: order.paymentStatus ?? null,
      orderStatus: order.orderStatus,
      // One entry per seller package, same fields as OrdersService.toBuyerOrderViews, so order-success can show
      // 'Pay Rs X on delivery' per package straight after placing (no extra fetch).
      packages: (order.sellerOrders ?? []).map((so: any) => ({
        storeId: String(so.storeId),
        status: so.status ?? 'pending',
        packageIsPaid: so.isPaid === true,
        packagePaidAt: so.paidAt ?? null,
        codAmount: so.codAmount ?? 0,
        codCollector: so.codCollector ?? null,
      })),
      // The currency this order was ACTUALLY placed/charged in — permanent,
      // never re-derived from today's rate or the buyer's current display
      // preference (which may have changed since). This was previously
      // missing entirely, so the order-success screen had no choice but to
      // hardcode "$" regardless of what currency the order was really in.
      currency: order.currency,
      deliveryAddress: order.shippingAddress ?? null,
      shippingEstimate: order.shippingEstimate ?? null,
      deliveryType: order.deliveryType ?? null,
      pickupPoint: order.pickupPoint ?? null,
      items: allItems,
      summary: {
        subtotal: order.subtotal,
        shipping: order.shippingFee,
        total: order.totalAmount,
      },
    };
  }

  /**
   * Places the order(s) for a checkout. Retries/duplicate webhooks hit the existing-orders guard first.
   */
  private async createOrder(
    userId: string,
    checkout: any,
    orderModel: any,
    addressModel: any,
    physicalPayment: { paymentType: string; isPaid: boolean; paymentStatus?: string } = { paymentType: 'stripe', isPaid: true },
    digitalPayment: { paymentType: string; isPaid: boolean; paymentStatus?: string } = { paymentType: 'stripe', isPaid: true },
    currencyConversion?: { code: string; rate: number },
    connectInfo?: { storeId: string; accountId: string } | null,
  ) {
    const existing = await orderModel.find({ checkoutId: checkout._id.toString(), isDelete: false });
    if (existing.length > 0) return existing;
    return this.createOrderInner(userId, checkout, orderModel, addressModel, physicalPayment, digitalPayment, currencyConversion, connectInfo);
  }

  private async createOrderInner(
    userId: string,
    checkout: any,
    orderModel: any,
    addressModel: any,
    physicalPayment: { paymentType: string; isPaid: boolean; paymentStatus?: string } = { paymentType: 'stripe', isPaid: true },
    digitalPayment: { paymentType: string; isPaid: boolean; paymentStatus?: string } = { paymentType: 'stripe', isPaid: true },
    // Set only for the Pakistan manual-bank-transfer track — every USD figure
    // computed below (subtotal, fees, item prices, discounts) is converted to
    // the buyer-facing currency at `rate` before being stored, so the placed
    // Order (and everything downstream: seller ledger via FinanceService,
    // buyer/seller-facing order screens) is genuinely denominated in that
    // currency rather than just USD with a side-note. Omitted (rate 1, same
    // `checkout.currency`) for Stripe/COD, which stay USD exactly as before.
    currencyConversion?: { code: string; rate: number },
    // Set only when this checkout's Stripe charge was routed directly to a
    // seller's own connected account (see initiatePayment's single-store
    // gate) — COD/manual-bank-transfer callers never pass this, since
    // Connect only ever applies to the online-Stripe-'full' rail.
    connectInfo?: { storeId: string; accountId: string } | null,
  ) {
    const { productVariantModel, productModel, storeModel } =
      this.databaseService.repositories;

    // Guards a webhook/poll retry (e.g. after a crash between creating the
    // physical and digital order below) from creating duplicate orders —
    // `finalizePaymentIntent`'s own transaction-status flip already prevents
    // most double-invocations, but this is a cheap second line of defense
    // directly at the point where orders get created.
    const alreadyCreated = await orderModel.find({ checkoutId: checkout._id.toString(), isDelete: false });
    if (alreadyCreated.length > 0) return alreadyCreated;

    const physicalItems = checkout.items.filter((i: any) => i.type === 'physical');
    const digitalItems = checkout.items.filter((i: any) => i.type === 'digital');

    const orderCurrency = currencyConversion?.code ?? (checkout.currency || 'USD');
    const fxSnapshots = (checkout.fxSnapshots as any) ?? [];
    // Converts `amount` from its OWN source currency into `orderCurrency`,
    // using this checkout's frozen fxSnapshots — never a fresh live rate.
    // Replaces the old single-blanket-multiplier conversion (correct only
    // when every figure shared one currency); a mixed-seller-currency cart
    // needs each figure converted from ITS OWN native currency, not a
    // single global rate applied uniformly.
    const convFrom = (n: number | null | undefined, fromCurrency: string) =>
      n == null ? n : this.exchangeRateService.convertWithSnapshots(n, fromCurrency, orderCurrency, fxSnapshots);
    // Sums `items[].totalPrice`/`[field]` by converting each line from its
    // own native currency into orderCurrency first — never summing raw
    // native-currency numbers across items that can belong to different-
    // currency sellers (mirrors CheckoutService.convertedSubtotal).
    const convertedSum = (items: any[], field: string, filter?: (i: any) => boolean) =>
      this.round(
        (filter ? items.filter(filter) : items).reduce(
          (s: number, i: any) => s + (convFrom(i[field] ?? 0, i.currency ?? checkout.currency) ?? 0),
          0,
        ),
      );

    // --- STOCK MINUS (atomic, sirf physical, unlimited variants skip decrement) ---
    const decremented: { variantId: string; quantity: number }[] = [];

    // One lookup for every line's unlimitedStock flag (was one query per line),
    // then the conditional (atomic) decrements run concurrently. A failed
    // reservation rolls back every decrement that did succeed.
    const stockVariants = physicalItems.length
      ? await productVariantModel
          .find({ _id: { $in: [...new Set<string>(physicalItems.map((i: any) => i.variantId as string))] }, isDelete: false })
          .select('unlimitedStock')
          .lean()
      : [];
    const unlimitedById = new Map<string, boolean>(
      (stockVariants as any[]).map((v: any) => [String(v._id), !!v.unlimitedStock]),
    );
    const reservable = physicalItems.filter(
      (i: any) => unlimitedById.has(String(i.variantId)) && !unlimitedById.get(String(i.variantId)),
    );
    const reservations = await Promise.allSettled(
      reservable.map((item: any) =>
        productVariantModel.updateOne(
          { _id: item.variantId, stock: { $gte: item.quantity }, isDelete: false },
          { $inc: { stock: -item.quantity } },
        ),
      ),
    );
    let failedItem: any = null;
    reservations.forEach((r, idx) => {
      const item = reservable[idx];
      if (r.status === 'fulfilled' && (r.value as any).modifiedCount > 0) {
        decremented.push({ variantId: item.variantId, quantity: item.quantity });
      } else if (!failedItem) {
        failedItem = item;
      }
    });
    if (failedItem) {
      if (decremented.length > 0) {
        await productVariantModel.bulkWrite(
          decremented.map((d) => ({
            updateOne: { filter: { _id: d.variantId }, update: { $inc: { stock: d.quantity } } },
          })),
        );
      }
      throw new BadRequestException(`Stock not available for item: ${failedItem.name}`);
    }

    // --- shipping address (physical ke liye) ---
    let shippingAddress: any = null;
    if (checkout.addressId) {
      const address = await addressModel.findOne({
        _id: checkout.addressId,
        isDelete: false,
      });
      if (address) {
        shippingAddress = {
          recipientName: address.recipientName,
          phoneNumber: address.phoneNumber,
          addressLine1: address.addressLine1,
          addressLine2: address.addressLine2 ?? null,
          city: address.city,
          state: address.state,
          zipCode: address.zipCode,
          country: typeof address.country === 'string' && /^[A-Za-z]{2}$/.test(address.country) ? address.country.toUpperCase() : null,
        };
        // Pickup order: the parcel goes to the POINT; only the buyer's name + phone come from the saved address.
        const pp = (checkout as any).deliveryType === 'pickup' ? (checkout as any).pickupPoint : null;
        if (pp) {
          shippingAddress = {
            recipientName: address.recipientName,
            phoneNumber: address.phoneNumber,
            addressLine1: pp.address,
            addressLine2: `Pickup point: ${pp.name}`,
            city: pp.city,
            state: pp.province || address.state,
            // A pickup point has no postal code; the buyer's own zip would print a wrong one on the parcel label.
            zipCode: PICKUP_ZIP_PLACEHOLDER,
            country: shippingAddress.country,
          };
        }
      }
    }

    // Every seller is always credited in THEIR OWN Store.baseCurrency,
    // regardless of what currency the buyer paid in (see
    // SellerOrder.settlementCurrency/settlementAmount's schema comment) —
    // batch-fetched once per distinct store, same one-query-instead-of-N
    // pattern used elsewhere in this codebase.
    const allStoreIds = [...new Set(checkout.items.map((i: any) => i.storeId))] as string[];
    const storesById = new Map(
      (
        await storeModel.find({ _id: { $in: allStoreIds } }).select('baseCurrency fulfillmentMode dispatchDays').lean()
      ).map((s: any) => [s._id.toString(), s]),
    );

    // Per-product dispatch-time overrides (working days) for the physical lines; a failed read just means the store value is used.
    const dispatchOverrides = new Map<string, number | null>();
    try {
      const pids: string[] = [...new Set<string>(physicalItems.map((i: any) => String(i.productId)))];
      if (pids.length) {
        const prods: any[] = await productModel.find({ _id: { $in: pids } }).select('dispatchDaysOverride').lean();
        for (const p of prods) dispatchOverrides.set(String(p._id), p.dispatchDaysOverride ?? null);
      }
    } catch { /* store value applies */ }

    // Each store with physical items has its own shipping line on the checkout
    // (CheckoutService.addShippingInCheckout). A checkout created before per-store
    // shipping existed has none: it was single-store by construction, so the whole
    // flat fee belongs to that one store.
    const shippingByStoreId = new Map<string, number>(
      ((checkout.shippingByStore as any[]) ?? []).map((l: any) => [l.storeId, l.fee ?? 0] as [string, number]),
    );
    if (shippingByStoreId.size === 0 && (checkout.shippingFee || 0) > 0) {
      const firstPhysicalStore = physicalItems[0]?.storeId;
      if (firstPhysicalStore) shippingByStoreId.set(firstPhysicalStore, checkout.shippingFee);
    }

    // --- helper: ek type ke items ko store-wise sellerOrders me ---
    const buildSellerOrders = (items: any[]) => {
      const storeMap: Record<string, any[]> = {};
      for (const item of items) {
        const key = item.storeId || item.sellerId;
        if (!storeMap[key]) storeMap[key] = [];
        storeMap[key].push(item);
      }

      return Object.values(storeMap).map((storeItems) => {
        // Every item in one group belongs to the same store, hence the
        // same native currency — safe to sum raw here (unlike the
        // order-level rollups below, which span multiple stores/currencies).
        const storeCurrency = storeItems[0].currency ?? checkout.currency;
        const subtotalNative = storeItems.reduce((s, i) => s + i.totalPrice, 0);
        const sellerStoreId = storeItems[0].storeId;
        const settlementCurrency = storesById.get(sellerStoreId)?.baseCurrency ?? storeCurrency;
        // Only items whose campaign is platform-sponsored count toward this
        // restoring this seller's payout — see FinanceService.recordSale.
        const platformSponsoredDiscountUSDNative = storeItems.reduce(
          (s, i) =>
            s +
            (i.campaignSponsorType === 'platform'
              ? (i.campaignDiscountUSD ?? 0)
              : 0) +
            // Platform-funded coupon (Edudeen Premium monthly coupon): reimbursed to the seller like a sponsored campaign.
            (i.couponSponsorType === 'platform' ? (i.couponDiscountUSD ?? 0) : 0) +
            // Platform-funded Premium price (admin's platform offer): the seller is credited as if only their own premium discount existed.
            (i.premiumPlatformDiscountUSD ?? 0),
          0,
        );
        // Settlement basis: `storeCurrency` IS this seller's own
        // Store.baseCurrency (settlementCurrency) by construction — an
        // item's `currency` was stamped from its owning store at
        // checkout-item-build time (see CheckoutService.createCheckout).
        // So the native (never-converted) figures ARE already exactly what
        // the seller is credited — no conversion, and no risk of
        // compounding rounding error from converting native→orderCurrency
        // and back again just to arrive at the same number.
        const settlementAmount = this.round(subtotalNative + platformSponsoredDiscountUSDNative);
        const isConnectSettled = connectInfo?.storeId === sellerStoreId;
        // This store's own shipping line: in the order's currency, and in the
        // seller's settlement currency (what a seller-fulfilled store is credited).
        const lineFeeInCheckoutCurrency = storeItems[0].type === 'physical' ? (shippingByStoreId.get(sellerStoreId) ?? 0) : 0;
        // Free delivery offer: the delivery Edudeen waived on this store's line (Edudeen pays the seller later).
        const offerWaivedInCheckoutCurrency =
          storeItems[0].type === 'physical'
            ? Number(
                ((checkout.shippingByStore as any[]) ?? []).find(
                  (x: any) => x.storeId === sellerStoreId,
                )?.offerWaived ?? 0,
              ) || 0
            : 0;
        let settlementDeliveryOfferWaived = 0;
        if (offerWaivedInCheckoutCurrency > 0) {
          try {
            settlementDeliveryOfferWaived = this.round(
              this.exchangeRateService.convertWithSnapshots(
                offerWaivedInCheckoutCurrency,
                checkout.currency,
                settlementCurrency,
                fxSnapshots,
              ),
            );
          } catch (err: any) {
            console.error(
              'Free delivery settlement conversion failed:',
              err?.message,
              { storeId: sellerStoreId },
            );
          }
        }
        const sellerShippingFee = convFrom(lineFeeInCheckoutCurrency, checkout.currency) ?? 0;
        let settlementShippingFee = 0;
        if (lineFeeInCheckoutCurrency > 0) {
          try {
            settlementShippingFee = this.exchangeRateService.convertWithSnapshots(lineFeeInCheckoutCurrency, checkout.currency, settlementCurrency, fxSnapshots);
          } catch (err: any) {
            console.error('Shipping settlement conversion failed:', err?.message, { storeId: sellerStoreId });
          }
        }
        return {
          sellerId: storeItems[0].sellerId,
          storeId: storeItems[0].storeId,
          fulfillmentType: storeItems[0].type, // 'physical' ya 'digital'
          // Snapshot of who ships this sub-order (Store.fulfillmentMode now, not whenever it is read later).
          // Digital sub-orders ship nothing, so they carry none.
          fulfillmentMode: storeItems[0].type === 'physical' ? (storesById.get(sellerStoreId)?.fulfillmentMode ?? 'seller') : null,
          // Snapshot of the dispatch time (working days) at order creation: Store value, or the largest per-product override. Digital: none.
          dispatchDays: storeItems[0].type === 'physical' ? resolvePackageDispatchDays(storesById.get(sellerStoreId)?.dispatchDays, storeItems.map((i: any) => dispatchOverrides.get(String(i.productId)))) : null,
          settlementCurrency,
          settlementAmount,
          shippingFee: sellerShippingFee,
          settlementShippingFee,
          deliveryOfferWaived:
            convFrom(offerWaivedInCheckoutCurrency, checkout.currency) ?? 0,
          settlementDeliveryOfferWaived,
          // How the delivery charge was priced (courier/service/ETA/source); booking is locked to this courier.
          shippingCourier: (() => {
            if (storeItems[0].type !== 'physical') return null;
            const l: any = ((checkout.shippingByStore as any[]) ?? []).find((x: any) => x.storeId === sellerStoreId);
            return l?.source ? { courier: l.courier ?? null, service: l.service ?? null, etaDays: l.etaDays ?? null, source: l.source } : null;
          })(),
          settledViaConnect: isConnectSettled,
          stripeConnectedAccountId: isConnectSettled ? connectInfo!.accountId : null,
          items: storeItems.map((i) => ({
            productId: i.productId,
            variantId: i.variantId,
            type: i.type,
            productType: i.productType ?? null,
            name: i.name,
            image: i.image ?? null,
            sku: i.sku ?? null,
            options: i.options ?? [],
            licenseType: i.licenseType ?? null,
            quantity: i.quantity,
            price: convFrom(i.price, storeCurrency),
            totalPrice: convFrom(i.totalPrice, storeCurrency),
            originalPrice: convFrom(i.originalPrice ?? null, storeCurrency),
            subscriberDiscountUSD: convFrom(i.subscriberDiscountUSD ?? 0, storeCurrency),
            couponDiscountUSD: convFrom(i.couponDiscountUSD ?? 0, storeCurrency),
            giftCardDiscountUSD: convFrom(i.giftCardDiscountUSD ?? 0, storeCurrency),
            couponId: i.couponId ?? null,
            campaignId: i.campaignId ?? null,
            campaignDiscountUSD: convFrom(i.campaignDiscountUSD ?? 0, storeCurrency),
            campaignSponsorType: i.campaignSponsorType ?? null,
            couponSponsorType: i.couponSponsorType ?? null,
            premiumDiscountUSD: convFrom(i.premiumDiscountUSD ?? 0, storeCurrency),
            premiumDiscountPercent: i.premiumDiscountPercent ?? 0,
            premiumPlatformDiscountUSD: convFrom(i.premiumPlatformDiscountUSD ?? 0, storeCurrency),
            premiumSellerPercent: i.premiumSellerPercent ?? 0,
            premiumPlatformPercent: i.premiumPlatformPercent ?? 0,
            premiumFeePercent: i.premiumFeePercent ?? null,
            autoDiscountId: i.autoDiscountId ?? null,
            autoDiscountUSD: convFrom(i.autoDiscountUSD ?? 0, storeCurrency),
            status: 'pending',
          })),
          subtotal: convFrom(subtotalNative, storeCurrency),
          platformSponsoredDiscountUSD: convFrom(platformSponsoredDiscountUSDNative, storeCurrency),
          status: 'pending',
          tracking: null,
          shippedAt: null,
          deliveredAt: null,
          cancelledAt: null,
          cancelReason: null,
        };
      });
    };

    // unique orderNumber (counter se taaki same-ms collision na ho)
    let seq = 0;
    const genOrderNumber = () =>
      `ORD-${Date.now()}-${seq++}-${Math.floor(Math.random() * 9000 + 1000)}`;

    const createdOrders: any[] = [];

    // Coupon discount was already distributed per-item at checkout time
    // (CheckoutService.distributeCouponDiscount mutates item.totalPrice
    // directly) — so each group's `subtotal` below is already net of the
    // discount; we just sum item.couponDiscountUSD for receipt/analytics display.

    // === PHYSICAL ORDER ===
    if (physicalItems.length > 0) {
      const sellerOrders = buildSellerOrders(physicalItems);
      // Cash on delivery: each package is collected by its own rider, so it carries its own amount
      // (items + its own shipping) and its own paid flag (see OrdersService.markPaid).
      if (physicalPayment.paymentType === 'cash_on_delivery' && !physicalPayment.isPaid) {
        const collectors = await this.codCollectorsFor(checkout);
        for (const so of sellerOrders as any[]) {
          so.isPaid = false;
          so.paidAt = null;
          // Whose cash: Edudeen's courier -> 'platform' (admin confirms, seller credited after), else the seller's rider.
          so.codCollector = collectors.get(String(so.storeId)) ?? 'seller';
          so.codAmount = this.round((so.subtotal ?? 0) + (so.shippingFee ?? 0));
        }
      }
      // Spans potentially multiple sellers/currencies — each item is
      // converted from its OWN native currency into orderCurrency before
      // summing (convertedSum), never summed raw across mixed currencies.
      const subtotal = convertedSum(physicalItems, 'totalPrice');
      // checkout.shippingFee is always already in checkout.currency (see
      // CheckoutService.addShippingInCheckout) — convert it into
      // orderCurrency the same way (a no-op when they're the same, as in
      // every case except manual-bank-transfer).
      // The order's shipping is the sum of its sub-orders' own lines.
      const shippingFee = this.round(sellerOrders.reduce((sum: number, so: any) => sum + (so.shippingFee ?? 0), 0));
      const subscriberDiscountTotal = convertedSum(physicalItems, 'subscriberDiscountUSD');
      const couponDiscountTotal = convertedSum(physicalItems, 'couponDiscountUSD');
      const giftCardDiscountTotal = convertedSum(physicalItems, 'giftCardDiscountUSD');
      const autoDiscountTotal = convertedSum(physicalItems, 'autoDiscountUSD');
      const campaignDiscountTotal = convertedSum(physicalItems, 'campaignDiscountUSD');
      const platformSponsoredDiscountTotal = this.round(
        convertedSum(physicalItems, 'campaignDiscountUSD', (i) => i.campaignSponsorType === 'platform') +
        convertedSum(physicalItems, 'couponDiscountUSD', (i) => i.couponSponsorType === 'platform') +
        convertedSum(physicalItems, 'premiumPlatformDiscountUSD'),
      );
      const premiumDiscountTotal = convertedSum(physicalItems, 'premiumDiscountUSD');
      const premiumPlatformDiscountTotal = convertedSum(physicalItems, 'premiumPlatformDiscountUSD');

      const physicalOrder = await orderModel.create({
        orderNumber: genOrderNumber(),
        userId,
        checkoutId: checkout._id.toString(),
        currency: orderCurrency,
        fxSnapshots,
        sellerOrders,
        shippingAddress,
        shippingEstimate: checkout.shippingEstimate ?? null,
        ...((checkout as any).deliveryType === 'pickup'
          ? { deliveryType: 'pickup', pickupPoint: (checkout as any).pickupPoint ?? null }
          : {}),
        subtotal,
        shippingFee,
        taxAmount: 0,
        subscriberDiscountTotal,
        couponCode: couponDiscountTotal > 0 ? checkout.couponCode : null,
        couponDiscountTotal,
        giftCardCode: giftCardDiscountTotal > 0 ? checkout.giftCardCode : null,
        giftCardDiscountTotal,
        campaignDiscountTotal,
        autoDiscountTotal,
        platformSponsoredDiscountTotal,
        isPremiumOrder: !!checkout.isPremiumBuyer,
        premiumDiscountTotal,
        premiumPlatformDiscountTotal,
        totalAmount: this.round(subtotal + shippingFee),
        giftMessage: checkout.giftMessage ?? null,
        giftWrap: !!checkout.giftWrap,
        paymentType: physicalPayment.paymentType,
        paymentStatus: physicalPayment.paymentStatus ?? (physicalPayment.isPaid ? 'paid' : 'unpaid'),
        isPaid: physicalPayment.isPaid,
        paidAt: physicalPayment.isPaid ? new Date() : null,
        orderStatus: 'pending',
        attributionSource: checkout.attributionSource ?? 'other',
        attributedBannerId: checkout.attributedBannerId ?? null,
        attributedStoreBannerId: checkout.attributedStoreBannerId ?? null,
        deliveryOffer:
          this.deliveryOffer?.orderRecord(
            checkout,
            sellerOrders as any[],
            physicalPayment.paymentType,
            (n: number) => {
              try {
                return this.exchangeRateService.convertWithSnapshots(
                  n,
                  orderCurrency,
                  'PKR',
                  fxSnapshots,
                );
              } catch {
                return 0;
              }
            },
          ) ?? null,
        isDelete: false,
      });
      createdOrders.push(physicalOrder);
    }

    // === DIGITAL ORDER ===
    if (digitalItems.length > 0) {
      const sellerOrders = buildSellerOrders(digitalItems);
      const subtotal = convertedSum(digitalItems, 'totalPrice');
      const subscriberDiscountTotal = convertedSum(digitalItems, 'subscriberDiscountUSD');
      const couponDiscountTotal = convertedSum(digitalItems, 'couponDiscountUSD');
      const giftCardDiscountTotal = convertedSum(digitalItems, 'giftCardDiscountUSD');
      const autoDiscountTotal = convertedSum(digitalItems, 'autoDiscountUSD');
      const campaignDiscountTotal = convertedSum(digitalItems, 'campaignDiscountUSD');
      const platformSponsoredDiscountTotal = this.round(
        convertedSum(digitalItems, 'campaignDiscountUSD', (i) => i.campaignSponsorType === 'platform') +
        convertedSum(digitalItems, 'couponDiscountUSD', (i) => i.couponSponsorType === 'platform') +
        convertedSum(digitalItems, 'premiumPlatformDiscountUSD'),
      );
      const premiumDiscountTotal = convertedSum(digitalItems, 'premiumDiscountUSD');
      const premiumPlatformDiscountTotal = convertedSum(digitalItems, 'premiumPlatformDiscountUSD');

      const digitalOrder = await orderModel.create({
        orderNumber: genOrderNumber(),
        userId,
        checkoutId: checkout._id.toString(),
        currency: orderCurrency,
        fxSnapshots,
        sellerOrders,
        shippingAddress: null,
        subtotal,
        shippingFee: 0,
        taxAmount: 0,
        subscriberDiscountTotal,
        couponCode: couponDiscountTotal > 0 ? checkout.couponCode : null,
        couponDiscountTotal,
        giftCardCode: giftCardDiscountTotal > 0 ? checkout.giftCardCode : null,
        giftCardDiscountTotal,
        campaignDiscountTotal,
        autoDiscountTotal,
        platformSponsoredDiscountTotal,
        isPremiumOrder: !!checkout.isPremiumBuyer,
        premiumDiscountTotal,
        premiumPlatformDiscountTotal,
        totalAmount: subtotal,
        paymentType: digitalPayment.paymentType,
        paymentStatus: digitalPayment.paymentStatus ?? (digitalPayment.isPaid ? 'paid' : 'unpaid'),
        isPaid: digitalPayment.isPaid,
        paidAt: digitalPayment.isPaid ? new Date() : null,
        orderStatus: 'pending',
        attributionSource: checkout.attributionSource ?? 'other',
        attributedBannerId: checkout.attributedBannerId ?? null,
        attributedStoreBannerId: checkout.attributedStoreBannerId ?? null,
        isDelete: false,
      });
      createdOrders.push(digitalOrder);
    }

    if (checkout.attributedBannerId || checkout.attributedStoreBannerId) {
      // A checkout could in principle carry both (unlikely, but not
      // contradictory) — record a conversion row for whichever ids are set,
      // each attributed to the Banner/StoreBanner the buyer actually clicked
      // (never a PromotionRequest id directly; see the schema comment).
      const conversions = createdOrders.flatMap((o: any) => {
        const rows: { entityType: 'banner' | 'store_banner'; entityId: string; orderId: string; revenue: number }[] = [];
        if (checkout.attributedBannerId) rows.push({ entityType: 'banner', entityId: checkout.attributedBannerId, orderId: o._id.toString(), revenue: o.totalAmount });
        if (checkout.attributedStoreBannerId) rows.push({ entityType: 'store_banner', entityId: checkout.attributedStoreBannerId, orderId: o._id.toString(), revenue: o.totalAmount });
        return rows;
      });
      this.promotionsService.recordConversions(conversions).catch(() => {});
    }

    // purchaseCount increment — har item ke product pe
    if (checkout.items.length > 0) {
      await productModel.bulkWrite(
        checkout.items.map((item: any) => ({
          updateOne: { filter: { _id: item.productId }, update: { $inc: { purchaseCount: item.quantity } } },
        })),
      );
    }

    // Coupon/reward-voucher usage is only counted once the order is
    // actually placed (not at apply time) — an abandoned/expired checkout
    // must not consume a limited-use coupon or a redeemed reward voucher.
    // `couponStoreId` is legitimately null for a scope:'platform' coupon
    // (see Coupon schema) — the old `&& checkout.couponStoreId` guard
    // treated that as "no coupon applied" and silently skipped the
    // increment, so a platform-wide coupon's `usageLimit` was never
    // enforced. Match on scope explicitly instead.
    if (checkout.couponCode) {
      if (checkout.couponSourceType === 'reward_voucher') {
        await this.databaseService.repositories.rewardVoucherModel.updateOne(
          { storeId: checkout.couponStoreId, code: checkout.couponCode, status: 'active' },
          { status: 'used', usedAt: new Date(), checkoutId: String(checkout._id), orderId: orderIdForStore(createdOrders, checkout.couponStoreId) },
        );
      } else {
        const couponFilter = checkout.couponStoreId
          ? { storeId: checkout.couponStoreId, code: checkout.couponCode, scope: 'seller' }
          : { code: checkout.couponCode, scope: 'platform' };
        // Increment only while still under the limit, in one atomic step, so
        // concurrent orders can't all read "1 use left" and all consume it.
        // The order is already paid for by this point, so an overrun is
        // honoured for this buyer and flagged rather than failing the order.
        const res = await (this.databaseService.repositories.couponModel as any).updateOne(
          {
            ...couponFilter,
            $or: [{ usageLimit: null }, { $expr: { $lt: ['$usageCount', '$usageLimit'] } }],
          },
          { $inc: { usageCount: 1 } },
        );
        if (res.modifiedCount === 0) {
          await (this.databaseService.repositories.couponModel as any).updateOne(couponFilter, { $inc: { usageCount: 1 } });
          await this.activityLogService.log({
            storeId: checkout.couponStoreId ?? 'platform',
            category: 'marketing',
            action: 'coupon_usage_limit_exceeded',
            description: `Coupon ${checkout.couponCode} was used past its usage limit by concurrent checkout ${checkout._id}`,
            actorId: 'system',
            actorRole: 'system',
            isSecurityAlert: false,
            targetId: String(checkout._id),
            targetType: 'checkout',
          });
        }
      }
    }

    // Gift card balance is likewise only decremented once the order is
    // actually placed, not at apply-coupon-style time — an abandoned
    // checkout must not spend real gift-card value.
    if (checkout.giftCardCode && checkout.giftCardStoreId && checkout.giftCardDiscountTotalUSD > 0) {
      await this.giftCardsService.redeemAtOrderPlacement(
        checkout.giftCardStoreId,
        checkout.giftCardCode,
        checkout.giftCardDiscountTotalUSD,
        String(checkout._id),
        orderIdForStore(createdOrders, checkout.giftCardStoreId),
      );
    }

    // Trust & Safety: store the COD score on the order(s) and hold a risky one before sellers start packing.
    if (this.trust && (checkout as any).trustAssessment) {
      await this.trust.recordOrders(createdOrders, (checkout as any).trustAssessment).catch(() => undefined);
    }

    const notifiedSellers = new Set<string>();
    for (const createdOrder of createdOrders) {
      for (const so of createdOrder.sellerOrders) {
        if (notifiedSellers.has(`${createdOrder._id}:${so.sellerId}`)) continue;
        notifiedSellers.add(`${createdOrder._id}:${so.sellerId}`);
        this.notificationsService
          .notify({
            recipientId: so.sellerId,
            recipientRole: 'seller',
            type: NOTIFICATION_TYPES.ORDER_PLACED,
            title: 'New order received',
            body: `You have a new order #${createdOrder.orderNumber} for ${so.items.length} item(s).`,
            data: { orderId: createdOrder._id.toString(), orderNumber: String(createdOrder.orderNumber ?? ''), storeId: so.storeId, link: `/store/${so.storeId}/orders` },
          })
          .catch(() => {});
      }
    }

    // Dispatch: the seller's ringing "new order" alert and accept step (DispatchService listens; never blocks the order).
    try { this.events?.emit('orders.created', { orderIds: createdOrders.map((o: any) => String(o._id)) }); } catch { /* best effort */ }

    // Low / out-of-stock alerts: only when THIS order pushes a variant across the line (no repeat alerts per sale).
    void this.notifyStockCrossings(createdOrders).catch(() => {});

    // Buyer confirmation + emailed receipt, one per order (a mixed cart
    // becomes a physical and a digital order).
    for (const createdOrder of createdOrders) {
      // A free digital claim is "availed" (it goes straight to My Library), not a paid/placed order.
      const freeClaim = createdOrder.paymentType === 'free' && (createdOrder.sellerOrders ?? []).every((so: any) => (so.items ?? []).every((i: any) => i.type === 'digital'));
      this.notificationsService
        .notify({
          recipientId: userId,
          recipientRole: 'user',
          type: NOTIFICATION_TYPES.ORDER_PLACED,
          title: freeClaim ? 'Availed' : 'Order confirmed',
          body: freeClaim ? `Your free resource (order #${createdOrder.orderNumber}) is now in My Library.` : `Your order #${createdOrder.orderNumber} has been placed.`,
          data: { orderId: createdOrder._id.toString(), link: `/account/orders/${createdOrder._id.toString()}` },
          email: orderPlacedEmail(createdOrder),
          channelEvent: {
            event: createdOrder.paymentType === 'cash_on_delivery' ? 'cod_confirmation' : 'order_placed',
            vars: { orderNumber: String(createdOrder.orderNumber ?? ''), total: `${createdOrder.currency ?? ''} ${createdOrder.totalAmount ?? ''}`.trim() },
            fallbackPhone: createdOrder.shippingAddress?.phoneNumber ?? null,
          },
        })
        .catch(() => {});
    }

    return createdOrders;
  }
}
