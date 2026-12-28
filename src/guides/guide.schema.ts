/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import type { GuideFaq, GuidePicks, GuideSection } from './guide.util';

/** An SEO guide page at /guides/:slug (written by the Edudeen team, optionally from an AI draft). */
@Schema({ timestamps: true, collection: 'guides' })
export class Guide {
  @Prop({ type: String, required: true, unique: true }) slug: string;
  @Prop({ type: String, required: true }) title: string;
  /** What the guide is about, for the AI draft (the team's brief). */
  @Prop({ type: String, default: '' }) topic: string;
  @Prop({ type: String, default: '' }) metaTitle: string;
  @Prop({ type: String, default: '' }) metaDescription: string;
  /** The search phrase this page targets, e.g. "noorani qaida for kids". */
  @Prop({ type: String, default: '' }) targetKeyword: string;
  /** Other phrases parents type, incl. Roman Urdu ("bachon ka qaida"). */
  @Prop({ type: [String], default: [] }) keywords: string[];
  /** Short direct answer shown first. */
  @Prop({ type: String, default: '' }) intro: string;
  @Prop({ type: [Object], default: [] }) sections: GuideSection[];
  @Prop({ type: [Object], default: [] }) faqs: GuideFaq[];
  /** Which live products to show. */
  @Prop({ type: Object, default: () => ({ categorySlugs: [], classFrom: null, classTo: null, keywords: [], limit: 12 }) }) picks: GuidePicks;
  @Prop({ type: String, enum: ['draft', 'published'], default: 'draft' }) status: 'draft' | 'published';
  @Prop({ type: Date, default: null }) publishedAt: Date | null;
  /** Last time the published text changed (shown as "Updated on"). */
  @Prop({ type: Date, default: null }) contentUpdatedAt: Date | null;
  @Prop({ type: Date, default: null }) aiDraftedAt: Date | null;
  @Prop({ type: String, default: null }) updatedBy: string | null;
  @Prop({ type: Number, default: 0 }) sortOrder: number;
  /** 'post' = editorial blog post at /blog/:slug. Missing = 'guide' (every older document). */
  @Prop({ type: String, enum: ['guide', 'post'], default: 'guide' }) kind: 'guide' | 'post';
  /** Blog post extras (all optional). */
  @Prop({ type: String, default: '' }) coverImage: string;
  @Prop({ type: String, default: '' }) authorName: string;
  @Prop({ type: String, default: '' }) excerpt: string;
  @Prop({ type: String, default: '' }) category: string;
  /** Optional call-to-action card at the end of a blog post. Missing / 'none' = no card (every older post). */
  @Prop({ type: String, enum: ['none', 'seller'], default: 'none' }) ctaType: 'none' | 'seller';
}
export const GuideSchema = SchemaFactory.createForClass(Guide);
GuideSchema.index({ status: 1, sortOrder: 1 });
GuideSchema.index({ kind: 1, status: 1, publishedAt: -1 });
