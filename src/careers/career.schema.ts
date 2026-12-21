/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';

/** An open (or closed) role at Edudeen, shown at /careers. Applications go by e-mail; nothing about candidates is stored. */
@Schema({ timestamps: true, collection: 'career_jobs' })
export class CareerJob {
  @Prop({ type: String, required: true, unique: true }) slug: string;
  @Prop({ type: String, required: true }) title: string;
  @Prop({ type: String, default: '' }) department: string;
  @Prop({ type: String, default: '' }) location: string;
  @Prop({ type: String, enum: ['full_time', 'part_time', 'contract', 'internship'], default: 'full_time' }) type: string;
  @Prop({ type: Boolean, default: false }) remote: boolean;
  /** "## Heading" sections separated by blank lines (same text format as the legal pages). */
  @Prop({ type: String, default: '' }) description: string;
  /** One requirement per line (a leading "- " is optional). */
  @Prop({ type: String, default: '' }) requirements: string;
  /** Where applications go. Empty = the platform default (CAREERS_EMAIL env or support e-mail). */
  @Prop({ type: String, default: '' }) applyEmail: string;
  @Prop({ type: String, enum: ['open', 'closed'], default: 'closed' }) status: 'open' | 'closed';
  @Prop({ type: Date, default: null }) publishedAt: Date | null;
  @Prop({ type: Number, default: 0 }) sortOrder: number;
}
export const CareerJobSchema = SchemaFactory.createForClass(CareerJob);
CareerJobSchema.index({ status: 1, sortOrder: 1, publishedAt: -1 });
