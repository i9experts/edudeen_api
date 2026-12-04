/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import type { DeliveryOfferSettings } from './delivery-offer.util';

/** The admin's free delivery offer settings (one row, key 'default'). */
@Schema({ timestamps: true, collection: 'delivery_offer_settings' })
export class DeliveryOfferSettingsDoc {
  @Prop({ type: String, required: true, unique: true, default: 'default' }) key: string;
  @Prop({ type: Object, default: null }) settings: DeliveryOfferSettings | null;
  @Prop({ type: String, default: null }) updatedBy: string | null;
}
export const DeliveryOfferSettingsDocSchema = SchemaFactory.createForClass(DeliveryOfferSettingsDoc);
