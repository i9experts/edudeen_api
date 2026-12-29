import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';

export type RefundRequestDocument = HydratedDocument<RefundRequest>;

// A refund request always targets exactly ONE order's ONE sellerOrder's
// specific item(s) — never a proportional share of an entire (possibly
// multi-seller) order. This is the direct fix for the multi-seller-cart
// refund-attribution bug: refunding Seller A's item can never touch Seller
// B's wallet, because this schema simply has no path to do so — the
// service resolves and debits exactly `sellerOrderId`'s own store/seller.
@Schema({ timestamps: true })
export class RefundRequest {
  @Prop({ type: String, required: true, index: true })
  orderId: string;

  @Prop({ type: String, required: true })
  sellerOrderId: string;

  // Denormalized from sellerOrder.storeId at creation time, purely so the
  // seller-scoped list endpoint can query directly by store without a join
  // back through Order/SellerOrder for every request.
  @Prop({ type: String, required: true, index: true })
  storeId: string;

  @Prop({ type: [String], required: true })
  itemIds: string[];

  @Prop({ type: String, required: true })
  requestedBy: string;

  @Prop({ type: String, enum: ['user', 'seller', 'admin'], required: true })
  requestedByRole: 'user' | 'seller' | 'admin';

  @Prop({ type: String, required: true })
  reason: string;

  // Optional evidence added later; old requests simply have none of these.
  @Prop({ type: String, default: null })
  reasonCode: string | null;

  @Prop({ type: String, default: null })
  note: string | null;

  @Prop({ type: [String], default: [] })
  evidenceImages: string[];

  @Prop({
    type: String,
    enum: ['pending', 'approved', 'rejected'],
    default: 'pending',
    index: true,
  })
  status: 'pending' | 'approved' | 'rejected';

  // Populated only at approval time — computed once, from the stored
  // Order's own OrderItem.totalPrice values and the Order's own frozen
  // fxSnapshots, never recomputed against today's rate.
  @Prop({ type: Number, default: null })
  buyerRefundAmount: number | null;

  @Prop({ type: String, default: null })
  buyerRefundCurrency: string | null;

  // What the seller's OWN wallet is actually debited — in their own
  // settlement currency, which can differ from buyerRefundCurrency.
  @Prop({ type: Number, default: null })
  sellerDebitAmount: number | null;

  @Prop({ type: String, default: null })
  sellerDebitCurrency: string | null;

  @Prop({ type: String, default: null })
  stripeRefundId: string | null;

  // Admin refunds: units per line (absent = whole remaining line), whether returned physical units go back to stock,
  // and how a cash / bank-transfer buyer was paid back (no money API for those).
  @Prop({ type: [Object], default: undefined })
  quantities?: { itemId: string; quantity: number }[];

  @Prop({ type: Boolean, default: true })
  restock: boolean;

  @Prop({ type: Object, default: null })
  manualRefund: { method: string; reference: string | null } | null;

  @Prop({ type: String, default: null })
  reviewedBy: string | null;

  @Prop({ type: Date, default: null })
  reviewedAt: Date | null;

  @Prop({ type: String, default: null })
  resolutionNotes: string | null;

  /** Downloaded file the buyer reported as broken: only the Edudeen admin may approve or reject. */
  @Prop({ type: Boolean, default: false })
  fileProblem: boolean;

  // Tracking-only steps after approval (item_received, replacement_sent). Never moves money.
  @Prop({ type: String, enum: ['item_received', 'replacement_sent', null], default: null })
  followUp: 'item_received' | 'replacement_sent' | null;

  @Prop({ type: String, default: null })
  followUpNote: string | null;

  // The buyer's return parcel once they sent it back (record only).
  @Prop({ type: Object, default: null })
  returnShipment?: { carrier: string; trackingNumber: string; note: string | null; sentAt: Date } | null;

  // Status trail [{status, at, by, byRole, note}]; old requests have none (the drawer rebuilds it).
  @Prop({ type: [Object], default: undefined })
  history?: Record<string, any>[];

  @Prop({ default: false })
  isDelete: boolean;

  createdAt?: Date;
  updatedAt?: Date;
}

export const RefundRequestSchema = SchemaFactory.createForClass(RefundRequest);

RefundRequestSchema.index({ sellerOrderId: 1 });
RefundRequestSchema.index({ status: 1, createdAt: -1 });
