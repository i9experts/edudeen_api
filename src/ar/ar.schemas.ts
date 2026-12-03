/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Schema as MSchema } from 'mongoose';
import { AR_STATUSES } from './ar.util';

/**
 * One AR job for a seller's book: the brief, Edudeen's quote, the payments, the conversation, and the finished
 * AR content (page images + what appears on each page) that readers open at edudeen.com/ar/<code>.
 */
@Schema({ timestamps: true, collection: 'ar_projects' })
export class ArProject {
  /** Public code in the QR link. */
  @Prop({ type: String, required: true, unique: true, index: true }) code: string;
  @Prop({ type: String, required: true, index: true }) storeId: string;
  @Prop({ type: String, required: true, index: true }) sellerId: string;
  /** Optional: the book's product on Edudeen. */
  @Prop({ type: String, default: null }) productId: string | null;
  @Prop({ type: String, required: true }) title: string;
  @Prop({ type: String, enum: AR_STATUSES, default: 'new', index: true }) status: string;
  /** Who opened it: the seller's request form, or Edudeen after an offline pitch. */
  @Prop({ type: String, enum: ['seller', 'admin'], default: 'seller' }) source: string;

  @Prop({
    type: {
      pageCount: Number, description: String, subjects: String, classLevel: String,
      language: String, deadline: Date, contactPhone: String,
      attachments: [{ _id: false, url: String, name: String, kind: String }],
    },
    default: {},
  })
  brief: {
    pageCount: number; description: string; subjects: string; classLevel: string;
    language: string; deadline: Date | null; contactPhone: string;
    attachments: { url: string; name: string; kind: string }[];
  };

  @Prop({ type: MSchema.Types.Mixed, default: null })
  quote: {
    currency: 'PKR' | 'USD'; lines: { label: string; qty: number; unitPrice: number }[]; total: number;
    advancePercent: number; note: string; validUntil: Date; sentAt: Date; sentBy: string; version: number;
    acceptedAt?: Date | null; declinedAt?: Date | null; declineReason?: string;
  } | null;

  /** Instalments created when the quote is accepted. */
  @Prop({
    type: [{
      _id: false,
      key: String, amount: Number, currency: String,
      status: { type: String, enum: ['due', 'submitted', 'paid', 'rejected'], default: 'due' },
      method: { type: String, default: null },
      stripeSessionId: { type: String, default: null }, stripePaymentIntentId: { type: String, default: null },
      proofUrl: { type: String, default: null }, reference: { type: String, default: '' },
      submittedAt: { type: Date, default: null }, paidAt: { type: Date, default: null },
      reviewedBy: { type: String, default: null }, rejectReason: { type: String, default: '' },
    }],
    default: [],
  })
  payments: {
    key: string; amount: number; currency: string; status: string; method: string | null;
    stripeSessionId: string | null; stripePaymentIntentId: string | null; proofUrl: string | null; reference: string;
    submittedAt: Date | null; paidAt: Date | null; reviewedBy: string | null; rejectReason: string;
  }[];

  @Prop({
    type: [{
      _id: false,
      id: String, from: { type: String, enum: ['seller', 'admin', 'system'] }, authorId: String, authorName: String,
      body: String, at: Date, attachments: [{ _id: false, url: String, name: String }],
    }],
    default: [],
  })
  messages: { id: string; from: string; authorId: string; authorName: string; body: string; at: Date; attachments: { url: string; name: string }[] }[];

  /** Status history for the timeline. */
  @Prop({ type: [{ _id: false, status: String, at: Date, by: String, note: String }], default: [] })
  history: { status: string; at: Date; by: string; note: string }[];

  /** Edudeen team member looking after this project. */
  @Prop({ type: String, default: null }) assignedTo: string | null;
  /** Visible to Edudeen only. */
  @Prop({ type: String, default: '' }) internalNote: string;

  /** The AR content: page images in order and what appears on each. See normalisePages. */
  @Prop({ type: MSchema.Types.Mixed, default: [] }) pages: any[];
  @Prop({ type: Number, default: 0 }) contentVersion: number;
  /** Compiled image-targets file (.mind) for the pages, in the same order. */
  @Prop({ type: MSchema.Types.Mixed, default: null })
  targets: { url: string; signature: string; scores: Record<string, number>; compiledAt: Date } | null;

  @Prop({ type: String, default: null, select: false }) previewToken: string | null;
  @Prop({ type: Date, default: null }) liveAt: Date | null;
  @Prop({ type: Number, default: 0 }) scanCount: number;
}
export type ArProjectDocument = HydratedDocument<ArProject>;
export const ArProjectSchema = SchemaFactory.createForClass(ArProject);
ArProjectSchema.index({ storeId: 1, createdAt: -1 });
ArProjectSchema.index({ status: 1, updatedAt: -1 });

/** Scans rolled up per day / page / place / device (one row per combination, counted up). */
@Schema({ collection: 'ar_scan_daily' })
export class ArScanDaily {
  @Prop({ type: String, required: true }) projectId: string;
  @Prop({ type: String, required: true }) day: string;
  /** open = the AR link was opened; page = a page was recognised. */
  @Prop({ type: String, enum: ['open', 'page'], required: true }) event: string;
  @Prop({ type: String, default: '' }) pageId: string;
  @Prop({ type: String, default: '' }) city: string;
  @Prop({ type: String, default: '' }) country: string;
  @Prop({ type: String, default: 'other' }) device: string;
  @Prop({ type: Number, default: 0 }) count: number;
}
export type ArScanDailyDocument = HydratedDocument<ArScanDaily>;
export const ArScanDailySchema = SchemaFactory.createForClass(ArScanDaily);
ArScanDailySchema.index({ projectId: 1, day: 1, event: 1, pageId: 1, city: 1, country: 1, device: 1 }, { unique: true });

/** AR Studio settings (one document, key "default"): the rate card that fills in new quotes. */
@Schema({ timestamps: true, collection: 'ar_settings' })
export class ArSettings {
  @Prop({ type: String, required: true, unique: true }) key: string;
  @Prop({
    type: [{ _id: false, id: String, label: String, unit: String, pricePKR: { type: Number, default: null }, priceUSD: { type: Number, default: null }, auto: Boolean }],
    default: undefined,
  })
  items?: { id: string; label: string; unit: string; pricePKR: number | null; priceUSD: number | null; auto: boolean }[];
  @Prop({ type: Number, default: 50 }) advancePercent: number;
  @Prop({ type: Number, default: 14 }) validDays: number;
  @Prop({ type: String, default: '' }) note: string;
  @Prop({ type: String, default: null }) updatedBy: string | null;
}
export type ArSettingsDocument = HydratedDocument<ArSettings>;
export const ArSettingsSchema = SchemaFactory.createForClass(ArSettings);
