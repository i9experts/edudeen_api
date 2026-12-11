import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import {
  PICKUP_METHODS,
  RIDER_STATUSES,
  type PickupMethod,
  type RiderStatus,
} from '../rider.util';
import {
  CANNOT_FULFIL_REASONS,
  DISPATCH_STATUSES,
  type CannotFulfilReason,
  type DispatchStatus,
} from '../dispatch.util';

@Schema({ _id: false })
export class DispatchItem {
  @Prop({ type: String, default: '' }) name: string;
  @Prop({ type: Number, default: 1 }) quantity: number;
  @Prop({ type: String, default: null }) image: string | null;
  @Prop({ type: String, default: null }) productId: string | null;
}
export const DispatchItemSchema = SchemaFactory.createForClass(DispatchItem);

@Schema({ _id: false })
export class DispatchEvent {
  @Prop({ type: String, required: true }) action: string;
  @Prop({ type: Date, default: () => new Date() }) at: Date;
  @Prop({ type: String, default: null }) actorId: string | null;
  /** seller | collaborator | admin | system */
  @Prop({ type: String, default: 'system' }) actorRole: string;
  /** Edudeen team member behind a manage-as-seller session. */
  @Prop({ type: String, default: null }) actingStaffId: string | null;
  @Prop({ type: String, default: null }) note: string | null;
}
export const DispatchEventSchema = SchemaFactory.createForClass(DispatchEvent);

/** One rider step (with an optional location snapshot from the rider's phone). */
@Schema({ _id: false })
export class RiderStep {
  @Prop({ type: String, required: true }) status: string;
  @Prop({ type: Date, default: () => new Date() }) at: Date;
  @Prop({ type: Number, default: null }) lat: number | null;
  @Prop({ type: Number, default: null }) lng: number | null;
  @Prop({ type: String, default: null }) note: string | null;
  @Prop({ type: String, default: null }) actorId: string | null;
}
export const RiderStepSchema = SchemaFactory.createForClass(RiderStep);

/**
 * One physical package's way from "new order" to pickup. Kept out of the order document so the alarm, reminders
 * and board never write to orders (orders keep their own status; this mirrors and closes itself from it).
 */
@Schema({ timestamps: true, collection: 'dispatch_jobs' })
export class DispatchJob {
  @Prop({ type: String, required: true }) orderId: string;
  @Prop({ type: String, required: true }) sellerOrderId: string;
  @Prop({ type: String, default: null }) orderNumber: string | null;
  @Prop({ type: String, required: true, index: true }) storeId: string;
  @Prop({ type: String, required: true }) sellerId: string;
  /** 'platform' = Edudeen ships (ready → pickup flow); 'seller' = the seller ships after accepting. */
  @Prop({ type: String, enum: ['platform', 'seller'], default: 'seller' })
  fulfillmentMode: string;
  @Prop({ type: String, default: null }) paymentType: string | null;
  @Prop({ type: [DispatchItemSchema], default: [] }) items: DispatchItem[];
  @Prop({ type: Number, default: 0 }) itemCount: number;
  @Prop({ type: Number, default: 0 }) amount: number;
  @Prop({ type: String, default: null }) currency: string | null;
  @Prop({ type: String, default: null }) buyerCity: string | null;
  /** Buyer collects from a pickup point (office name + courier). null / absent = home delivery (all older jobs). */
  @Prop({ type: Object, default: null }) pickupPoint: { name: string; city: string | null; courier: string | null } | null;

  @Prop({ type: String, enum: DISPATCH_STATUSES, default: 'new', index: true })
  status: DispatchStatus;
  @Prop({ type: Date, default: null }) acknowledgedAt: Date | null;
  @Prop({ type: Date, default: null }) readyBy: Date | null;
  @Prop({ type: Number, default: 0 }) readyByChanges: number;
  @Prop({ type: Date, default: null }) readyAt: Date | null;
  @Prop({ type: Date, default: null }) pickedUpAt: Date | null;
  @Prop({ type: Date, default: null }) closedAt: Date | null;
  @Prop({ type: String, enum: [...CANNOT_FULFIL_REASONS, null], default: null })
  cannotFulfilReason: CannotFulfilReason | null;
  @Prop({ type: String, default: null }) cannotFulfilNote: string | null;

  // Escalation (each set once by the minute job).
  @Prop({ type: Date, default: null }) remindedAt: Date | null;
  @Prop({ type: Date, default: null }) escalatedAt: Date | null;
  @Prop({ type: Date, default: null }) lateAlertAt: Date | null;

  @Prop({ type: [DispatchEventSchema], default: [] }) history: DispatchEvent[];

  // ── Pickup (Phase 2): an Edudeen rider or a courier booking ────────────────
  @Prop({ type: String, enum: [...PICKUP_METHODS, null], default: null })
  pickupMethod: PickupMethod | null;
  @Prop({ type: String, default: null, index: true }) riderId: string | null;
  @Prop({ type: String, default: null }) riderName: string | null;
  @Prop({ type: String, default: null }) riderPhone: string | null;
  @Prop({ type: String, default: null }) riderVehicle: string | null;
  @Prop({ type: String, enum: [...RIDER_STATUSES, null], default: null })
  riderStatus: RiderStatus | null;
  /** Where the rider collects the parcel (snapshot at assignment: seller KYC address, seller profile, or city). */
  @Prop({ type: String, default: null }) pickupAddress: string | null;
  @Prop({ type: Date, default: null }) riderAssignedAt: Date | null;
  @Prop({ type: [RiderStepSchema], default: [] }) riderSteps: RiderStep[];
  /** 4 digits the seller reads out to the rider at pickup. Never sent to the rider app. */
  @Prop({ type: String, default: null }) pickupCode: string | null;
  @Prop({ type: String, default: null }) pickupProofUrl: string | null;
  @Prop({ type: String, default: null }) deliveryPhotoUrl: string | null;
  @Prop({ type: String, default: null }) deliverySignatureUrl: string | null;
  @Prop({ type: String, default: null }) recipientName: string | null;
  @Prop({ type: Date, default: null }) deliveredAt: Date | null;
  /** Cash on delivery the rider must collect (order currency) and what they reported collecting. */
  @Prop({ type: Number, default: 0 }) codDue: number;
  @Prop({ type: Number, default: null }) codCollected: number | null;
  @Prop({ type: String, default: null }) failedReason: string | null;
  /** Phase 3: how the seller is paid for this package (snapshot of its pickup_settlements row). */
  @Prop({ type: Object, default: null }) sellerPayment: {
    settlementId: string;
    method: string;
    share: number;
    currency: string;
    status: string;
    paidAmount: number;
  } | null;
  /** Courier pickup: what was booked. */
  @Prop({ type: Object, default: null }) courier: {
    courier: string;
    trackingNumber: string;
    bookedAt: Date;
  } | null;

  createdAt?: Date;
  updatedAt?: Date;
}
export const DispatchJobSchema = SchemaFactory.createForClass(DispatchJob);
DispatchJobSchema.index({ orderId: 1, sellerOrderId: 1 }, { unique: true });
DispatchJobSchema.index({ status: 1, createdAt: 1 });
DispatchJobSchema.index({ storeId: 1, status: 1, createdAt: -1 });
DispatchJobSchema.index({ riderId: 1, riderStatus: 1, updatedAt: -1 });

/** Single settings document (escalation minutes). */
@Schema({ timestamps: true, collection: 'dispatch_settings' })
export class DispatchSettingsDoc {
  @Prop({ type: String, default: 'default', unique: true }) key: string;
  @Prop({ type: Number, default: 5 }) ackReminderMin: number;
  @Prop({ type: Number, default: 10 }) ackEscalateMin: number;
  @Prop({ type: Number, default: 15 }) readyLateMin: number;
  /** Phase 3: staff payments to sellers up to this amount post without a second approver (0 = always approve). */
  @Prop({ type: Number, default: 0 }) sellerPayAutoApproveUpTo: number;
  @Prop({ type: String, default: null }) updatedBy: string | null;
}
export const DispatchSettingsSchema =
  SchemaFactory.createForClass(DispatchSettingsDoc);
