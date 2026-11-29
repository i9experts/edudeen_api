import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';

export type OrderEventDocument = HydratedDocument<OrderEvent>;

/** One action the Edudeen team took on an order from the admin console (feeds the order timeline). */
@Schema({
  timestamps: { createdAt: true, updatedAt: false },
  collection: 'order_events',
})
export class OrderEvent {
  @Prop({ type: String, required: true }) orderId: string;
  @Prop({ type: String, required: true }) type: string;
  @Prop({ type: String, required: true }) message: string;
  @Prop({ type: String, default: null }) actorId: string | null;
  @Prop({ type: String, default: 'admin' }) actorRole: string;
  @Prop({ type: Object, default: null }) data: Record<string, unknown> | null;
  /** Internal = never shown to the buyer or seller. */
  @Prop({ type: Boolean, default: true }) internal: boolean;
  createdAt?: Date;
}

export const OrderEventSchema = SchemaFactory.createForClass(OrderEvent);
OrderEventSchema.index({ orderId: 1, createdAt: -1 });
OrderEventSchema.index({ orderId: 1, type: 1, createdAt: -1 });
