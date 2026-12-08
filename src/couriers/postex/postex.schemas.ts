/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';

/** Edudeen's PostEx setup (one row, key 'default'): the warehouse pickup address and PostEx's city list. */
@Schema({ timestamps: true, collection: 'postex_settings' })
export class PostexSettingsDoc {
  @Prop({ type: String, required: true, unique: true, default: 'default' }) key: string;
  /** PostEx pickup address code of the Edudeen warehouse (every booking uses it). */
  @Prop({ type: String, default: null }) pickupAddressCode: string | null;
  /** The warehouse address as PostEx has it (shown on screens and sent with the load sheet). */
  @Prop({ type: String, default: null }) pickupAddress: string | null;
  @Prop({ type: String, default: null }) pickupCity: string | null;
  /** Cities PostEx delivers to, refreshed daily. */
  @Prop({ type: [String], default: [] }) cities: string[];
  @Prop({ type: Date, default: null }) citiesAt: Date | null;
  @Prop({ type: Date, default: null }) lastTrackAt: Date | null;
  @Prop({ type: Date, default: null }) lastPayoutAt: Date | null;
  @Prop({ type: String, default: null }) lastError: string | null;
  @Prop({ type: String, default: null }) updatedBy: string | null;
}
export const PostexSettingsDocSchema = SchemaFactory.createForClass(PostexSettingsDoc);
