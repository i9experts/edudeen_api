import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export const WALLET_CURRENCIES = ['PKR', 'USD'] as const;
export type WalletCurrency = (typeof WALLET_CURRENCIES)[number];

export const WALLET_TXN_TYPES = ['admin_credit', 'admin_debit', 'order_payment', 'order_refund'] as const;
export type WalletTxnType = (typeof WALLET_TXN_TYPES)[number];

/**
 * Buyer store credit. ONE document per (buyer, currency). The balance is kept as an INTEGER number of minor units
 * (x100, for PKR and USD alike) so repeated $inc never drifts (0.1 + 0.2). The guarded debit
 * `{ balanceMinor: { $gte: amount } }` is what makes a negative balance impossible.
 */
@Schema({ timestamps: true, collection: 'wallets' })
export class Wallet {
  @Prop({ required: true }) userId: string;
  @Prop({ required: true, enum: WALLET_CURRENCIES }) currency: WalletCurrency;
  @Prop({ required: true, default: 0, min: 0 }) balanceMinor: number;
}
export type WalletDocument = Wallet & Document;
export const WalletSchema = SchemaFactory.createForClass(Wallet);
WalletSchema.index({ userId: 1, currency: 1 }, { unique: true });

/** Append-only ledger. `refKey` is unique: the same business event can never move the wallet twice. */
@Schema({ timestamps: true, collection: 'wallet_transactions' })
export class WalletTransaction {
  @Prop({ required: true }) userId: string;
  @Prop({ required: true, enum: WALLET_CURRENCIES }) currency: WalletCurrency;
  @Prop({ required: true, enum: WALLET_TXN_TYPES }) type: WalletTxnType;
  /** Signed, major units (+ credit / - debit). */
  @Prop({ required: true }) amount: number;
  @Prop({ required: true }) balanceAfter: number;
  @Prop({ required: true }) refKey: string;
  @Prop({ type: String, default: null }) orderId: string | null;
  @Prop({ type: String, default: null }) checkoutId: string | null;
  @Prop({ type: String, default: null }) actorId: string | null;
  @Prop({ type: String, default: null }) note: string | null;
}
export type WalletTransactionDocument = WalletTransaction & Document;
export const WalletTransactionSchema = SchemaFactory.createForClass(WalletTransaction);
WalletTransactionSchema.index({ refKey: 1 }, { unique: true });
WalletTransactionSchema.index({ userId: 1, createdAt: -1 });
