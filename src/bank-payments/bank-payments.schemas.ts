/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';

export const BANK_PAYMENT_STATUSES = ['awaiting_proof', 'pending_review', 'active', 'confirmed', 'rejected', 'reversed', 'expired', 'cancelled'] as const;

/**
 * A seller paying Edudeen by bank transfer for a platform plan or an AI credit pack.
 * awaiting_proof → (receipt matches) active → (team) confirmed | reversed
 *                → (receipt does not match / check off) pending_review → (team) confirmed | rejected
 */
@Schema({ timestamps: true, collection: 'platform_bank_payments' })
export class PlatformBankPayment {
  @Prop({ type: String, required: true, index: true }) storeId: string;
  @Prop({ type: String, required: true }) sellerId: string;
  @Prop({ type: String, enum: ['plan', 'addon'], required: true }) kind: string;
  @Prop({ type: String, default: null }) planId: string | null;
  @Prop({ type: String, default: null }) planName: string | null;
  @Prop({ type: String, enum: ['monthly', 'yearly', null], default: null }) billingInterval: string | null;
  @Prop({ type: Boolean, default: false }) renewal: boolean;
  @Prop({ type: String, default: null }) addonType: string | null;
  @Prop({ type: Number, default: 1 }) quantity: number;
  @Prop({ type: Number, required: true }) amountUSD: number;
  @Prop({ type: Number, required: true }) amountPKR: number;
  @Prop({ type: Number, required: true }) fxRateUsed: number;
  @Prop({ type: Date, required: true }) quoteExpiresAt: Date;
  @Prop({ type: String, enum: BANK_PAYMENT_STATUSES, default: 'awaiting_proof' }) status: string;

  @Prop({ type: String, default: null }) proofPublicId: string | null;
  @Prop({ type: String, default: null }) proofResourceType: string | null;
  @Prop({ type: String, default: null }) proofHash: string | null;
  @Prop({ type: String, default: null }) transactionReference: string | null;
  @Prop({ type: String, default: null }) referenceKey: string | null;
  @Prop({ type: Date, default: null }) submittedAt: Date | null;
  @Prop({ type: Object, default: null }) receiptCheck: Record<string, any> | null;
  /** Why it was not accepted automatically (shown to the team). */
  @Prop({ type: String, default: null }) holdReason: string | null;
  @Prop({ type: Boolean, default: false }) autoApproved: boolean;
  @Prop({ type: Date, default: null }) activatedAt: Date | null;

  @Prop({ type: String, default: null }) invoiceId: string | null;
  @Prop({ type: String, default: null }) addonPurchaseId: string | null;
  @Prop({ type: String, default: null }) reviewedBy: string | null;
  @Prop({ type: Date, default: null }) reviewedAt: Date | null;
  @Prop({ type: String, default: null }) rejectionReason: string | null;
  @Prop({ type: Number, default: 0 }) reuploadCount: number;
}
export const PlatformBankPaymentSchema = SchemaFactory.createForClass(PlatformBankPayment);
PlatformBankPaymentSchema.index({ status: 1, createdAt: 1 });
PlatformBankPaymentSchema.index({ proofHash: 1 }, { sparse: true });
PlatformBankPaymentSchema.index({ referenceKey: 1 }, { sparse: true });
