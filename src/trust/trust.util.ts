/* eslint-disable prettier/prettier */
import { BadRequestException } from '@nestjs/common';
import { normalizeE164 } from '../phone-verification/phone-otp.util';

// Pure Trust & Safety rules (no Nest/Mongo), so the scoring and settings maths are unit-tested in isolation.

export const TRUST_LEVELS = ['low', 'medium', 'high', 'blocked'] as const;
export type TrustLevel = (typeof TRUST_LEVELS)[number];
export const LEVEL_RANK: Record<TrustLevel, number> = { low: 0, medium: 1, high: 2, blocked: 3 };
export const LEVEL_LABEL: Record<TrustLevel, string> = { low: 'Low risk', medium: 'Medium risk', high: 'High risk', blocked: 'Blocked' };

/** Points each signal adds to a cash-on-delivery order's risk score (0-100). */
export interface TrustWeights {
  refusal: number;            // per refused / returned / failed COD parcel in the past (capped at 2 parcels)
  unverifiedPhone: number;
  newAccount: number;         // account younger than newAccountDays
  firstOrder: number;
  largeOrder: number;         // first order above largeFirstOrderPKR, or 3x the buyer's biggest delivered order
  sharedPhone: number;        // the phone is on sharedPhoneAccounts+ accounts
  velocity: number;           // velocityOrders+ COD orders in the last 24 hours
  weakAddress: number;
}

export interface TrustSettings {
  enabled: boolean;
  weights: TrustWeights;
  /** Score from which an order is medium / high risk. */
  thresholds: { medium: number; high: number };
  /** What each level asks for. Low never asks for anything; blocked never sees cash on delivery. */
  actions: { medium: { otp: boolean; hold: boolean }; high: { otp: boolean; hold: boolean } };
  /** Buyers are blocked from cash on delivery after this many refused parcels (0 = never automatically). */
  autoBlockRefusals: number;
  newAccountDays: number;
  largeFirstOrderPKR: number;
  sharedPhoneAccounts: number;
  velocityOrders: number;
  /** Held orders still waiting after this many hours are flagged to the team again (0 = no reminder). */
  holdReminderHours: number;
  payout: {
    /** Bank details changed this many days or fewer before a payout. */
    bankChangeDays: number;
    /** Share of the seller's orders refunded in the last 30 days that flags a payout. */
    refundRate: number;
    /** Share cancelled in the last 30 days that flags a payout. */
    cancelRate: number;
    /** Minimum orders in 30 days before rates count. */
    minOrders: number;
  };
  /** Advance payment: risky COD buyers pay part online before the order is released; the rest is cash on delivery. */
  advance: {
    enabled: boolean;
    /** Levels that pay an advance instead of being held for a call. */
    levels: ('medium' | 'high')[];
    /** Share of the order (items + delivery) paid up front. */
    percent: number;
    /** At least this much (PKR), so small orders still cover a return trip. */
    minPKR: number;
    /** Unpaid after this many hours: the order is cancelled. */
    payWithinHours: number;
    /** Refused or returned parcel: the advance is kept to cover delivery (otherwise refunded). */
    keepOnRefusal: boolean;
  };
  approvals: {
    /** Every payout needs a second approver. */
    payoutAll: boolean;
    /** Refunds from this amount (PKR equivalent) need a second approver; 0 = every refund. */
    refundMinPKR: number;
    /** Owners need a second approver too (only when another person who can approve exists). */
    ownersToo: boolean;
  };
}

export const DEFAULT_TRUST_SETTINGS: TrustSettings = {
  enabled: true,
  weights: { refusal: 30, unverifiedPhone: 20, newAccount: 10, firstOrder: 10, largeOrder: 15, sharedPhone: 20, velocity: 20, weakAddress: 10 },
  thresholds: { medium: 25, high: 50 },
  actions: { medium: { otp: true, hold: false }, high: { otp: true, hold: true } },
  autoBlockRefusals: 3,
  newAccountDays: 7,
  largeFirstOrderPKR: 15000,
  sharedPhoneAccounts: 3,
  velocityOrders: 3,
  holdReminderHours: 12,
  payout: { bankChangeDays: 7, refundRate: 0.2, cancelRate: 0.3, minOrders: 5 },
  advance: { enabled: true, levels: ['high'], percent: 20, minPKR: 300, payWithinHours: 24, keepOnRefusal: true },
  approvals: { payoutAll: true, refundMinPKR: 20000, ownersToo: true },
};

/** What we know about the buyer and this order when scoring it. */
export interface BuyerSignals {
  blocked: string | null;      // why the buyer is blocked (blocklist match / auto block / manual), or null
  trusted: boolean;            // staff marked the buyer as trusted: score stays low
  refusals: number;
  phoneVerified: boolean;
  accountAgeDays: number | null;
  deliveredOrders: number;
  orderValuePKR: number;
  biggestDeliveredPKR: number;
  phoneAccounts: number;       // accounts using this phone (including the buyer)
  codOrders24h: number;        // the buyer's COD orders in the last 24 hours (not counting this one)
  addressWeak: boolean;
}

export interface RiskReason { code: string; points: number; text: string }
export interface RiskAssessment { score: number; level: TrustLevel; reasons: RiskReason[]; otp: boolean; hold: boolean }

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const pkr = (n: number) => `PKR ${Math.round(n).toLocaleString('en-US')}`;

/** Scores one COD order. Reasons are written for staff and sellers, without naming other stores. */
export function scoreBuyer(s: BuyerSignals, cfg: TrustSettings = DEFAULT_TRUST_SETTINGS): RiskAssessment {
  if (s.blocked) return { score: 100, level: 'blocked', reasons: [{ code: 'blocked', points: 100, text: s.blocked }], otp: false, hold: false };
  const w = cfg.weights;
  const reasons: RiskReason[] = [];
  const add = (code: string, points: number, text: string) => { if (points > 0) reasons.push({ code, points, text }); };
  if (s.refusals > 0) add('refusals', w.refusal * Math.min(s.refusals, 2), `${plural(s.refusals, 'cash-on-delivery parcel')} refused or returned before`);
  if (!s.phoneVerified) add('unverified_phone', w.unverifiedPhone, 'Phone number not verified');
  if (s.accountAgeDays !== null && s.accountAgeDays < cfg.newAccountDays) add('new_account', w.newAccount, `Account created ${s.accountAgeDays < 1 ? 'today' : `${plural(Math.floor(s.accountAgeDays), 'day')} ago`}`);
  if (s.deliveredOrders === 0) {
    add('first_order', w.firstOrder, 'No delivered orders yet');
    if (cfg.largeFirstOrderPKR > 0 && s.orderValuePKR > cfg.largeFirstOrderPKR) add('large_order', w.largeOrder, `First order is large (${pkr(s.orderValuePKR)})`);
  } else if (s.biggestDeliveredPKR > 0 && s.orderValuePKR > s.biggestDeliveredPKR * 3) {
    add('large_order', w.largeOrder, `Order is more than 3× the buyer's biggest delivered order (${pkr(s.biggestDeliveredPKR)})`);
  }
  if (cfg.sharedPhoneAccounts > 0 && s.phoneAccounts >= cfg.sharedPhoneAccounts) add('shared_phone', w.sharedPhone, `Phone number used by ${s.phoneAccounts} accounts`);
  if (cfg.velocityOrders > 0 && s.codOrders24h + 1 >= cfg.velocityOrders) add('velocity', w.velocity, `${plural(s.codOrders24h + 1, 'cash-on-delivery order')} in 24 hours`);
  if (s.addressWeak) add('weak_address', w.weakAddress, 'Delivery address looks incomplete');
  let score = Math.min(100, reasons.reduce((t, r) => t + r.points, 0));
  // A buyer staff trust keeps their history visible but is never stopped.
  if (s.trusted) score = Math.min(score, Math.max(0, cfg.thresholds.medium - 1));
  const level: TrustLevel = score >= cfg.thresholds.high ? 'high' : score >= cfg.thresholds.medium ? 'medium' : 'low';
  const act = level === 'high' ? cfg.actions.high : level === 'medium' ? cfg.actions.medium : { otp: false, hold: false };
  return { score, level, reasons: reasons.sort((a, b) => b.points - a.points), otp: act.otp, hold: act.hold };
}

/** Applies a store's own COD rules on top of Edudeen's assessment. */
export interface StoreCodRules { maxCodPKR: number | null; blockFrom: 'medium' | 'high' | null; alwaysOtp: boolean }
export const DEFAULT_STORE_COD_RULES: StoreCodRules = { maxCodPKR: null, blockFrom: null, alwaysOtp: false };

export function applyStoreRules(a: RiskAssessment, rules: StoreCodRules | null | undefined, packagePKR: number): { allowed: boolean; reason: string | null; otp: boolean } {
  const r = rules ?? DEFAULT_STORE_COD_RULES;
  if (a.level === 'blocked') return { allowed: false, reason: 'Cash on delivery is not available for this account. Please pay online.', otp: false };
  if (r.maxCodPKR && packagePKR > r.maxCodPKR) return { allowed: false, reason: `This store accepts cash on delivery up to ${pkr(r.maxCodPKR)}. Please pay online.`, otp: a.otp };
  if (r.blockFrom && LEVEL_RANK[a.level] >= LEVEL_RANK[r.blockFrom]) return { allowed: false, reason: 'This store asks for online payment on this order.', otp: a.otp };
  return { allowed: true, reason: null, otp: a.otp || r.alwaysOtp };
}

export function normaliseStoreRules(body: any): StoreCodRules {
  const max = body?.maxCodPKR === null || body?.maxCodPKR === undefined || body?.maxCodPKR === '' ? null : Number(body.maxCodPKR);
  if (max !== null && (!Number.isFinite(max) || max < 0 || max > 10_000_000)) throw new BadRequestException('Enter a valid cash-on-delivery limit, or leave it empty');
  const blockFrom = body?.blockFrom === 'medium' || body?.blockFrom === 'high' ? body.blockFrom : null;
  return { maxCodPKR: max ? Math.round(max) : null, blockFrom, alwaysOtp: body?.alwaysOtp === true };
}

// ── blocklist ─────────────────────────────────────────────────────────────────

export const BLOCK_KINDS = ['phone', 'email', 'address'] as const;
export type BlockKind = (typeof BLOCK_KINDS)[number];

/** One canonical form per kind, so "0300-1234567" and "+92 300 1234567" match the same entry. */
export function blockKey(kind: BlockKind, raw: unknown): string | null {
  const v = typeof raw === 'string' ? raw.trim() : '';
  if (!v) return null;
  if (kind === 'phone') return normalizeE164(v);
  if (kind === 'email') return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? v.toLowerCase() : null;
  const a = addressKey(v);
  return a.length >= 8 ? a : null;
}

/** Lower-case letters and digits only: catches the same address written with different spacing or commas. */
export function addressKey(raw: unknown): string {
  return String(raw ?? '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9؀-ۿ]+/g, '');
}

/** A delivery address too short to find: no house/street detail, or under 12 letters and digits. */
export function isWeakAddress(line: unknown): boolean {
  const s = String(line ?? '').trim();
  return addressKey(s).length < 12 || !/\d/.test(s);
}

// ── settings ─────────────────────────────────────────────────────────────────

const num = (v: unknown, dflt: number, min: number, max: number, label: string) => {
  if (v === undefined || v === null || v === '') return dflt;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw new BadRequestException(`${label} must be between ${min} and ${max}`);
  return n;
};

/** Merges a partial update into the current settings, checking every number. */
export function normaliseSettings(body: any, current: TrustSettings = DEFAULT_TRUST_SETTINGS): TrustSettings {
  const b = body ?? {};
  const w = { ...current.weights };
  for (const k of Object.keys(DEFAULT_TRUST_SETTINGS.weights) as (keyof TrustWeights)[]) {
    if (b.weights && k in b.weights) w[k] = Math.round(num(b.weights[k], current.weights[k], 0, 100, `Points for ${k}`));
  }
  const medium = Math.round(num(b.thresholds?.medium, current.thresholds.medium, 1, 99, 'Medium-risk score'));
  const high = Math.round(num(b.thresholds?.high, current.thresholds.high, 2, 100, 'High-risk score'));
  if (high <= medium) throw new BadRequestException('The high-risk score must be above the medium-risk score');
  const act = (lvl: 'medium' | 'high') => ({
    otp: typeof b.actions?.[lvl]?.otp === 'boolean' ? b.actions[lvl].otp : current.actions[lvl].otp,
    hold: typeof b.actions?.[lvl]?.hold === 'boolean' ? b.actions[lvl].hold : current.actions[lvl].hold,
  });
  const p = b.payout ?? {};
  const ap = b.approvals ?? {};
  const ad = b.advance ?? {};
  const levels = Array.isArray(ad.levels) ? [...new Set(ad.levels.filter((l: unknown) => l === 'medium' || l === 'high'))] as ('medium' | 'high')[] : current.advance.levels;
  return {
    enabled: typeof b.enabled === 'boolean' ? b.enabled : current.enabled,
    weights: w,
    thresholds: { medium, high },
    actions: { medium: act('medium'), high: act('high') },
    autoBlockRefusals: Math.round(num(b.autoBlockRefusals, current.autoBlockRefusals, 0, 20, 'Automatic block after refusals')),
    newAccountDays: Math.round(num(b.newAccountDays, current.newAccountDays, 0, 365, 'New account days')),
    largeFirstOrderPKR: Math.round(num(b.largeFirstOrderPKR, current.largeFirstOrderPKR, 0, 10_000_000, 'Large first order')),
    sharedPhoneAccounts: Math.round(num(b.sharedPhoneAccounts, current.sharedPhoneAccounts, 0, 50, 'Shared phone accounts')),
    velocityOrders: Math.round(num(b.velocityOrders, current.velocityOrders, 0, 50, 'Orders in 24 hours')),
    holdReminderHours: Math.round(num(b.holdReminderHours, current.holdReminderHours, 0, 720, 'Hold reminder hours')),
    payout: {
      bankChangeDays: Math.round(num(p.bankChangeDays, current.payout.bankChangeDays, 0, 90, 'Bank change days')),
      refundRate: pctIn(p.refundRate, current.payout.refundRate, 'Refund rate'),
      cancelRate: pctIn(p.cancelRate, current.payout.cancelRate, 'Cancel rate'),
      minOrders: Math.round(num(p.minOrders, current.payout.minOrders, 0, 1000, 'Minimum orders')),
    },
    advance: {
      enabled: typeof ad.enabled === 'boolean' ? ad.enabled : current.advance.enabled,
      levels,
      percent: Math.round(num(ad.percent, current.advance.percent, 5, MAX_ADVANCE_PERCENT, 'Advance percentage')),
      minPKR: Math.round(num(ad.minPKR, current.advance.minPKR, 0, 1_000_000, 'Minimum advance')),
      payWithinHours: Math.round(num(ad.payWithinHours, current.advance.payWithinHours, 1, 168, 'Hours to pay the advance')),
      keepOnRefusal: typeof ad.keepOnRefusal === 'boolean' ? ad.keepOnRefusal : current.advance.keepOnRefusal,
    },
    approvals: {
      payoutAll: typeof ap.payoutAll === 'boolean' ? ap.payoutAll : current.approvals.payoutAll,
      refundMinPKR: Math.round(num(ap.refundMinPKR, current.approvals.refundMinPKR, 0, 100_000_000, 'Refund approval amount')),
      ownersToo: typeof ap.ownersToo === 'boolean' ? ap.ownersToo : current.approvals.ownersToo,
    },
  };
}

/** Rates arrive as 0.2 or as 20 (percent): anything above 1 is read as a percentage. */
function pctIn(v: unknown, dflt: number, label: string): number {
  if (v === undefined || v === null || v === '') return dflt;
  let n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new BadRequestException(`${label} must be a percentage`);
  if (n > 1) n /= 100;
  if (n > 1) throw new BadRequestException(`${label} must be at most 100%`);
  return Math.round(n * 1000) / 1000;
}

/** Deep-fills a stored settings document with defaults for fields added later. */
export function withDefaults(stored: any): TrustSettings {
  const d = DEFAULT_TRUST_SETTINGS;
  if (!stored) return JSON.parse(JSON.stringify(d));
  return {
    ...d, ...stored,
    weights: { ...d.weights, ...(stored.weights ?? {}) },
    thresholds: { ...d.thresholds, ...(stored.thresholds ?? {}) },
    actions: { medium: { ...d.actions.medium, ...(stored.actions?.medium ?? {}) }, high: { ...d.actions.high, ...(stored.actions?.high ?? {}) } },
    payout: { ...d.payout, ...(stored.payout ?? {}) },
    advance: { ...d.advance, ...(stored.advance ?? {}) },
    approvals: { ...d.approvals, ...(stored.approvals ?? {}) },
  };
}

// ── payout risk ─────────────────────────────────────────────────────────────

export interface SellerSignals {
  bankChangedDaysAgo: number | null;
  orders30: number;
  refunded30: number;
  cancelled30: number;
  bankSharedWithStores: number; // other stores using the same account number
  selfOrders30: number;         // orders where the buyer's phone/email is the seller's
}

export function payoutFlags(s: SellerSignals, cfg: TrustSettings = DEFAULT_TRUST_SETTINGS): RiskReason[] {
  const out: RiskReason[] = [];
  const p = cfg.payout;
  if (s.bankChangedDaysAgo !== null && s.bankChangedDaysAgo <= p.bankChangeDays) out.push({ code: 'bank_changed', points: 0, text: `Bank details changed ${s.bankChangedDaysAgo < 1 ? 'today' : `${plural(Math.floor(s.bankChangedDaysAgo), 'day')} ago`}` });
  if (s.orders30 >= p.minOrders && s.orders30 > 0) {
    const rr = s.refunded30 / s.orders30;
    const cr = s.cancelled30 / s.orders30;
    if (rr >= p.refundRate) out.push({ code: 'refund_rate', points: 0, text: `${Math.round(rr * 100)}% of orders refunded in 30 days (${s.refunded30} of ${s.orders30})` });
    if (cr >= p.cancelRate) out.push({ code: 'cancel_rate', points: 0, text: `${Math.round(cr * 100)}% of orders cancelled in 30 days (${s.cancelled30} of ${s.orders30})` });
  }
  if (s.bankSharedWithStores > 0) out.push({ code: 'shared_bank', points: 0, text: `Same bank account as ${plural(s.bankSharedWithStores, 'other store')}` });
  if (s.selfOrders30 > 0) out.push({ code: 'self_orders', points: 0, text: `${plural(s.selfOrders30, 'order')} placed with the seller's own phone or email` });
  return out;
}

/** Does this money action need a second approver? */
export function needsApproval(kind: 'payout' | 'refund', amountPKR: number, cfg: TrustSettings = DEFAULT_TRUST_SETTINGS): boolean {
  if (kind === 'payout') return cfg.approvals.payoutAll;
  return amountPKR >= cfg.approvals.refundMinPKR;
}

/** What a seller sees about one order's risk: level and plain reasons (never other stores' names). */
export function trustSellerView(order: any): { level: string; score: number; label: string; reasons: string[]; phoneVerified: boolean } | null {
  const t = order?.trustRisk;
  if (!t) return null;
  return { level: t.level, score: t.score, label: LEVEL_LABEL[t.level as TrustLevel] ?? t.level, reasons: (t.reasons ?? []).map((r: any) => r.text), phoneVerified: !!t.phoneVerified };
}

// ── advance payment ───────────────────────────────────────────────────────────

/** Never more than half: the rider/courier always has cash left to collect, so the delivery path stays the same. */
export const MAX_ADVANCE_PERCENT = 50;

/** Does this assessment ask for an advance (instead of a hold)? */
export function needsAdvance(level: TrustLevel, cfg: TrustSettings = DEFAULT_TRUST_SETTINGS): boolean {
  return cfg.advance.enabled && (cfg.advance.levels as string[]).includes(level);
}

/**
 * The advance for an order worth `totalPKR`: percent of it, at least minPKR, never more than half.
 * Whole rupees. 0 when the order is too small to take one.
 */
export function advanceAmountPKR(totalPKR: number, cfg: TrustSettings = DEFAULT_TRUST_SETTINGS): number {
  if (!(totalPKR > 0)) return 0;
  const cap = Math.floor((totalPKR * MAX_ADVANCE_PERCENT) / 100);
  const want = Math.max(Math.round((totalPKR * cfg.advance.percent) / 100), cfg.advance.minPKR);
  return Math.max(0, Math.min(want, cap));
}

/** Splits an advance over packages in proportion to the cash due on each (whole units; the last takes the rounding). */
export function allocateAdvance(total: number, dues: { key: string; due: number }[]): { key: string; amount: number }[] {
  const sum = dues.reduce((s, d) => s + Math.max(0, d.due), 0);
  if (!(total > 0) || !(sum > 0)) return dues.map((d) => ({ key: d.key, amount: 0 }));
  let left = Math.round(total);
  return dues.map((d, i) => {
    const amount = i === dues.length - 1 ? left : Math.min(left, Math.round((total * Math.max(0, d.due)) / sum));
    left -= amount;
    return { key: d.key, amount };
  });
}

/** Cash the rider/courier collects for a package once an advance was paid on it. */
export function cashAfterAdvance(due: number, advancePaid: number | null | undefined): number {
  return Math.max(0, Math.round(due - (Number(advancePaid) > 0 ? Number(advancePaid) : 0)));
}
