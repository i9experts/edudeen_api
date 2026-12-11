import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';

export type PickupPointDocument = HydratedDocument<PickupPoint>;

export const PICKUP_POINT_STATUSES = ['active', 'inactive'] as const;
/** Courier whose office / franchise this is. Absent or null = an Edudeen partner point (all older points). */
export const PICKUP_COURIERS = ['tcs', 'leopards', 'postex'] as const;
export type PickupCourier = (typeof PICKUP_COURIERS)[number];
export const PICKUP_FEE_MAX_PKR = 5000;
export const PICKUP_POINTS_MAX = 3000;

/** A place where buyers collect physical orders (Pickup Station / locker style). Managed by admin. Fee is flat, in PKR. */
@Schema({ timestamps: true, collection: 'pickup_points' })
export class PickupPoint {
  _id: string;

  @Prop({ type: String, required: true, trim: true })
  name: string;

  @Prop({ type: String, required: true, trim: true })
  city: string;

  @Prop({ type: String, default: '', trim: true })
  province: string;

  // Street / area line.
  @Prop({ type: String, required: true, trim: true })
  address: string;

  @Prop({ type: String, default: '', trim: true })
  phone: string;

  // Free text, e.g. "Mon-Sat 10am-8pm".
  @Prop({ type: String, default: '', trim: true })
  hours: string;

  // Flat pickup fee in PKR (0 = free). Converted to the checkout currency with the checkout's frozen FX snapshots.
  @Prop({ type: Number, default: 0, min: 0, max: PICKUP_FEE_MAX_PKR })
  fee: number;

  @Prop({ type: String, default: '', trim: true })
  notes: string;

  @Prop({ type: String, enum: PICKUP_POINT_STATUSES, default: 'active' })
  status: 'active' | 'inactive';

  // Optional: which courier's office this is (TCS / Leopards / PostEx). null = Edudeen partner point.
  @Prop({ type: String, enum: [...PICKUP_COURIERS, null], default: null })
  courier: PickupCourier | null;

  // The courier's own branch / centre code, when known (used to de-duplicate imports).
  @Prop({ type: String, default: '', trim: true, maxlength: 40 })
  externalCode: string;

  // Optional map position (for "open in Maps"); both or neither.
  @Prop({ type: Number, default: null, min: -90, max: 90 })
  lat: number | null;

  @Prop({ type: Number, default: null, min: -180, max: 180 })
  lng: number | null;

  @Prop({ type: Boolean, default: false })
  isDelete: boolean;

  createdAt?: Date;
  updatedAt?: Date;
}

export const PickupPointSchema = SchemaFactory.createForClass(PickupPoint);
PickupPointSchema.index({ isDelete: 1, status: 1, city: 1 });
PickupPointSchema.index({ isDelete: 1, courier: 1, externalCode: 1 });
