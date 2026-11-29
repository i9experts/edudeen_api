import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import {
  PICKUP_PAYMENT_KINDS,
  PICKUP_PAYMENT_METHODS,
  SETTLEMENT_METHODS,
  SETTLEMENT_STATUSES,
  type PickupPaymentKind,
  type PickupPaymentMethod,
  type SettlementMethod,
  type SettlementStatus,
} from '../pickup-settlement.util';

@Schema({ _id: false })
export class SettlementEvent {
  @Prop({ type: String, required: true }) action: string;
  @Prop({ type: Date, default: () => new Date() }) at: Date;
  @Prop({ type: String, default: null }) actorId: string | null;
  @Prop({ type: String, default: null }) note: string | null;
}
export const SettlementEventSchema =
  SchemaFactory.createForClass(SettlementEvent);

@Schema({ _id: false })
export class SettlementPaymentRef {
  @Prop({ type: String, required: true }) paymentId: string;
  /** Positive = paid to the seller; negative = recovered from the seller. */
  @Prop({ type: Number, required: true }) amount: number;
  @Prop({ type: Date, default: () => new Date() }) at: Date;
}
export const SettlementPaymentRefSchema =
  SchemaFactory.createForClass(SettlementPaymentRef);

/**
 * How the seller is paid for one package Edudeen picks up (one row per dispatch job). `share` is the estimate at
 * assignment; `finalShare` the seller's actual net once the sale was credited (FinanceService fills it in the same
 * transaction that takes the package out of the wallet — `offsetApplied`).
 */
@Schema({ timestamps: true, collection: 'pickup_settlements' })
export class PickupSettlement {
  @Prop({ type: String, required: true, unique: true }) jobId: string;
  @Prop({ type: String, required: true }) orderId: string;
  @Prop({ type: String, required: true }) sellerOrderId: string;
  @Prop({ type: String, default: null }) orderNumber: string | null;
  @Prop({ type: String, required: true, index: true }) storeId: string;
  @Prop({ type: String, required: true }) sellerId: string;
  @Prop({ type: String, enum: SETTLEMENT_METHODS, required: true })
  method: SettlementMethod;
  @Prop({
    type: String,
    enum: SETTLEMENT_STATUSES,
    default: 'planned',
    index: true,
  })
  status: SettlementStatus;
  @Prop({ type: String, required: true }) currency: string;
  /** Breakdown at assignment (settlement currency). */
  @Prop({ type: Number, default: 0 }) itemsTotal: number;
  @Prop({ type: Number, default: 0 }) commission: number;
  @Prop({ type: Number, default: 0 }) processingFee: number;
  @Prop({ type: Number, default: 0 }) commissionRate: number;
  @Prop({ type: String, default: null }) commissionSource: string | null;
  @Prop({ type: Number, default: 0 }) share: number;
  @Prop({ type: Number, default: null }) finalShare: number | null;
  @Prop({ type: Number, default: 0 }) paidAmount: number;
  @Prop({ type: [SettlementPaymentRefSchema], default: [] })
  payments: SettlementPaymentRef[];
  @Prop({ type: Date, default: null }) pickedUpAt: Date | null;
  @Prop({ type: Date, default: null }) dueAt: Date | null;
  @Prop({ type: Object, default: null }) creditOverride: {
    by: string;
    reason: string;
    at: Date;
    overBy: number;
  } | null;
  /** The package's wallet credit was neutralised (once). */
  @Prop({ type: Boolean, default: false }) offsetApplied: boolean;
  @Prop({ type: Number, default: null }) offsetAmount: number | null;
  @Prop({ type: Date, default: null }) offsetAt: Date | null;
  @Prop({ type: String, default: null }) offsetTxId: string | null;
  @Prop({ type: [SettlementEventSchema], default: [] })
  history: SettlementEvent[];
  @Prop({ type: String, default: null }) createdBy: string | null;
  createdAt?: Date;
  updatedAt?: Date;
}
export const PickupSettlementSchema =
  SchemaFactory.createForClass(PickupSettlement);
PickupSettlementSchema.index({ storeId: 1, orderId: 1 });
PickupSettlementSchema.index({ storeId: 1, currency: 1, status: 1, dueAt: 1 });

/** A payment to (or recovery from) a seller for picked-up goods. */
@Schema({ timestamps: true, collection: 'pickup_settlement_payments' })
export class PickupPayment {
  @Prop({ type: String, required: true, index: true }) storeId: string;
  @Prop({ type: String, required: true }) sellerId: string;
  @Prop({ type: String, enum: PICKUP_PAYMENT_KINDS, required: true })
  kind: PickupPaymentKind;
  @Prop({ type: String, enum: PICKUP_PAYMENT_METHODS, required: true })
  method: PickupPaymentMethod;
  @Prop({ type: Number, required: true }) amount: number;
  @Prop({ type: String, required: true }) currency: string;
  @Prop({
    type: String,
    enum: ['pending', 'posted', 'rejected'],
    default: 'pending',
    index: true,
  })
  status: 'pending' | 'posted' | 'rejected';
  /** at_pickup / recovery: the one package. credit_payment: filled oldest-first when posted. */
  @Prop({ type: String, default: null }) settlementId: string | null;
  @Prop({ type: [Object], default: [] }) allocations: {
    settlementId: string;
    amount: number;
  }[];
  @Prop({ type: String, default: null }) account: string | null;
  @Prop({ type: String, default: null }) reference: string | null;
  @Prop({ type: String, default: null }) note: string | null;
  @Prop({ type: String, default: null }) riderId: string | null;
  @Prop({ type: String, default: null }) jobId: string | null;
  @Prop({ type: String, default: null }) walletEntryId: string | null;
  @Prop({ type: String, default: null }) walletTxId: string | null;
  @Prop({ type: String, default: null }) journalId: string | null;
  @Prop({ type: String, default: null }) postingError: string | null;
  /** Idempotency for automatic payments (e.g. cash_rider:<jobId>). */
  @Prop({ type: String, default: null }) key: string | null;
  @Prop({ type: String, default: null }) preparedBy: string | null;
  @Prop({ type: String, default: null }) approvedBy: string | null;
  @Prop({ type: Date, default: null }) approvedAt: Date | null;
  @Prop({ type: String, default: null }) rejectReason: string | null;
  createdAt?: Date;
  updatedAt?: Date;
}
export const PickupPaymentSchema = SchemaFactory.createForClass(PickupPayment);
PickupPaymentSchema.index(
  { key: 1 },
  { unique: true, partialFilterExpression: { key: { $type: 'string' } } },
);
PickupPaymentSchema.index({ storeId: 1, createdAt: -1 });

/** Per-store pickup payment terms (kept out of the Store document). */
@Schema({ timestamps: true, collection: 'pickup_credit_terms' })
export class PickupCreditTerms {
  @Prop({ type: String, required: true, unique: true }) storeId: string;
  @Prop({ type: String, enum: SETTLEMENT_METHODS, default: 'wallet' })
  defaultMethod: SettlementMethod;
  /** Maximum Edudeen may owe this seller for picked-up goods (store settlement currency). null = no limit set. */
  @Prop({ type: Number, default: null }) creditLimit: number | null;
  @Prop({ type: Number, default: 15 }) termsDays: number;
  @Prop({ type: String, default: null }) updatedBy: string | null;
  @Prop({ type: [SettlementEventSchema], default: [] })
  history: SettlementEvent[];
}
export const PickupCreditTermsSchema =
  SchemaFactory.createForClass(PickupCreditTerms);
