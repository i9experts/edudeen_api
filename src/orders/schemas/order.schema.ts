import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';
import { RealtimeService } from '../../realtime/realtime.service';
import { FxSnapshot, FxSnapshotSchema } from '../../exchange-rate/schemas/exchange-rate.schema';

export type OrderDocument = HydratedDocument<Order>;

@Schema({ _id: true })
export class OrderItem {
  @Prop({ type: String, required: true })
  productId: string;

  @Prop({ type: String, default: null })
  variantId: string | null;

  @Prop({ type: String, enum: ['physical', 'digital'], required: true })
  type: string;

  // The product's own category — 'educational' collapses to `type: 'digital'` above
  // for fulfillment purposes, but is kept here too so order history/labels can
  // still say "Educational" instead of a generic "Digital". Absent on orders
  // placed before this field existed — display code must fall back to `type`.
  @Prop({
    type: String,
    enum: ['physical', 'digital', 'educational'],
    default: null,
  })
  productType: string | null;

  // snapshot fields
  @Prop({ type: String, required: true })
  name: string;

  @Prop({ type: String, default: null })
  image: string | null;

  @Prop({ type: String, default: null })
  sku: string | null;

  @Prop({ type: [{ name: String, value: String }], default: [] })
  options: { name: string; value: string }[];

  @Prop({ type: String, default: null })
  licenseType: string | null;

  @Prop({ required: true })
  quantity: number;

  @Prop({ required: true })
  price: number;

  @Prop({ required: true })
  totalPrice: number;

  // Set only when a subscriber discount was applied at checkout — kept for
  // order-history display ("member savings: $X") and seller analytics.
  @Prop({ type: Number, default: null })
  originalPrice: number | null;

  @Prop({ type: Number, default: 0 })
  subscriberDiscountUSD: number;

  // Coupon discount allocated to this line at checkout — see
  // CheckoutItem.couponDiscountUSD, copied through at order creation.
  @Prop({ type: Number, default: 0 })
  couponDiscountUSD: number;

  // Gift card discount allocated to this line at checkout — see
  // CheckoutItem.giftCardDiscountUSD, copied through at order creation.
  @Prop({ type: Number, default: 0 })
  giftCardDiscountUSD: number;

  // Coupon document that discounted this line (reporting only; null on older orders).
  @Prop({ type: String, default: null })
  couponId: string | null;

  // Automatic platform-campaign discount allocated to this line at checkout —
  // see CheckoutItem.campaignId/campaignDiscountUSD, copied through as-is.
  @Prop({ type: String, default: null })
  campaignId: string | null;

  @Prop({ type: Number, default: 0 })
  campaignDiscountUSD: number;

  // A seller's own no-code automatic discount (DiscountsService) allocated
  // to this line at checkout — see CheckoutItem.autoDiscountId/autoDiscountUSD.
  @Prop({ type: String, default: null })
  autoDiscountId: string | null;

  @Prop({ type: Number, default: 0 })
  autoDiscountUSD: number;

  // Who bears campaignDiscountUSD — see Campaign.sponsorType /
  // CheckoutItem.campaignSponsorType. 'platform' means this line's discount
  // was reimbursed to the seller (see SellerOrder.platformSponsoredDiscountUSD),
  // not absorbed out of their own payout.
  @Prop({ type: String, enum: ['seller', 'platform'], default: null })
  campaignSponsorType: 'seller' | 'platform' | null;

  // Edudeen Premium member price given on this line (seller-funded) - see CheckoutItem.premiumDiscountUSD.
  @Prop({ type: Number, default: 0 })
  premiumDiscountUSD: number;

  @Prop({ type: Number, default: 0 })
  premiumDiscountPercent: number;

  // Premium breakdown: premiumDiscountUSD = seller-funded part; this = platform-funded part (reimbursed to the seller).
  @Prop({ type: Number, default: 0 })
  premiumPlatformDiscountUSD: number;

  @Prop({ type: Number, default: 0 })
  premiumSellerPercent: number;

  @Prop({ type: Number, default: 0 })
  premiumPlatformPercent: number;

  // Platform fee % charged on this line instead of the per-type fee (null = normal fee).
  @Prop({ type: Number, default: null })
  premiumFeePercent: number | null;

  // 'platform' = couponDiscountUSD on this line is platform-funded (reimbursed to the seller).
  @Prop({ type: String, enum: ['platform'], default: null })
  couponSponsorType: 'platform' | null;

  // cancel/refund item-level pe
  @Prop({
    type: String,
    enum: [
      'pending',
      'processing',
      'shipped',
      'delivered',
      'completed',
      'cancelled',
      'refunded',
    ],
    default: 'pending',
  })
  status: string;

  @Prop({ type: Date, default: null })
  cancelledAt: Date | null;

  /** Who cancelled (set only where a cancel path exists; old docs have none and are left out of seller metrics). */
  @Prop({ type: String, enum: ['buyer', 'seller', 'admin', 'system', null], default: null })
  cancelledBy: 'buyer' | 'seller' | 'admin' | 'system' | null;

  @Prop({ type: String, default: null })
  cancelReason: string | null;

  @Prop({ default: 0 })
  refundedAmount: number;

  // Units of this line refunded so far (admin partial-quantity refunds). 0 on older orders; a line refunded in full
  // has status 'refunded' whatever this says.
  @Prop({ type: Number, default: 0 })
  refundedQuantity: number;

  @Prop({ default: 0 })
  downloadCount!: number;

  // return fields
  @Prop({
    type: String,
    enum: ['none', 'requested', 'approved', 'rejected'],
    default: 'none',
  })
  returnStatus!: string;

  @Prop({ type: String, default: null })
  returnReason!: string | null;

  @Prop({ type: Date, default: null })
  returnRequestedAt!: Date | null;

  @Prop({ type: String, default: null })
  returnRejectReason!: string | null;

  // Optional structured detail (additive; old returns have none of these).
  @Prop({ type: String, default: null })
  returnReasonCode!: string | null;

  @Prop({ type: String, default: null })
  returnNote!: string | null;

  @Prop({ type: [String], default: [] })
  returnEvidence!: string[];

  // Tracking-only steps after approval (item_received, replacement_sent). Never moves money.
  @Prop({ type: String, enum: ['item_received', 'replacement_sent', null], default: null })
  returnFollowUp!: string | null;

  @Prop({ type: String, default: null })
  returnFollowUpNote!: string | null;

  // Status trail [{status, at, by, byRole, note}].
  @Prop({ type: [Object], default: undefined })
  returnHistory?: Record<string, any>[];

  // The buyer's return parcel once they sent it back (record only; the seller still confirms "item received").
  @Prop({ type: Object, default: null })
  returnShipment?: { carrier: string; trackingNumber: string; note: string | null; sentAt: Date } | null;
}

export const OrderItemSchema = SchemaFactory.createForClass(OrderItem);

@Schema({ _id: false })
export class OrderTracking {
  @Prop({ type: String, default: null })
  carrier: string | null;

  @Prop({ type: String, default: null })
  trackingNumber: string | null;

  @Prop({ type: String, default: null })
  trackingUrl: string | null;

  // Self-delivery ("I deliver myself"): no tracking number, optional expected date + note. Old orders: absent.
  @Prop({ type: Date, default: null })
  expectedDeliveryDate: Date | null;

  @Prop({ type: String, default: null })
  note: string | null;
}

export const OrderTrackingSchema = SchemaFactory.createForClass(OrderTracking);

// A shipment booked through a courier integration (see src/couriers). Manual tracking
// (OrderTracking above) stays the default; this is only set when a seller books via a courier.
@Schema({ _id: false })
export class CourierShipment {
  @Prop({ type: String, default: null })
  courier: string | null;

  @Prop({ type: String, default: null })
  trackingNumber: string | null;

  @Prop({ type: String, default: null })
  labelUrl: string | null;

  @Prop({ type: Date, default: null })
  bookedAt: Date | null;

  // Cash the courier collects at the door (PKR), as booked.
  @Prop({ type: Number, default: 0 })
  codAmount: number;

  // Courier's own latest status text (PostEx: transactionStatus) and when it was last read.
  @Prop({ type: String, default: null })
  lastStatus: string | null;

  @Prop({ type: Date, default: null })
  lastCheckedAt: Date | null;

  // Delivery attempt made (PostEx "Attempted"): waiting for a retry / return instruction.
  @Prop({ type: Object, default: null })
  attempt: {
    reason: string | null;
    at: Date;
    advice: 'retry' | 'return' | null;
    adviceAt: Date | null;
    adviceBy: string | null;
    remarks: string | null;
  } | null;

  // Booking cancelled at the courier (order cancelled in Edudeen).
  @Prop({ type: Date, default: null })
  cancelledAt: Date | null;

  // Why the courier refused to cancel (parcel already picked up); the cancel is not retried.
  @Prop({ type: String, default: null })
  cancelError: string | null;

  // Included in a PostEx load sheet (handed to the PostEx rider at the warehouse).
  @Prop({ type: Date, default: null })
  loadSheetAt: Date | null;

  // COD cash paid out by the courier (PostEx payment-status).
  @Prop({ type: Object, default: null })
  payout: {
    settled: boolean;
    settlementDate: string | null;
    cprNumber1: string | null;
    cprNumber2: string | null;
    upfrontPaymentDate: string | null;
    reservePaymentDate: string | null;
    checkedAt: Date;
  } | null;
}

export const CourierShipmentSchema = SchemaFactory.createForClass(CourierShipment);

// One courier status update (from a courier webhook) on the order timeline.
@Schema({ _id: false })
export class TrackingEvent {
  @Prop({ type: String, default: null })
  status: string | null;

  @Prop({ type: String, default: null })
  description: string | null;

  @Prop({ type: String, default: null })
  location: string | null;

  @Prop({ type: Date, default: null })
  at: Date | null;

  @Prop({ type: String, default: 'courier' })
  source: string;
}

export const TrackingEventSchema = SchemaFactory.createForClass(TrackingEvent);

// ek store ka hissa — status items se derive hota hai
@Schema({ _id: true })
export class SellerOrder {
  @Prop({ type: String, required: true })
  sellerId: string;

  @Prop({ type: String, required: true })
  storeId: string;

  @Prop({
    type: String,
    enum: ['physical', 'digital', 'mixed'],
    required: true,
  })
  fulfillmentType: string;

  // Who ships this sub-order's physical items, snapshotted from the store at
  // order creation. null/absent = 'seller' (every order placed before the
  // setting existed). 'platform' = the platform collects COD cash and handles
  // delivery, so the seller is credited the sale (see isSellerCollectedCod).
  @Prop({ type: String, enum: ['seller', 'platform', null], default: null })
  fulfillmentMode: string | null;

  // Who collects the COD cash of this package (snapshot at order time): 'platform' = Edudeen's courier
  // (TCS/Leopards/PostEx), 'seller' = the seller's own rider. null = not COD / old order -> falls back to
  // fulfillmentMode (see cashMode in finance.service.ts). Does NOT decide who may ship.
  @Prop({ type: String, enum: ['seller', 'platform', null], default: null })
  codCollector: string | null;

  // This store's own shipping line (sellers ship separately), in the ORDER's
  // currency, and the same amount in the seller's settlement currency. The
  // physical Order.shippingFee is the sum over its sellerOrders. 0 on digital
  // sub-orders and on orders placed before per-store shipping existed.
  @Prop({ type: Number, default: 0 })
  shippingFee: number;

  @Prop({ type: Number, default: 0 })
  settlementShippingFee: number;

  // Dispatch time (working days, Sundays not counted) snapshotted at order creation: store value or the largest
  // per-product override. null/absent = legacy order (old 48 h rule) or a digital package.
  @Prop({ type: Number, default: null })
  dispatchDays: number | null;

  // Per-package cash on delivery (multi-seller COD orders): each package is collected and confirmed on its own.
  // Absent/false on every order placed before this existed - readers then fall back to the order-level isPaid.
  // codAmount = this package's items + its own shipping (what the rider collects), in the order's currency.
  @Prop({ type: Boolean, default: false })
  isPaid: boolean;

  @Prop({ type: Date, default: null })
  paidAt: Date | null;

  @Prop({ type: Number, default: 0 })
  codAmount: number;

  // Trust & Safety advance paid online on this package (order currency): the rider/courier collects the rest only.
  @Prop({ type: Number, default: 0 })
  advancePaid: number;

  // Free delivery offer (Karachi etc.): the delivery charge Edudeen waived on this package, in the order's currency
  // and in the seller's settlement currency. Edudeen credits the seller the settlement amount once it is delivered.
  @Prop({ type: Number, default: 0 })
  deliveryOfferWaived: number;

  @Prop({ type: Number, default: 0 })
  settlementDeliveryOfferWaived: number;

  @Prop({ type: Date, default: null })
  deliveryOfferCreditedAt: Date | null;

  @Prop({ type: [OrderItemSchema], required: true })
  items: OrderItem[];

  @Prop({ required: true, default: 0 })
  subtotal: number;

  // Sum of this store's items' campaignDiscountUSD where campaignSponsorType
  // is 'platform' — the amount FinanceService.recordSale credits back on top
  // of `subtotal` so a platform-sponsored discount never reduces this
  // seller's own payout (see FinanceService.recordSale's saleAmount param).
  @Prop({ type: Number, default: 0 })
  platformSponsoredDiscountUSD: number;

  // What this specific seller is actually credited, in THEIR OWN
  // Store.baseCurrency — independent of the buyer's checkout currency
  // (Order.currency above). Computed once at order-creation time
  // (OrdersService) from the parent Order's fxSnapshots and never
  // recomputed later; refunds/chargebacks reverse against this same
  // snapshotted figure. Null on orders created before this field existed
  // and on any sellerOrder whose settlement leg hasn't been computed yet.
  @Prop({ type: String, default: null })
  settlementCurrency: string | null;

  @Prop({ type: Number, default: null })
  settlementAmount: number | null;

  // True when this seller's charge was routed directly to their own
  // connected Stripe account (StripeConnectService) at payment time — see
  // PaymentTransaction.settledViaConnect. When true, OrdersService's
  // recordSale (fulfillment-triggered internal-ledger credit) is skipped
  // entirely for this sellerOrder: the money already reached the seller's
  // own bank account via Stripe's own payout schedule, so crediting the
  // internal ledger too would let them draw a SECOND, duplicate payout
  // through the platform's own payout-request flow.
  @Prop({ type: Boolean, default: false })
  settledViaConnect: boolean;

  @Prop({ type: String, default: null })
  stripeConnectedAccountId: string | null;

  // derived from items
  @Prop({
    enum: [
      'pending',
      'processing',
      'shipped',
      'delivered',
      'completed',
      'cancelled',
      'refunded',
    ],
    default: 'pending',
  })
  status: string;

  @Prop({ type: OrderTrackingSchema, default: null })
  tracking: OrderTracking | null;

  @Prop({ type: CourierShipmentSchema, default: null })
  shipment: CourierShipment | null;

  // How this package's delivery charge was worked out at checkout (null on older orders / flat zone fee).
  // `courier` is the courier it was priced for; booking is locked to it. source: live | slab | zone | self.
  @Prop({ type: Object, default: null })
  shippingCourier: { courier: string | null; service: string | null; etaDays: number | null; source: string } | null;

  @Prop({ type: [TrackingEventSchema], default: [] })
  trackingEvents: TrackingEvent[];

  @Prop({ type: Date, default: null })
  shippedAt: Date | null;

  // What Edudeen team members did on this package in manage-as-seller sessions (status changes, courier booking).
  // Internal: never sent to buyers/sellers (select: false); team KPI reports select it explicitly.
  @Prop({ type: [Object], default: [], select: false })
  staffActions: { action: string; staffId: string; at: Date }[];

  @Prop({ type: Date, default: null })
  deliveredAt: Date | null;

  // Buyer feedback on a delivered package. Record only: never moves money or changes the status.
  @Prop({ type: Date, default: null })
  buyerConfirmedAt: Date | null;

  @Prop({ type: Date, default: null })
  notReceivedAt: Date | null;

  @Prop({ type: String, default: null })
  notReceivedReason: string | null;

  // Set when the buyer later confirms receipt after having reported "not received".
  @Prop({ type: Date, default: null })
  notReceivedResolvedAt: Date | null;

  // Set when the package completed without the seller pressing "completed" (buyer confirmed, or auto after N days).
  @Prop({ type: Date, default: null })
  autoCompletedAt: Date | null;

  @Prop({ type: String, enum: ['buyer', 'auto', null], default: null })
  autoCompletedBy: 'buyer' | 'auto' | null;

  // Set once (atomically) when the seller got the "ship this now" reminder after the ship-by moment passed.
  @Prop({ type: Date, default: null })
  lateDispatchNotifiedAt: Date | null;

  // Pickup-point handover (pickup orders only). Record only: see orders/order-pickup.util.ts.
  // `codeEnc` = the buyer's 6-digit collection code, sealed (only the buyer and the Edudeen team ever see it).
  @Prop({ type: Object, default: null })
  pickupHandover: {
    readyAt: Date | null; deadlineAt: Date | null; codeEnc: string | null; codeTries: number;
    lockedUntil: Date | null; collectedAt: Date | null; expiredAt: Date | null; returnedAt: Date | null;
    readyBy: string | null; collectedBy: string | null;
  } | null;

  // Set once (atomically) when the seller asks the buyer for a review of this package.
  @Prop({ type: Date, default: null })
  reviewRequestedAt: Date | null;

  @Prop({ type: Date, default: null })
  cancelledAt: Date | null;

  @Prop({ type: String, enum: ['buyer', 'seller', 'admin', 'system', null], default: null })
  cancelledBy: 'buyer' | 'seller' | 'admin' | 'system' | null;

  @Prop({ type: String, default: null })
  cancelReason: string | null;

  // Delivery problems the Edudeen team recorded on this package (failed attempt, rescheduled, returned to sender).
  @Prop({ type: [Object], default: [] })
  deliveryIssues: { kind: 'failed_attempt' | 'rescheduled' | 'returned_to_sender'; reason: string | null; note: string | null; rescheduledFor: Date | null; by: string; at: Date }[];

  @Prop({ type: Number, default: 0 })
  deliveryAttempts: number;

  @Prop({
    type: String,
    enum: [
      'none',
      'partial_requested',
      'requested',
      'partial_approved',
      'approved',
      'rejected',
    ],
    default: 'none',
  })
  returnStatus!: string;
}

export const SellerOrderSchema = SchemaFactory.createForClass(SellerOrder);

@Schema({ _id: false })
export class OrderShippingAddress {
  @Prop({ type: String, required: true })
  recipientName: string;

  @Prop({ type: String, required: true })
  phoneNumber: string;

  @Prop({ type: String, required: true })
  addressLine1: string;

  @Prop({ type: String, default: null })
  addressLine2: string | null;

  @Prop({ type: String, required: true })
  city: string;

  @Prop({ type: String, required: true })
  state: string;

  @Prop({ type: String, required: true })
  zipCode: string;

  // ISO-3166 alpha-2 country of the buyer's address (Address.country), snapshotted at checkout. null on older
  // orders and on addresses saved without a country. Lets admin operations tell domestic from cross-border parcels.
  @Prop({ type: String, default: null })
  country: string | null;
}

export const OrderShippingAddressSchema =
  SchemaFactory.createForClass(OrderShippingAddress);

@Schema({ timestamps: true })
export class Order {
  @Prop({ type: String, required: true, unique: true })
  orderNumber: string;

  @Prop({ type: String, required: true })
  userId: string;

  @Prop({ type: String, required: true })
  checkoutId: string;

  // The currency the buyer was actually charged, copied verbatim from
  // Checkout.currency at order-creation time — permanent once set, never
  // recomputed. No schema-level default anymore (see Checkout.currency's
  // comment); existing historical orders keep whatever value they already
  // have, including the old implicit 'USD' default, forever.
  @Prop({ type: String })
  currency: string;

  // Copied verbatim from Checkout.fxSnapshots at order-creation time —
  // immutable. This is what lets a refund, a settlement recomputation, or
  // an audit reproduce exactly what happened without depending on today's
  // ExchangeRate table. Absent on orders created before this field existed.
  @Prop({ type: [FxSnapshotSchema], default: [] })
  fxSnapshots: FxSnapshot[];

  // har store ka hissa
  @Prop({ type: [SellerOrderSchema], required: true })
  sellerOrders: SellerOrder[];

  // digital-only order me null
  @Prop({ type: OrderShippingAddressSchema, default: null })
  shippingAddress: OrderShippingAddress | null;

  // Display-only snapshot of the shipping zone's delivery estimate (e.g. '2-3 days'); null for digital orders.
  @Prop({ type: String, default: null })
  shippingEstimate: string | null;

  // 'pickup' = the buyer collects from a pickup point; `shippingAddress` is then the POINT's address with the buyer's
  // name + phone, and `pickupPoint` is the snapshot taken at checkout. null / absent = home delivery (all older orders).
  @Prop({ type: String, enum: ['pickup'], default: null })
  deliveryType: 'pickup' | null;

  @Prop({ type: Object, default: null })
  pickupPoint: { id: string; name: string; address: string; city: string; province: string; phone: string; hours: string } | null;

  @Prop({ required: true, default: 0 })
  subtotal: number;

  // poore order ka single shipping (destination city rate)
  @Prop({ required: true, default: 0 })
  shippingFee: number;

  @Prop({ required: true, default: 0 })
  taxAmount: number;

  // Total subscriber-benefit savings across all items in this order —
  // powers seller analytics ("revenue from subscribers", "benefit usage").
  @Prop({ default: 0 })
  subscriberDiscountTotal: number;

  // Sum of each item's couponDiscountUSD (already applied per-item at
  // checkout time — see CheckoutService.distributeCouponDiscount), copied
  // through at order-creation time for receipt display and seller analytics.
  @Prop({ type: String, default: null })
  couponCode: string | null;

  @Prop({ default: 0 })
  couponDiscountTotal: number;

  // Same convention as couponCode/couponDiscountTotal above, but for a
  // GiftCard's balance applied at checkout — see Checkout.giftCardCode.
  @Prop({ type: String, default: null })
  giftCardCode: string | null;

  @Prop({ default: 0 })
  giftCardDiscountTotal: number;

  // Sum of every sellerOrder item's campaignDiscountUSD — see
  // Checkout.campaignDiscountTotalUSD for why there's no single order-level
  // campaignId (a multi-store order can carry a different campaign per store).
  @Prop({ default: 0 })
  campaignDiscountTotal: number;

  // Sum of every item's autoDiscountUSD — see Checkout.autoDiscountTotalUSD
  // for why there's no single order-level discount id (same multi-store
  // reasoning as campaignDiscountTotal above).
  @Prop({ default: 0 })
  autoDiscountTotal: number;

  // Sum of every sellerOrder's platformSponsoredDiscountUSD — how much of
  // campaignDiscountTotal above the platform is covering (vs. sellers
  // absorbing it themselves). 0 whenever no participating campaign on this
  // order is sponsorType: 'platform'.
  @Prop({ default: 0 })
  platformSponsoredDiscountTotal: number;

  // Edudeen Premium analytics: the buyer was an active Premium member when this order was placed, and the
  // seller-funded member-price discount given across it (0 when none).
  @Prop({ type: Boolean, default: false })
  isPremiumOrder: boolean;

  @Prop({ type: Number, default: 0 })
  premiumDiscountTotal: number;

  // Platform-funded part of the premium price across the order (already included in platformSponsoredDiscountTotal).
  @Prop({ type: Number, default: 0 })
  premiumPlatformDiscountTotal: number;

  // Copied from Checkout at placeOrder — which promotional banner (if any)
  // the buyer clicked through before this order, for promotion analytics'
  // conversions/revenue attribution. Same convention as couponCode above.
  // See Checkout.attributedBannerId/attributedStoreBannerId for why these are
  // never a PromotionRequest id directly.
  @Prop({ type: String, default: null })
  attributedBannerId: string | null;

  @Prop({ type: String, default: null })
  attributedStoreBannerId: string | null;

  // Gift options chosen at checkout (physical orders only).
  @Prop({ type: String, default: null })
  giftMessage: string | null;

  @Prop({ type: Boolean, default: false })
  giftWrap: boolean;

  // Optional "billed to" school / institute shown on the invoice (set by the buyer, display only).
  @Prop({ type: Object, default: null })
  billTo: { name: string; ntn: string; city: string } | null;

  @Prop({ required: true })
  totalAmount: number;

  @Prop({ enum: ['cash_on_delivery', 'stripe', 'manual_bank_transfer', 'jazzcash', 'easypaisa', 'free', 'wallet'], required: true })
  paymentType: string;

  // 'pending_verification' — manual bank-transfer order awaiting an admin to
  // review the buyer's uploaded proof (see manual-payments module). Never
  // set for stripe/COD orders.
  // 'partially_paid' - multi-seller COD where some packages were collected and others are still due.
  @Prop({ enum: ['unpaid', 'pending_verification', 'paid', 'partially_paid', 'failed', 'refunded'], default: 'unpaid' })
  paymentStatus: string;

  @Prop({ default: false })
  isPaid: boolean;

  // A buyer "availed" a free (list price 0) product. Kept as an order so library/downloads work, but
  // it is NOT shown to the seller as an order — they only see who claimed what (seller-free-claims).
  @Prop({ type: Boolean, default: false })
  isFreeClaim: boolean;

  // Placed through guest Cash-on-Delivery checkout (the buyer did not sign in). Worth a confirmation
  // call before dispatch, since the phone number was not verified.
  @Prop({ type: Boolean, default: false })
  isGuestOrder: boolean;

  @Prop({ type: Date, default: null })
  paidAt: Date | null;

  // overall derived status
  @Prop({
    enum: [
      'pending',
      'processing',
      'partially_shipped',
      'completed',
      'cancelled',
    ],
    default: 'pending',
  })
  orderStatus: string;

  @Prop({ default: false })
  hasReturnApproved!: boolean;

  // Copied from Checkout.attributionSource at order-creation time — see
  // that field's comment for why this can only ever be client-reported.
  // Absent on every order created before this field existed (never
  // backfilled — analytics must treat missing/'other' as "unknown", not zero).
  @Prop({
    type: String,
    enum: [
      'marketplace_search',
      'direct_link',
      'social_media',
      'email',
      'other',
    ],
    default: 'other',
  })
  attributionSource: string;

  // Admin hold: sellers see "On hold — don't ship" and can't move the order to shipped while it is set.
  @Prop({ type: Object, default: null })
  adminHold: { onHold: boolean; reason: string; sellerNote: string | null; heldBy: string; heldAt: Date; releasedBy?: string | null; releasedAt?: Date | null } | null;

  // Internal risk flags (never shown to the buyer or seller).
  @Prop({ type: [Object], default: [] })
  adminFlags: { kind: 'suspicious' | 'fraud' | 'cod_risk' | 'other'; note: string | null; by: string; at: Date }[];

  // Trust & Safety advance on a risky cash-on-delivery order (summary; the full record is trust_advances).
  @Prop({ type: Object, default: null })
  codAdvance: { advanceId: string; status: string; amount: number; currency: string; dueBy: Date; paidAt: Date | null } | null;

  // Free delivery offer on this order. choice 'advance' = 40% paid online first (status advance_due until paid),
  // 'online' = paid in full online. status: free | advance_due | charged (advance not paid -> fee put back).
  @Prop({ type: Object, default: null })
  deliveryOffer: {
    choice: 'advance' | 'online';
    waived: number;
    waivedPKR: number;
    status: 'free' | 'advance_due' | 'charged';
    city: string | null;
    at: Date;
  } | null;

  // Trust & Safety score taken when the COD order was placed (sellers see the level and reasons, never other stores).
  @Prop({ type: Object, default: null })
  trustRisk: { score: number; level: string; reasons: { code: string; points: number; text: string }[]; phoneVerified: boolean; assessedAt: Date } | null;

  // Phone confirmation attempts for cash-on-delivery orders.
  @Prop({ type: [Object], default: [] })
  codConfirmations: { outcome: 'confirmed' | 'no_answer' | 'refused' | 'wrong_number'; note: string | null; by: string; at: Date }[];

  @Prop({ default: false })
  isDelete: boolean;

  createdAt?: Date;
  updatedAt?: Date;
}

export const OrderSchema = SchemaFactory.createForClass(Order);

OrderSchema.index({ userId: 1 });
OrderSchema.index({ attributionSource: 1 });
OrderSchema.index({ checkoutId: 1 });
OrderSchema.index({ 'sellerOrders.sellerId': 1, 'sellerOrders.status': 1 });
OrderSchema.index({ 'sellerOrders.storeId': 1 });
// Courier webhooks and COD remittance matching look packages up by tracking number.
OrderSchema.index(
  { 'sellerOrders.shipment.trackingNumber': 1 },
  {
    partialFilterExpression: {
      'sellerOrders.shipment.trackingNumber': { $type: 'string' },
    },
  },
);
OrderSchema.index(
  { 'sellerOrders.tracking.trackingNumber': 1 },
  {
    partialFilterExpression: {
      'sellerOrders.tracking.trackingNumber': { $type: 'string' },
    },
  },
);
// Team performance: package steps done by Edudeen team members in manage-as-seller sessions, by time.
OrderSchema.index({ 'sellerOrders.staffActions.at': -1 });
// Dashboard to-ship / overdue counts and the Needs-action tab: bound the scan to a store's WAITING packages (elemMatch on both fields).
OrderSchema.index({ 'sellerOrders.storeId': 1, 'sellerOrders.status': 1 });
OrderSchema.index({ 'sellerOrders.items.status': 1 });
// Seller sidebar "returns pending" count ($match on returnStatus 'requested') used to scan the collection.
OrderSchema.index({ 'sellerOrders.items.returnStatus': 1 });
OrderSchema.index({ paymentStatus: 1 });
OrderSchema.index({ 'adminHold.onHold': 1 }, { partialFilterExpression: { 'adminHold.onHold': true } });
OrderSchema.index({ createdAt: -1 });
// perf: compound indexes for hot query paths (additive)
OrderSchema.index({ 'sellerOrders.storeId': 1, createdAt: -1 });
OrderSchema.index({ userId: 1, createdAt: -1 });
OrderSchema.index({ 'sellerOrders.sellerId': 1, createdAt: -1 });

// Live updates: whenever an order is created or changed - by ANY code path (checkout, webhook, seller, admin, cron) -
// tell exactly the people it concerns (the buyer, each store involved, admin). Topic names only, no data.
function tellOrderParties(docs: Array<{ userId?: unknown; sellerOrders?: Array<{ storeId?: unknown }> }>) {
  try {
    const rt = RealtimeService.instance;
    if (!rt || !docs.length) return;
    const users = new Set<string>();
    const stores = new Set<string>();
    for (const d of docs) {
      if (d?.userId) users.add(String(d.userId));
      for (const so of d?.sellerOrders ?? []) if (so?.storeId) stores.add(String(so.storeId));
    }
    rt.emitTo({ users: [...users], stores: [...stores] }, ['orders', 'finance', 'customers', 'analytics', 'returns', 'refunds']);
  } catch { /* never affects a write */ }
}
OrderSchema.post('save', function (doc) { tellOrderParties([doc as any]); });
OrderSchema.post('insertMany', function (docs: any) { tellOrderParties(Array.isArray(docs) ? docs : []); });
for (const op of ['updateOne', 'updateMany', 'findOneAndUpdate'] as const) {
  // Look up who is affected BEFORE the update (the update may change the very fields the filter matches on).
  OrderSchema.pre(op, async function () {
    try {
      (this as any)._rtDocs = await (this as any).model.find((this as any).getFilter()).select('userId sellerOrders.storeId').limit(100).lean();
    } catch { (this as any)._rtDocs = []; }
  });
  OrderSchema.post(op, function () { tellOrderParties((this as any)._rtDocs ?? []); });
}
