/* eslint-disable prettier/prettier */
import type { OutboxKind } from './email-alerts.schemas';

/**
 * How many alert e-mails may still go out. Provider limit (Brevo free = 300 per rolling 24 h) minus the headroom kept for
 * OTP / order e-mails, minus what alerts already sent in the last 24 h. Never negative.
 */
export function alertBudget(dailyCap: number, reserve: number, sentLast24h: number): { allowed: number; remaining: number } {
  const cap = Math.max(0, Math.floor(Number(dailyCap) || 0));
  const keep = Math.min(cap, Math.max(0, Math.floor(Number(reserve) || 0)));
  const allowed = cap - keep;
  return { allowed, remaining: Math.max(0, allowed - Math.max(0, Math.floor(sentLast24h))) };
}

/** Retry delay after a failed send: 5 min, 15 min, 1 h, 3 h, 6 h. */
export function backoffMs(attempts: number): number {
  const steps = [5, 15, 60, 180, 360];
  return steps[Math.min(Math.max(attempts, 1), steps.length) - 1] * 60_000;
}
export const MAX_ATTEMPTS = 6;

/** A pending mail older than this is too stale to be useful; it becomes `expired` (counted + visible in the admin queue). */
export const EXPIRY_MS: Record<OutboxKind, number> = {
  search_alert: 3 * 24 * 3600_000,
  course_announcement: 3 * 24 * 3600_000,
  // Weekly mail: still useful until the next one goes out.
  subscriber_digest: 6 * 24 * 3600_000,
  buyer_digest: 6 * 24 * 3600_000,
  seller_digest: 6 * 24 * 3600_000,
};

export type AlertSwitch = 'buyerSearchAlerts' | 'subscriberDigest' | 'sellerDigest';
/** Which admin switch controls which kind of mail. */
export const KIND_SWITCH: Record<OutboxKind, AlertSwitch> = {
  search_alert: 'buyerSearchAlerts',
  course_announcement: 'buyerSearchAlerts', // same "buyer alerts" family switch
  subscriber_digest: 'subscriberDigest',
  buyer_digest: 'subscriberDigest',
  seller_digest: 'sellerDigest',
};

/** Lower number = sent first when the day's budget is tight. */
export const KIND_PRIORITY: Record<OutboxKind, number> = {
  search_alert: 1,
  course_announcement: 2,
  seller_digest: 3,
  subscriber_digest: 3, // people who explicitly subscribed come before anything default-on
  buyer_digest: 4,
};

/** Rate-limit: every number the admin can set is clamped to a sane range (the DTO also validates). */
export function clampSetting(n: unknown, min: number, max: number, fallback: number): number {
  const v = Number(n);
  if (!Number.isFinite(v)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(v)));
}
