/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';

// ── Settings: ONE document (key 'default'), edited in Admin -> Email alerts -> Settings. Own collection on purpose
// (like retentionsettings) so PlatformConfig is not touched. ─────────────────────────────────────────────────────

@Schema({ collection: 'alert_settings', timestamps: true })
export class AlertSettings {
  @Prop({ required: true, unique: true, default: 'default' }) key: string;
  /** "A new product matches something you searched" e-mails to buyers. */
  @Prop({ default: true }) buyerSearchAlerts: boolean;
  /** Weekly "new this week + deals" digest to newsletter subscribers (and buyers who opted in). */
  @Prop({ default: true }) subscriberDigest: boolean;
  /** Weekly store summary + search demand to sellers, and the 'N buyers were told about your listing' note. */
  @Prop({ default: true }) sellerDigest: boolean;
  /** Brevo free plan = 300 e-mails per rolling 24 h. Alert mail may use at most dailyCap - transactionalReserve. */
  @Prop({ default: 300 }) dailyCap: number;
  /** Headroom kept free for OTP / order / payment e-mails (they are sent immediately, never queued). */
  @Prop({ default: 100 }) transactionalReserve: number;
  /** At most this many alert e-mails per person per day (search alerts are merged into one mail). */
  @Prop({ default: 1 }) maxPerUserPerDay: number;
  @Prop({ default: 5 }) maxProductsPerEmail: number;
  /** How far back a saved search still counts. */
  @Prop({ default: 14 }) searchWindowDays: number;
}
export type AlertSettingsDocument = HydratedDocument<AlertSettings>;
export const AlertSettingsSchema = SchemaFactory.createForClass(AlertSettings);

// ── Product events: one row per product the first time it goes live (unique), picked up by SearchAlertService. ────

export const EVENT_STATUSES = ['new', 'processing', 'done', 'skipped'] as const;

@Schema({ collection: 'alert_product_events', timestamps: true })
export class AlertProductEvent {
  @Prop({ required: true, unique: true }) productId: string;
  @Prop({ type: String, default: 'new', enum: EVENT_STATUSES }) status: (typeof EVENT_STATUSES)[number];
  @Prop({ type: String, default: undefined }) reason?: string;
  /** How many buyers were e-mailed about it (shown to the seller as an aggregate, never who). */
  @Prop({ default: 0 }) notified: number;
  @Prop({ type: Date, default: undefined }) processedAt?: Date;
  createdAt?: Date;
}
export type AlertProductEventDocument = HydratedDocument<AlertProductEvent>;
export const AlertProductEventSchema = SchemaFactory.createForClass(AlertProductEvent);
AlertProductEventSchema.index({ status: 1, createdAt: 1 });

// ── Outbox: every alert e-mail is written here first and sent by a cron within the daily budget. Nothing is dropped
// silently: a mail that cannot be sent today stays `pending`; it only becomes `expired` (visible in the admin queue
// counts) when it is too old to be useful, or `failed` after repeated provider errors. ───────────────────────────────

export const OUTBOX_KINDS = ['search_alert', 'course_announcement', 'subscriber_digest', 'buyer_digest', 'seller_digest'] as const;
export type OutboxKind = (typeof OUTBOX_KINDS)[number];
export const OUTBOX_STATUSES = ['pending', 'sending', 'sent', 'failed', 'expired'] as const;
export type OutboxStatus = (typeof OUTBOX_STATUSES)[number];

@Schema({ collection: 'alert_outbox', timestamps: true })
export class AlertOutbox {
  @Prop({ type: String, required: true, enum: OUTBOX_KINDS }) kind: OutboxKind;
  /** Lower = sent first when the budget is tight (search alerts before digests). */
  @Prop({ default: 5 }) priority: number;
  @Prop({ required: true, trim: true, lowercase: true }) to: string;
  @Prop({ type: String, default: null }) userId: string | null;
  @Prop({ type: String, default: null }) role: string | null;
  @Prop({ required: true }) subject: string;
  @Prop({ required: true }) html: string;
  @Prop({ type: Object, default: undefined }) headers?: Record<string, string>;
  /** Unique (when set): the same alert can never be queued twice. */
  @Prop({ type: String, default: undefined }) dedupeKey?: string;
  @Prop({ type: String, default: 'pending', enum: OUTBOX_STATUSES }) status: OutboxStatus;
  @Prop({ default: 0 }) attempts: number;
  @Prop({ type: Date, default: () => new Date() }) nextAttemptAt: Date;
  @Prop({ type: Date, default: undefined }) sendingAt?: Date;
  @Prop({ type: Date, default: undefined }) sentAt?: Date;
  @Prop({ type: String, default: undefined }) lastError?: string;
  createdAt?: Date;
}
export type AlertOutboxDocument = HydratedDocument<AlertOutbox>;
export const AlertOutboxSchema = SchemaFactory.createForClass(AlertOutbox);
AlertOutboxSchema.index({ dedupeKey: 1 }, { unique: true, partialFilterExpression: { dedupeKey: { $type: 'string' } } });
AlertOutboxSchema.index({ status: 1, priority: 1, nextAttemptAt: 1, createdAt: 1 });
AlertOutboxSchema.index({ status: 1, sentAt: -1 });
AlertOutboxSchema.index({ userId: 1, kind: 1, createdAt: -1 });
