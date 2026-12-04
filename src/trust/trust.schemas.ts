/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Schema as MSchema } from 'mongoose';

/** Trust & Safety settings: one document, key "default" (fields filled from DEFAULT_TRUST_SETTINGS). */
@Schema({ timestamps: true, collection: 'trust_settings', minimize: false })
export class TrustSettingsDoc {
  @Prop({ type: String, required: true, unique: true }) key: string;
  @Prop({ type: MSchema.Types.Mixed, default: null }) value: any;
  @Prop({ type: String, default: null }) updatedBy: string | null;
}
export type TrustSettingsDocDocument = HydratedDocument<TrustSettingsDoc>;
export const TrustSettingsDocSchema = SchemaFactory.createForClass(TrustSettingsDoc);

/** A phone, email or address that may not use cash on delivery. */
@Schema({ timestamps: true, collection: 'trust_blocklist' })
export class TrustBlock {
  @Prop({ type: String, enum: ['phone', 'email', 'address'], required: true }) kind: string;
  /** Canonical form (blockKey). */
  @Prop({ type: String, required: true }) key: string;
  /** As typed, for people to read. */
  @Prop({ type: String, default: '' }) display: string;
  @Prop({ type: String, default: '' }) reason: string;
  @Prop({ type: String, default: null }) addedBy: string | null;
  @Prop({ type: String, default: null }) addedByName: string | null;
}
export type TrustBlockDocument = HydratedDocument<TrustBlock>;
export const TrustBlockSchema = SchemaFactory.createForClass(TrustBlock);
TrustBlockSchema.index({ kind: 1, key: 1 }, { unique: true });

/** Staff decisions about one buyer account: always trusted, or blocked from cash on delivery. Auto blocks land here too. */
@Schema({ timestamps: true, collection: 'trust_buyers' })
export class TrustBuyer {
  @Prop({ type: String, required: true, unique: true }) userId: string;
  @Prop({ type: String, enum: ['none', 'trusted', 'blocked'], default: 'none' }) status: string;
  @Prop({ type: String, default: '' }) reason: string;
  @Prop({ type: Boolean, default: false }) auto: boolean;
  @Prop({ type: String, default: null }) by: string | null;
  @Prop({ type: String, default: null }) byName: string | null;
  @Prop({ type: Date, default: null }) at: Date | null;
}
export type TrustBuyerDocument = HydratedDocument<TrustBuyer>;
export const TrustBuyerSchema = SchemaFactory.createForClass(TrustBuyer);

/** One failed, refused or returned cash-on-delivery parcel (counted once per package). */
@Schema({ timestamps: true, collection: 'trust_incidents' })
export class TrustIncident {
  /** orderId:sellerOrderId, so a package counts once however many updates arrive. */
  @Prop({ type: String, required: true, unique: true }) key: string;
  @Prop({ type: String, required: true }) userId: string;
  @Prop({ type: String, default: null }) phone: string | null;
  @Prop({ type: String, required: true }) orderId: string;
  @Prop({ type: String, default: null }) orderNumber: string | null;
  @Prop({ type: String, default: null }) storeId: string | null;
  @Prop({ type: String, default: null }) city: string | null;
  @Prop({ type: String, enum: ['refused', 'failed', 'returned'], required: true }) kind: string;
  @Prop({ type: String, default: '' }) source: string;
  @Prop({ type: String, default: '' }) note: string;
  @Prop({ type: Number, default: 0 }) amountPKR: number;
  @Prop({ type: Date, default: () => new Date() }) at: Date;
}
export type TrustIncidentDocument = HydratedDocument<TrustIncident>;
export const TrustIncidentSchema = SchemaFactory.createForClass(TrustIncident);
TrustIncidentSchema.index({ userId: 1 });
TrustIncidentSchema.index({ phone: 1 });
TrustIncidentSchema.index({ at: -1 });

/** Phone code for one checkout: proves the buyer holds the delivery phone before a risky COD order. */
@Schema({ timestamps: true, collection: 'trust_cod_otps' })
export class TrustCodOtp {
  @Prop({ type: String, required: true, unique: true }) checkoutId: string;
  @Prop({ type: String, required: true }) userId: string;
  @Prop({ type: String, required: true }) phone: string;
  @Prop({ type: String, default: null }) codeHash: string | null;
  @Prop({ type: Date, default: null }) expiresAt: Date | null;
  @Prop({ type: Number, default: 0 }) attempts: number;
  @Prop({ type: Number, default: 0 }) sends: number;
  @Prop({ type: Date, default: null }) lastSentAt: Date | null;
  @Prop({ type: Date, default: null }) verifiedAt: Date | null;
  @Prop({ type: Date, default: () => new Date(Date.now() + 2 * 86400000), expires: 0 }) expireAt: Date;
}
export type TrustCodOtpDocument = HydratedDocument<TrustCodOtp>;
export const TrustCodOtpSchema = SchemaFactory.createForClass(TrustCodOtp);
TrustCodOtpSchema.index({ userId: 1, phone: 1, verifiedAt: -1 });

/** Something for the team to look at: a held COD order or a flagged payout. */
@Schema({ timestamps: true, collection: 'trust_cases' })
export class TrustCase {
  @Prop({ type: String, enum: ['order', 'payout'], required: true }) kind: string;
  @Prop({ type: String, default: null }) orderId: string | null;
  @Prop({ type: String, default: null }) orderNumber: string | null;
  @Prop({ type: String, default: null }) payoutId: string | null;
  @Prop({ type: String, default: null }) userId: string | null;
  @Prop({ type: [String], default: [] }) storeIds: string[];
  @Prop({ type: String, default: null }) storeName: string | null;
  @Prop({ type: String, default: null }) buyerName: string | null;
  @Prop({ type: String, default: null }) phone: string | null;
  @Prop({ type: String, default: null }) city: string | null;
  @Prop({ type: Number, default: 0 }) amount: number;
  @Prop({ type: String, default: 'PKR' }) currency: string;
  @Prop({ type: Number, default: 0 }) amountPKR: number;
  @Prop({ type: String, default: 'high' }) level: string;
  @Prop({ type: Number, default: 0 }) score: number;
  @Prop({ type: [Object], default: [] }) reasons: { code: string; points: number; text: string }[];
  @Prop({ type: String, enum: ['open', 'approved', 'rejected'], default: 'open' }) status: string;
  @Prop({ type: [Object], default: [] }) notes: { by: string; byName: string; text: string; outcome: string | null; at: Date }[];
  @Prop({ type: String, default: null }) decidedBy: string | null;
  @Prop({ type: String, default: null }) decidedByName: string | null;
  @Prop({ type: Date, default: null }) decidedAt: Date | null;
  @Prop({ type: String, default: '' }) decisionNote: string;
  @Prop({ type: Date, default: null }) remindedAt: Date | null;
  /** 'advance' = the order is waiting for the buyer's advance payment (closes by itself when paid). */
  @Prop({ type: String, default: null }) waitingFor: string | null;
  createdAt?: Date;
}
export type TrustCaseDocument = HydratedDocument<TrustCase>;
export const TrustCaseSchema = SchemaFactory.createForClass(TrustCase);
TrustCaseSchema.index({ status: 1, kind: 1, createdAt: -1 });
TrustCaseSchema.index({ orderId: 1 });
TrustCaseSchema.index({ payoutId: 1 });

/**
 * Advance payment on a risky cash-on-delivery order: paid online before the order is released, the rest in cash.
 * Not a PaymentTransaction on purpose: refunds, disputes and order placement never act on it.
 */
@Schema({ timestamps: true, collection: 'trust_advances' })
export class TrustAdvance {
  @Prop({ type: String, required: true, unique: true }) orderId: string;
  @Prop({ type: String, default: null }) orderNumber: string | null;
  @Prop({ type: String, required: true }) userId: string;
  @Prop({ type: String, default: 'PKR' }) currency: string;
  @Prop({ type: Number, required: true }) amount: number;
  @Prop({ type: Number, default: 0 }) amountPKR: number;
  @Prop({ type: Number, default: 0 }) orderTotal: number;
  /** Per package: share of the advance, who collects the cash, and what happened to the share. */
  @Prop({ type: [Object], default: [] })
  packages: { sellerOrderId: string; storeId: string; sellerId: string; amount: number; codCollector: string | null; outcome: null | 'applied' | 'refunded' | 'refund_due' | 'kept'; outcomeAt: Date | null }[];
  @Prop({ type: String, enum: ['requested', 'proof_submitted', 'paid', 'waived', 'expired', 'cancelled'], default: 'requested' }) status: string;
  @Prop({ type: Date, required: true }) dueBy: Date;
  @Prop({ type: String, default: null }) method: string | null;
  @Prop({ type: String, default: null }) stripeSessionId: string | null;
  @Prop({ type: String, default: null }) stripePaymentIntentId: string | null;
  @Prop({ type: String, default: null }) providerTxnRef: string | null;
  @Prop({ type: String, default: null }) providerRef: string | null;
  @Prop({ type: Object, default: null }) proof: { file: string; reference: string; submittedAt: Date; rejectReason?: string | null } | null;
  @Prop({ type: Date, default: null }) paidAt: Date | null;
  @Prop({ type: String, default: null }) confirmedBy: string | null;
  @Prop({ type: [Object], default: [] }) history: { at: Date; by: string; text: string }[];
  @Prop({ type: Boolean, default: false }) reminded: boolean;
  /** Why it was asked: 'risk' (Trust & Safety: unpaid = cancelled) or 'delivery_offer' (free delivery: unpaid = delivery charged). */
  @Prop({ type: String, enum: ['risk', 'delivery_offer'], default: 'risk' }) purpose: string;
  createdAt?: Date;
}
export type TrustAdvanceDocument = HydratedDocument<TrustAdvance>;
export const TrustAdvanceSchema = SchemaFactory.createForClass(TrustAdvance);
TrustAdvanceSchema.index({ status: 1, dueBy: 1 });
TrustAdvanceSchema.index({ providerTxnRef: 1 }, { sparse: true });
TrustAdvanceSchema.index({ 'packages.outcome': 1 });
