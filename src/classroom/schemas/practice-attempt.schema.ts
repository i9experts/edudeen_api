/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export type PracticeAttemptDocument = PracticeAttempt & Document;

/** One scored run of a product's online practice by a buyer who owns it (previews and the seller's own runs are not saved). */
@Schema({ timestamps: { createdAt: true, updatedAt: false }, collection: 'practice_attempts' })
export class PracticeAttempt {
  @Prop({ type: String, required: true })
  userId: string;

  @Prop({ type: String, required: true })
  productId: string;

  @Prop({ type: Number, required: true })
  percent: number;

  @Prop({ type: Number, required: true })
  correct: number;

  @Prop({ type: Number, required: true })
  total: number;

  @Prop({ type: String, enum: ['full'], default: 'full' })
  mode: 'full';
}

export const PracticeAttemptSchema = SchemaFactory.createForClass(PracticeAttempt);
PracticeAttemptSchema.index({ userId: 1, productId: 1, createdAt: -1 });
