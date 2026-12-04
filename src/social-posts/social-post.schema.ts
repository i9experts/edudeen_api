import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';
import {
  SOCIAL_STATUSES,
  type SocialStatus,
  type SocialSubjectType,
} from './social-posts.constants';

export type SocialPostDocument = HydratedDocument<SocialPost>;

@Schema({ _id: false })
export class SocialPosting {
  @Prop({ type: String, required: true }) platform: string;
  @Prop({ type: String, default: null }) url: string | null;
  @Prop({ type: Date, required: true }) postedAt: Date;
  @Prop({ type: String, default: null }) by: string | null;
  /** 'manual' today; a future Meta integration would record 'api' plus the remote post id. */
  @Prop({ type: String, default: 'manual' }) method: string;
  @Prop({ type: String, default: null }) remoteId: string | null;
}
export const SocialPostingSchema = SchemaFactory.createForClass(SocialPosting);

@Schema({ _id: false })
export class SocialHistoryEntry {
  @Prop({ type: String, required: true }) action: string;
  @Prop({ type: String, default: null }) by: string | null;
  @Prop({ type: Date, default: () => new Date() }) at: Date;
}
export const SocialHistoryEntrySchema =
  SchemaFactory.createForClass(SocialHistoryEntry);

/**
 * A saved social post: what it is about, the generated (and edited) text per language, the chosen image design and
 * where it was posted. `ownerType: 'platform'` = Edudeen's own pages (admin); 'store' = one seller's store.
 */
@Schema({ timestamps: true, collection: 'social_posts' })
export class SocialPost {
  @Prop({ type: String, enum: ['platform', 'store'], required: true })
  ownerType: 'platform' | 'store';
  @Prop({ type: String, default: null }) storeId: string | null;

  @Prop({ type: String, required: true, trim: true, maxlength: 120 })
  title: string;
  @Prop({ type: Object, required: true }) subject: {
    type: SocialSubjectType;
    ids: string[];
    label?: string | null;
  };
  @Prop({ type: String, default: null }) goal: string | null;
  @Prop({ type: String, default: null }) tone: string | null;
  @Prop({ type: [String], default: [] }) platforms: string[];
  @Prop({ type: [String], default: [] }) languages: string[];
  /** Per-language text (SocialLanguageContent). */
  @Prop({ type: [Object], default: [] }) content: Record<string, any>[];
  /** Snapshot of the facts used (products, prices, sale) so the images re-render the same later. */
  @Prop({ type: Object, default: null }) facts: Record<string, any> | null;
  /** Image design: { template, formats[], options{showPrice, showLogo, showUrl, accent} }. */
  @Prop({ type: Object, default: null }) design: Record<string, any> | null;
  @Prop({ type: String, enum: SOCIAL_STATUSES, default: 'draft' })
  status: SocialStatus;
  @Prop({ type: [SocialPostingSchema], default: [] }) postings: SocialPosting[];
  @Prop({ type: [SocialHistoryEntrySchema], default: [] })
  history: SocialHistoryEntry[];
  @Prop({ type: String, default: null }) createdBy: string | null;
  @Prop({ type: String, default: null }) updatedBy: string | null;
}

export const SocialPostSchema = SchemaFactory.createForClass(SocialPost);
SocialPostSchema.index({ ownerType: 1, storeId: 1, updatedAt: -1 });
SocialPostSchema.index({ ownerType: 1, storeId: 1, status: 1, updatedAt: -1 });
