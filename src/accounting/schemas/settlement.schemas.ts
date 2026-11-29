/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';

// ── Stripe balance transactions (platform account), mirrored read-only ──────────
/**
 * One row per Stripe balance transaction (`txn_…`) of the PLATFORM account, copied by the settlement sync. The
 * row records how the posting rules classified it and which journal (if any) it produced, so the reconciliation
 * screen can list what was posted, skipped (already in the books via another source) or left for review.
 */
@Schema({ timestamps: true, collection: 'acct_stripe_btx' })
export class StripeBalanceTxn {
  @Prop({ type: String, required: true, unique: true }) btxId: string;
  @Prop({ type: String, required: true }) type: string;
  @Prop({ type: String, default: null }) reportingCategory: string | null;
  /** Major units in `currency` (the Stripe balance currency), signed like Stripe: + into the balance, - out. */
  @Prop({ type: Number, required: true }) amount: number;
  @Prop({ type: Number, default: 0 }) fee: number;
  @Prop({ type: Number, default: 0 }) net: number;
  @Prop({ type: String, required: true }) currency: string;
  @Prop({ type: Date, required: true }) created: Date;
  @Prop({ type: Date, default: null }) availableOn: Date | null;
  @Prop({ type: String, default: null }) description: string | null;
  @Prop({ type: String, default: null }) sourceId: string | null;
  @Prop({ type: String, default: null }) chargeId: string | null;
  @Prop({ type: String, default: null }) paymentIntentId: string | null;
  /** What the money was for: marketplace, plan_invoice, addon, connect, promotion, gift_card, unmatched, payout, fee, other. */
  @Prop({ type: String, default: null }) classification: string | null;
  @Prop({ type: String, default: null }) connectDestination: string | null;
  /** Destination charges: the gross charge and the platform's application fee (major units). */
  @Prop({ type: Number, default: null }) chargeAmount: number | null;
  @Prop({ type: Number, default: null }) applicationFee: number | null;
  @Prop({ type: String, enum: ['posted', 'skipped', 'error', 'pending'], default: 'pending' }) status: 'posted' | 'skipped' | 'error' | 'pending';
  @Prop({ type: String, default: null }) reason: string | null;
  @Prop({ type: String, default: null }) journalId: string | null;
  @Prop({ type: Number, default: 0 }) attempts: number;
}
export const StripeBalanceTxnSchema = SchemaFactory.createForClass(StripeBalanceTxn);
StripeBalanceTxnSchema.index({ created: -1 });
StripeBalanceTxnSchema.index({ status: 1, created: -1 });
StripeBalanceTxnSchema.index({ chargeId: 1 });

// ── COD remittances (courier statements) ─────────────────────────────────────────
export const COD_COURIERS = ['tcs', 'leopards', 'postex', 'other'] as const;
export type CodCourier = (typeof COD_COURIERS)[number];
export const COD_LINE_STATUSES = ['matched', 'short', 'over', 'unknown', 'duplicate'] as const;
export type CodLineStatus = (typeof COD_LINE_STATUSES)[number];

@Schema({ _id: false })
export class CodRemittanceLine {
  @Prop({ type: String, required: true }) trackingNumber: string;
  @Prop({ type: String, default: null }) orderId: string | null;
  @Prop({ type: String, default: null }) orderNumber: string | null;
  @Prop({ type: String, default: null }) sellerOrderId: string | null;
  @Prop({ type: String, default: null }) storeId: string | null;
  @Prop({ type: String, default: null }) customerId: string | null;
  @Prop({ type: String, default: null }) customerName: string | null;
  /** What the rider should have collected (booked COD amount, in PKR). null when the parcel is not ours. */
  @Prop({ type: Number, default: null }) codExpected: number | null;
  @Prop({ type: Number, default: 0 }) codCollected: number;
  /** Courier deductions on this parcel (delivery / COD fee), PKR. */
  @Prop({ type: Number, default: 0 }) charges: number;
  @Prop({ type: String, enum: COD_LINE_STATUSES, default: 'unknown' }) status: CodLineStatus;
  @Prop({ type: String, default: null }) note: string | null;
  /** Another approved remittance already holds this parcel. */
  @Prop({ type: String, default: null }) duplicateOf: string | null;
}
export const CodRemittanceLineSchema = SchemaFactory.createForClass(CodRemittanceLine);

/**
 * A courier's cash-on-delivery statement: the parcels it collected for Edudeen, what it deducted, and what reached
 * the bank. Prepared (imported/edited) by finance, approved by someone else; approval posts one journal that clears
 * COD receivable from couriers (1110) and claims every matched parcel in `acct_cod_items` so it can't be remitted twice.
 */
@Schema({ timestamps: true, collection: 'acct_cod_remittances' })
export class CodRemittance {
  @Prop({ type: String, enum: COD_COURIERS, required: true }) courier: CodCourier;
  @Prop({ type: String, default: null }) statementRef: string | null;
  @Prop({ type: Date, required: true }) remittanceDate: Date;
  /** COA code of the bank / cash account the net was paid into. */
  @Prop({ type: String, required: true }) bankAccount: string;
  @Prop({ type: [CodRemittanceLineSchema], default: [] }) lines: CodRemittanceLine[];
  /** Header totals (PKR). gross/charges are the sums of the lines; otherDeductions and netReceived are entered. */
  @Prop({ type: Number, default: 0 }) grossCollected: number;
  @Prop({ type: Number, default: 0 }) courierCharges: number;
  @Prop({ type: Number, default: 0 }) otherDeductions: number;
  /** COA code the other deductions are booked to (default Miscellaneous expenses 6900). */
  @Prop({ type: String, default: '6900' }) otherDeductionsAccount: string;
  @Prop({ type: Number, default: 0 }) netReceived: number;
  @Prop({ type: String, default: null }) notes: string | null;
  @Prop({ type: String, default: null }) fileName: string | null;
  /** Column names used for the uploaded statement (kept so the next upload from this courier can reuse them). */
  @Prop({ type: Object, default: null }) mapping: { tracking: string; cod: string; charges?: string | null } | null;
  @Prop({ type: String, enum: ['draft', 'submitted', 'approved', 'void'], default: 'draft' }) status: 'draft' | 'submitted' | 'approved' | 'void';
  @Prop({ type: String, default: null }) preparedBy: string | null;
  @Prop({ type: String, default: null }) submittedBy: string | null;
  @Prop({ type: Date, default: null }) submittedAt: Date | null;
  @Prop({ type: String, default: null }) approvedBy: string | null;
  @Prop({ type: Date, default: null }) approvedAt: Date | null;
  @Prop({ type: String, default: null }) rejectReason: string | null;
  @Prop({ type: [String], default: [] }) journalIds: string[];
}
export const CodRemittanceSchema = SchemaFactory.createForClass(CodRemittance);
CodRemittanceSchema.index({ status: 1, remittanceDate: -1 });
CodRemittanceSchema.index({ 'lines.trackingNumber': 1 });

/** Claims a parcel for exactly one approved remittance (unique on the normalised tracking number). */
@Schema({ timestamps: true, collection: 'acct_cod_items' })
export class CodRemittanceItem {
  @Prop({ type: String, required: true, unique: true }) trackingNumber: string;
  @Prop({ type: String, required: true }) remittanceId: string;
  @Prop({ type: String, default: null }) orderId: string | null;
  @Prop({ type: String, default: null }) sellerOrderId: string | null;
  @Prop({ type: String, required: true }) courier: string;
  @Prop({ type: Number, default: 0 }) codCollected: number;
  @Prop({ type: Date, required: true }) remittanceDate: Date;
}
export const CodRemittanceItemSchema = SchemaFactory.createForClass(CodRemittanceItem);
CodRemittanceItemSchema.index({ sellerOrderId: 1 });

// ── Courier invoices (prepaid parcels Edudeen booked) ───────────────────────────────
export const INVOICE_LINE_STATUSES = ['matched', 'unknown', 'duplicate'] as const;
export type InvoiceLineStatus = (typeof INVOICE_LINE_STATUSES)[number];

@Schema({ _id: false })
export class CourierInvoiceLine {
  @Prop({ type: String, required: true }) trackingNumber: string;
  @Prop({ type: String, default: null }) orderId: string | null;
  @Prop({ type: String, default: null }) orderNumber: string | null;
  @Prop({ type: String, default: null }) sellerOrderId: string | null;
  @Prop({ type: String, default: null }) storeId: string | null;
  /** Edudeen keeps the buyer's shipping on this parcel (platform fulfilment / Edudeen's COD courier). */
  @Prop({ type: Boolean, default: false }) platformShipping: boolean;
  /** What the courier charged for this parcel, PKR (negative = credit note line). */
  @Prop({ type: Number, default: 0 }) charge: number;
  @Prop({ type: String, enum: INVOICE_LINE_STATUSES, default: 'unknown' }) status: InvoiceLineStatus;
  @Prop({ type: String, default: null }) note: string | null;
  @Prop({ type: String, default: null }) duplicateOf: string | null;
}
export const CourierInvoiceLineSchema = SchemaFactory.createForClass(CourierInvoiceLine);

@Schema({ _id: false })
export class CourierInvoicePayment {
  @Prop({ type: Date, required: true }) date: Date;
  @Prop({ type: Number, required: true }) amount: number;
  @Prop({ type: String, required: true }) bankAccount: string;
  @Prop({ type: String, default: null }) reference: string | null;
  @Prop({ type: String, default: null }) preparedBy: string | null;
}
export const CourierInvoicePaymentSchema = SchemaFactory.createForClass(CourierInvoicePayment);

/**
 * A courier's invoice for prepaid parcels Edudeen booked (shipping it pays the courier for). Prepared by finance,
 * approved by someone else: approval posts Dr Courier & shipping expense / Cr Courier payables (2110) and claims every
 * parcel in `acct_courier_invoice_items` so a parcel is never charged twice. Paying it is a second prepare → approve
 * step (Dr 2110 / Cr bank). COD parcels' charges come from COD remittances instead.
 */
@Schema({ timestamps: true, collection: 'acct_courier_invoices' })
export class CourierInvoice {
  @Prop({ type: String, enum: COD_COURIERS, required: true }) courier: CodCourier;
  @Prop({ type: String, default: null }) invoiceRef: string | null;
  @Prop({ type: Date, required: true }) invoiceDate: Date;
  @Prop({ type: Date, default: null }) dueDate: Date | null;
  @Prop({ type: [CourierInvoiceLineSchema], default: [] }) lines: CourierInvoiceLine[];
  /** PKR. parcelsTotal = sum of counted lines; otherCharges and invoiceTotal are entered from the invoice. */
  @Prop({ type: Number, default: 0 }) parcelsTotal: number;
  @Prop({ type: Number, default: 0 }) otherCharges: number;
  @Prop({ type: String, default: '5010' }) otherChargesAccount: string;
  @Prop({ type: Number, default: 0 }) invoiceTotal: number;
  @Prop({ type: String, default: null }) notes: string | null;
  @Prop({ type: String, default: null }) fileName: string | null;
  @Prop({ type: Object, default: null }) mapping: { tracking: string; charge: string } | null;
  @Prop({ type: String, enum: ['draft', 'submitted', 'approved', 'void'], default: 'draft' }) status: 'draft' | 'submitted' | 'approved' | 'void';
  @Prop({ type: String, default: null }) preparedBy: string | null;
  @Prop({ type: String, default: null }) submittedBy: string | null;
  @Prop({ type: Date, default: null }) submittedAt: Date | null;
  @Prop({ type: String, default: null }) approvedBy: string | null;
  @Prop({ type: Date, default: null }) approvedAt: Date | null;
  @Prop({ type: String, default: null }) rejectReason: string | null;
  /** Payment: recorded by a preparer (pending), approved by someone else (posted). */
  @Prop({ type: String, enum: ['unpaid', 'pending', 'paid'], default: 'unpaid' }) paymentStatus: 'unpaid' | 'pending' | 'paid';
  @Prop({ type: CourierInvoicePaymentSchema, default: null }) pendingPayment: CourierInvoicePayment | null;
  @Prop({ type: [CourierInvoicePaymentSchema], default: [] }) payments: CourierInvoicePayment[];
  @Prop({ type: [String], default: [] }) journalIds: string[];
}
export const CourierInvoiceSchema = SchemaFactory.createForClass(CourierInvoice);
CourierInvoiceSchema.index({ status: 1, invoiceDate: -1 });
CourierInvoiceSchema.index({ 'lines.trackingNumber': 1 });

/** Claims a parcel's courier charge for exactly one approved invoice (unique on the normalised tracking number). */
@Schema({ timestamps: true, collection: 'acct_courier_invoice_items' })
export class CourierInvoiceItem {
  @Prop({ type: String, required: true, unique: true }) trackingNumber: string;
  @Prop({ type: String, required: true }) invoiceId: string;
  @Prop({ type: String, default: null }) orderId: string | null;
  @Prop({ type: String, default: null }) sellerOrderId: string | null;
  @Prop({ type: String, required: true }) courier: string;
  @Prop({ type: Number, default: 0 }) charge: number;
  @Prop({ type: Date, required: true }) invoiceDate: Date;
}
export const CourierInvoiceItemSchema = SchemaFactory.createForClass(CourierInvoiceItem);
CourierInvoiceItemSchema.index({ sellerOrderId: 1 });
