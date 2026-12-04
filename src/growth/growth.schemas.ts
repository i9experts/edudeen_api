/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Schema as MSchema } from 'mongoose';

/** Raw behaviour events from the site (anonymous: a random visitor id, never a name, email or IP). Kept 90 days. */
@Schema({ collection: 'growth_events' })
export class GrowthEvent {
  @Prop({ type: Date, required: true }) at: Date;
  @Prop({ type: String, required: true }) day: string;
  @Prop({ type: String, required: true }) type: string;
  @Prop({ type: String, required: true }) vid: string;
  @Prop({ type: String, required: true }) sid: string;
  /** Signed-in account, when there is one (links a session to its buyer). */
  @Prop({ type: String, default: null }) uid: string | null;
  @Prop({ type: String, default: '' }) path: string;
  @Prop({ type: String, default: null }) productId: string | null;
  @Prop({ type: String, default: null }) storeId: string | null;
  @Prop({ type: String, default: null }) categoryId: string | null;
  @Prop({ type: String, default: '' }) term: string;
  @Prop({ type: Number, default: null }) results: number | null;
  @Prop({ type: String, default: null }) orderId: string | null;
  @Prop({ type: Number, default: 0 }) valueUSD: number;
  @Prop({ type: String, default: 'direct' }) channel: string;
  @Prop({ type: String, default: '' }) source: string;
  @Prop({ type: String, default: '' }) medium: string;
  @Prop({ type: String, default: '' }) campaign: string;
  @Prop({ type: String, default: '' }) referrerHost: string;
  @Prop({ type: String, default: 'other' }) device: string;
  @Prop({ type: String, default: '' }) city: string;
  @Prop({ type: String, default: '' }) country: string;
  @Prop({ type: Date, required: true }) expireAt: Date;
}
export type GrowthEventDocument = HydratedDocument<GrowthEvent>;
export const GrowthEventSchema = SchemaFactory.createForClass(GrowthEvent);
GrowthEventSchema.index({ day: 1, type: 1 });
GrowthEventSchema.index({ sid: 1, at: 1 });
GrowthEventSchema.index({ at: 1 });
GrowthEventSchema.index({ expireAt: 1 }, { expireAfterSeconds: 0 });
// One purchase event per order, whatever the browser re-sends.
GrowthEventSchema.index({ orderId: 1 }, { unique: true, partialFilterExpression: { orderId: { $type: 'string' } } });

/** Every marketplace search, counted per day and term (kept for ever: it is small). */
@Schema({ collection: 'growth_search_daily' })
export class GrowthSearchDaily {
  @Prop({ type: String, required: true }) day: string;
  @Prop({ type: String, required: true }) term: string;
  @Prop({ type: Number, default: 0 }) searches: number;
  @Prop({ type: Number, default: 0 }) zeroResults: number;
}
export const GrowthSearchDailySchema = SchemaFactory.createForClass(GrowthSearchDaily);
GrowthSearchDailySchema.index({ day: 1, term: 1 }, { unique: true });

/** Which channel and campaign first brought an account (set once, at its first sign-in after a tracked visit). */
@Schema({ collection: 'growth_acquisitions', timestamps: true })
export class GrowthAcquisition {
  @Prop({ type: String, required: true }) accountId: string;
  @Prop({ type: String, enum: ['user', 'seller'], required: true }) role: string;
  @Prop({ type: String, default: 'direct' }) channel: string;
  @Prop({ type: String, default: '' }) source: string;
  @Prop({ type: String, default: '' }) medium: string;
  @Prop({ type: String, default: '' }) campaign: string;
  @Prop({ type: String, default: '' }) landingPath: string;
  @Prop({ type: Date, default: null }) firstSeenAt: Date | null;
  @Prop({ type: String, default: null }) vid: string | null;
}
export const GrowthAcquisitionSchema = SchemaFactory.createForClass(GrowthAcquisition);
GrowthAcquisitionSchema.index({ accountId: 1, role: 1 }, { unique: true });
GrowthAcquisitionSchema.index({ channel: 1, createdAt: -1 });

/** Monthly targets set by leadership, per metric (see COCKPIT_METRICS). */
@Schema({ collection: 'growth_targets', timestamps: true })
export class GrowthTarget {
  @Prop({ type: String, required: true }) month: string;
  @Prop({ type: String, required: true }) metric: string;
  @Prop({ type: Number, required: true }) value: number;
  @Prop({ type: String, default: null }) setBy: string | null;
}
export const GrowthTargetSchema = SchemaFactory.createForClass(GrowthTarget);
GrowthTargetSchema.index({ month: 1, metric: 1 }, { unique: true });

/** Marketing spend per channel and month, entered by the team (stored in USD, original amount kept). */
@Schema({ collection: 'growth_spend', timestamps: true })
export class GrowthSpend {
  @Prop({ type: String, required: true }) month: string;
  @Prop({ type: String, required: true }) channel: string;
  @Prop({ type: String, default: '' }) campaign: string;
  @Prop({ type: Number, required: true }) amount: number;
  @Prop({ type: String, required: true }) currency: string;
  @Prop({ type: Number, required: true }) amountUSD: number;
  @Prop({ type: String, default: '' }) note: string;
  @Prop({ type: String, default: null }) enteredBy: string | null;
}
export const GrowthSpendSchema = SchemaFactory.createForClass(GrowthSpend);
GrowthSpendSchema.index({ month: 1, channel: 1 });

/** One settings document: who gets the weekly report and alerts, alert sensitivity, payment-cost assumptions. */
@Schema({ collection: 'growth_settings', timestamps: true })
export class GrowthSettings {
  @Prop({ type: String, default: 'default', unique: true }) key: string;
  @Prop({ type: [String], default: [] }) reportRecipients: string[];
  @Prop({ type: [String], default: [] }) alertRecipients: string[];
  @Prop({ type: Boolean, default: true }) weeklyReport: boolean;
  @Prop({ type: Boolean, default: true }) alertsEnabled: boolean;
  @Prop({ type: Boolean, default: true }) alertEmails: boolean;
  /** Fee of bank transfers / JazzCash / Easypaisa / cash on delivery, as % of their GMV (Stripe uses its real fees). */
  @Prop({ type: Number, default: 0 }) offlinePaymentCostPercent: number;
  /** Card fee estimate used only when no Stripe fee data has been synced for the period. */
  @Prop({ type: Number, default: 3.5 }) cardPaymentCostPercent: number;
  @Prop({ type: MSchema.Types.Mixed, default: {} }) thresholds: Record<string, number>;
  @Prop({ type: MSchema.Types.Mixed, default: {} }) mutedUntil: Record<string, string>;
}
export const GrowthSettingsSchema = SchemaFactory.createForClass(GrowthSettings);

/** A warning raised by the hourly check; stays open until it recovers or someone resolves it. */
@Schema({ collection: 'growth_alerts', timestamps: true })
export class GrowthAlert {
  @Prop({ type: String, required: true }) kind: string;
  /** Same kind + subject = same alert (e.g. one per quiet seller). */
  @Prop({ type: String, required: true }) key: string;
  @Prop({ type: String, enum: ['warning', 'critical'], default: 'warning' }) severity: string;
  @Prop({ type: String, required: true }) title: string;
  @Prop({ type: String, default: '' }) detail: string;
  @Prop({ type: Number, default: null }) observed: number | null;
  @Prop({ type: Number, default: null }) expected: number | null;
  @Prop({ type: String, enum: ['open', 'resolved'], default: 'open' }) status: string;
  @Prop({ type: Date, required: true }) firstAt: Date;
  @Prop({ type: Date, required: true }) lastAt: Date;
  @Prop({ type: Date, default: null }) resolvedAt: Date | null;
  @Prop({ type: String, default: null }) resolvedBy: string | null;
}
export const GrowthAlertSchema = SchemaFactory.createForClass(GrowthAlert);
GrowthAlertSchema.index({ status: 1, lastAt: -1 });
GrowthAlertSchema.index({ key: 1, status: 1 });
