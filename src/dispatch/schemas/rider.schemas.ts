import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import {
  WALLET_STATUSES,
  WALLET_TYPES,
  type WalletStatus,
  type WalletType,
} from '../rider.util';

export const VEHICLE_TYPES = [
  'bike',
  'car',
  'van',
  'bicycle',
  'other',
] as const;
export const RIDER_AVAILABILITY = ['available', 'busy', 'offline'] as const;

/**
 * A rider is an Edudeen staff account (role "Rider", permission rider.app) plus this profile. The account signs in
 * on the normal admin sign-in page and lands in the Rider app; it can never see the admin panel (no other rights).
 */
@Schema({ timestamps: true, collection: 'rider_profiles' })
export class RiderProfile {
  @Prop({ type: String, required: true, unique: true }) adminId: string;
  @Prop({ type: String, required: true }) name: string;
  @Prop({ type: String, default: null }) phone: string | null;
  /** CNIC, AES-encrypted like payroll (never selected by default). */
  @Prop({ type: String, default: null, select: false }) cnicEnc: string | null;
  @Prop({ type: String, default: null }) cnicLast4: string | null;
  @Prop({ type: String, enum: VEHICLE_TYPES, default: 'bike' })
  vehicleType: string;
  @Prop({ type: String, default: null }) vehicleNumber: string | null;
  @Prop({ type: String, default: null, index: true }) city: string | null;
  @Prop({ type: String, default: null }) zone: string | null;
  @Prop({ type: String, enum: RIDER_AVAILABILITY, default: 'offline' })
  availability: string;
  @Prop({ type: Boolean, default: true }) active: boolean;
  @Prop({ type: String, default: null }) createdBy: string | null;
  createdAt?: Date;
  updatedAt?: Date;
}
export const RiderProfileSchema = SchemaFactory.createForClass(RiderProfile);

/**
 * The rider's cash wallet: one row per movement of cash the rider holds. COD collections post at once (the rider
 * reports them at delivery); handovers and adjustments are prepared and then approved by someone else.
 * `key` makes automatic entries idempotent (e.g. cod:<jobId>).
 */
@Schema({ timestamps: true, collection: 'rider_wallet_entries' })
export class RiderWalletEntry {
  @Prop({ type: String, required: true, index: true }) riderId: string;
  @Prop({ type: String, enum: WALLET_TYPES, required: true }) type: WalletType;
  @Prop({ type: Number, required: true }) amount: number;
  @Prop({ type: String, enum: ['in', 'out', null], default: null }) direction:
    | 'in'
    | 'out'
    | null;
  @Prop({ type: String, default: 'PKR' }) currency: string;
  @Prop({ type: String, enum: WALLET_STATUSES, default: 'posted' })
  status: WalletStatus;
  @Prop({ type: String, default: null }) key: string | null;
  @Prop({ type: String, default: null }) jobId: string | null;
  @Prop({ type: String, default: null }) orderId: string | null;
  @Prop({ type: String, default: null }) orderNumber: string | null;
  @Prop({ type: String, default: null }) storeId: string | null;
  @Prop({ type: String, default: null }) note: string | null;
  /** Handover: bank/cash account the money went into, receipt or slip reference. Adjustment: the contra account. */
  @Prop({ type: String, default: null }) account: string | null;
  @Prop({ type: String, default: null }) reference: string | null;
  @Prop({ type: String, default: null }) preparedBy: string | null;
  @Prop({ type: String, default: null }) approvedBy: string | null;
  @Prop({ type: Date, default: null }) approvedAt: Date | null;
  @Prop({ type: String, default: null }) rejectReason: string | null;
  @Prop({ type: String, default: null }) journalId: string | null;
  @Prop({ type: String, default: null }) postingError: string | null;
  createdAt?: Date;
  updatedAt?: Date;
}
export const RiderWalletEntrySchema =
  SchemaFactory.createForClass(RiderWalletEntry);
RiderWalletEntrySchema.index(
  { key: 1 },
  { unique: true, partialFilterExpression: { key: { $type: 'string' } } },
);
RiderWalletEntrySchema.index({ riderId: 1, createdAt: -1 });
RiderWalletEntrySchema.index({ status: 1, type: 1, createdAt: -1 });
