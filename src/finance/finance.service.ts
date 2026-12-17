/* eslint-disable prettier/prettier */
import { managedCommissionRate } from '../managed-stores/managed-stores.util';
import { Injectable, NotFoundException, BadRequestException, ConflictException, ServiceUnavailableException, Logger, Optional } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection, ClientSession, isValidObjectId, Types } from 'mongoose';
import { DEFAULT_PREMIUM_TERMS, PREMIUM_MAX_PERCENT, PREMIUM_MIN_PERCENT, premiumLinePrice, premiumPercentFor } from '../premium/premium.util';
import { PremiumEntitlementsService } from '../premium/premium-entitlements.service';
import { offsetDescription, settlementStatus } from '../dispatch/pickup-settlement.util';
import { DatabaseService } from 'src/database/databaseservice';
import { RequestPayoutDto } from './dto/request-payout.dto';
import { AddPayoutMethodDto } from './dto/add-payout-method.dto';
import { UpdatePayoutScheduleDto } from './dto/update-payout-schedule.dto';
import { ActivityLogService } from 'src/activity-log/activity-log.service';
import { round } from 'src/common/number.util';
import { verifyStoreExists, verifyStoreOwnershipStrict } from 'src/common/store-ownership.util';
import { CommissionRulesService } from 'src/commission-rules/commission-rules.service';
import { AdminConfigService } from 'src/admin-config/admin-config.service';
import { ExchangeRateService } from 'src/exchange-rate/exchange-rate.service';
import { TrustService } from '../trust/trust.service';
import { NotificationsService } from 'src/notifications/notifications.service';
import { NOTIFICATION_TYPES } from 'src/notifications/notification.types';
import { KYC_PAYOUT_BLOCK_MESSAGE } from 'src/kyc/kyc.util';

import { clampInt, csvCell, csvLine, parseDateParam } from 'src/common/query-safety.util';
import { encryptSeoCredential, decryptSeoCredential } from 'src/common/seo-token-encryption.util';
import { encryptionKeyCandidates } from 'src/common/encryption-keys';
import {
  GIFT_CARD_REF_TYPE, creditableOnCard, feeItemsWithGiftCard, giftCardCreditKey, giftCardFee, giftCardReversalKey,
  giftCardShareOfPackage, packagePayoutBasis, reversalPortion,
} from './gift-card-credit.util';
import { SCHEDULED_FREQUENCIES, nextPayoutDate, resolveNextPayout, earliestRelease, buildStatementLines, statementCsv, lineStatusText, type LedgerTx } from './seller-earnings.util';

/** Keys the account-number encryption may use, most preferred first. Always has JWT_SECRET to fall back on, so saving a payout method never fails just because a dedicated key was not configured; decryption tries every candidate so adding a dedicated key later does not strand existing data. */
const accountKeyCandidates = () => encryptionKeyCandidates();
const encryptAccountNumber = (plain: string) => {
  const [key] = accountKeyCandidates();
  if (!key) throw new BadRequestException('Server encryption key is not configured — contact support.');
  return encryptSeoCredential(plain, key);
};
const decryptAccountNumber = (payload: string) => {
  for (const key of accountKeyCandidates()) { try { return decryptSeoCredential(payload, key); } catch { /* try the next key */ } }
  throw new Error('undecryptable');
};
// ── Platform fee constants ───────────────────────────────────────────────────
export const PLATFORM_FEE_RATE       = 0.08;   // 8% per sale — last-resort fallback, see CommissionRulesService
export const PAYMENT_PROCESSING_RATE = 0.029;  // 2.9%
export const PAYMENT_PROCESSING_FIXED = 0.30;  // $0.30 per transaction
export const CLEARING_BATCH_SIZE     = 500;    // sale rows read per round by processClearingBalances
export const CLEARING_DAYS           = 3;     // default — non-card rails (manual bank transfer, COD)
// Card-funded (Stripe) sales carry real chargeback exposure that can
// surface weeks after the charge — a Pakistani bank-transfer payment has no
// equivalent reversal mechanism once sent. Holding card-funded proceeds
// longer before they become payout-eligible is the direct mitigation for
// "chargeback arrives after the seller has already been paid out".
export const CLEARING_DAYS_CARD      = 14;
/** True when the buyer paid CASH to the seller's own courier (Cash on Delivery
 *  in 'seller' fulfillment — every store unless it opted into platform
 *  fulfillment). The platform never receives that money, so the seller's ledger
 *  must be DEBITED the commission, never credited the sale (see
 *  `recordSale`). A missing `fulfillmentMode` means 'seller' (all pre-existing
 *  orders). */
export function isSellerCollectedCod(paymentType: string | null | undefined, sellerOrder: { fulfillmentMode?: string | null } | null | undefined): boolean {
  return paymentType === 'cash_on_delivery' && sellerOrder?.fulfillmentMode !== 'platform';
}

/** Who handles the CASH of a sub-order: its snapshotted COD collector, else (old orders) the fulfillment mode,
 *  else 'seller'. Use this wherever the cash side matters; shipping permissions keep using `fulfillmentMode`. */
export function cashMode(so: { codCollector?: string | null; fulfillmentMode?: string | null } | null | undefined): 'seller' | 'platform' {
  const m = so?.codCollector ?? so?.fulfillmentMode ?? 'seller';
  return m === 'platform' ? 'platform' : 'seller';
}

/** The shipping line a store is credited for a sub-order, in the seller's settlement currency.
 *  Only a store that ships its own physical orders ('seller' fulfillment) is paid for shipping, and only
 *  when the platform collected that money (card / bank transfer): on COD the seller's courier collects
 *  the shipping cash along with the sale, and when the platform ships ('platform') it keeps the fee. */
export function shippingCreditFor(
  order: { paymentType?: string | null },
  sellerOrder: { fulfillmentType?: string | null; fulfillmentMode?: string | null; settlementShippingFee?: number | null },
): number {
  if (sellerOrder.fulfillmentType !== 'physical') return 0;
  if (sellerOrder.fulfillmentMode === 'platform') return 0;
  // Edudeen's courier delivers and keeps the delivery charge (+ COD fee) on its own COD packages.
  if (order.paymentType === 'cash_on_delivery' && (sellerOrder as any).codCollector === 'platform') return 0;
  if (order.paymentType === 'cash_on_delivery') return 0;
  return sellerOrder.settlementShippingFee ?? 0;
}

export const SALE_CREDIT_MAX_ATTEMPTS = 10;

/** Everything recordSale needs — also the payload stored on the sale-credit job. */
export interface SaleCreditArgs {
  storeId: string; sellerId: string; orderId: string; saleAmount: number; description: string;
  platformSponsoredUSD?: number; campaignId?: string | null; currency?: string; paymentMethodType?: string;
  fulfillmentMode?: string | null; shippingCredit?: number; feeItems?: FeeItem[]; fxSnapshots?: any[];
}

/** One sold line, as the platform-fee computation needs it. `type` is the order item's fulfilment type
 *  ('physical' or 'digital' — educational/course items are stored as 'digital'). */
export interface FeeItem {
  type: string; totalPrice: number; quantity: number;
  /** Premium sale line (R4): the platform fee is THIS percent of the line's seller-side sale value, replacing the per-type fee. */
  feePercent?: number | null;
}

/** The sold lines of a sub-order, for the per-product-type platform fee. Shipping is never part of it.
 *  When the order has Premium lines, every line's weight is its seller-side sale value (price paid + the part the
 *  platform funded), so the premium fee is charged on what the seller is credited, not on what the buyer paid. */
export function feeItemsFor(sellerOrder: { items?: Array<{
  type?: string | null; totalPrice?: number | null; quantity?: number | null; premiumFeePercent?: number | null;
  premiumPlatformDiscountUSD?: number | null; campaignSponsorType?: string | null; campaignDiscountUSD?: number | null;
  couponSponsorType?: string | null; couponDiscountUSD?: number | null;
}> | null } | null | undefined): FeeItem[] {
  const items = sellerOrder?.items ?? [];
  const hasPremium = items.some((i) => typeof i.premiumFeePercent === 'number');
  return items.map((i) => {
    const sponsored = hasPremium
      ? (i.campaignSponsorType === 'platform' ? Number(i.campaignDiscountUSD ?? 0) : 0)
        + (i.couponSponsorType === 'platform' ? Number(i.couponDiscountUSD ?? 0) : 0)
        + Number(i.premiumPlatformDiscountUSD ?? 0)
      : 0;
    return {
      type: i.type === 'physical' ? 'physical' : 'digital',
      totalPrice: Number(i.totalPrice ?? 0) + sponsored,
      quantity: Number(i.quantity ?? 1),
      ...(typeof i.premiumFeePercent === 'number' ? { feePercent: i.premiumFeePercent } : {}),
    };
  });
}

function clearingDaysForRail(paymentMethodType: string): number {
  return paymentMethodType === 'stripe' ? CLEARING_DAYS_CARD : CLEARING_DAYS;
}
const ESTIMATED_TAX_RATE      = 0.15;   // 15% estimate shown in UI
export const EXPORT_ROW_CAP   = 5000;   // CSV exports stop here and say so in the file
export const MANUAL_PAYOUT_MAX = 10_000_000; // sanity ceiling for one admin-issued payout (also @Max on the DTO)
export const MANUAL_PAYOUT_CURRENCIES = ['USD', 'PKR'];

/** Currency-aware amount formatting for CSV export — every other currency-agnostic $-literal in this file was a latent multi-currency bug waiting to happen; this is the one shared spot so it can't drift per call site. */
function amountFmt(n: number, currency: string): string {
  return currency === 'PKR' ? `PKR ${n.toFixed(2)}` : `$${n.toFixed(2)}`;
}

@Injectable()
export class FinanceService {
  private readonly logger = new Logger(FinanceService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly activityLogService: ActivityLogService,
    private readonly commissionRulesService: CommissionRulesService,
    private readonly adminConfigService: AdminConfigService,
    private readonly notificationsService: NotificationsService,
    @InjectConnection() private readonly connection: Connection,
    @Optional() private readonly exchangeRateService?: ExchangeRateService,
    @Optional() private readonly premiumEntitlements?: PremiumEntitlementsService,
    @Optional() private readonly trust?: TrustService,
  ) {}

  // ── Shorthand repo getters ───────────────────────────────────────────────

  private get balanceModel()   { return this.db.repositories.sellerBalanceModel; }
  private get txModel()        { return this.db.repositories.transactionModel; }
  private get payoutModel()    { return this.db.repositories.payoutModel; }
  private get methodModel()    { return this.db.repositories.payoutMethodModel; }
  private get scheduleModel()  { return this.db.repositories.payoutScheduleModel; }
  private get taxModel()       { return this.db.repositories.taxReportModel; }
  private get storeModel()     { return this.db.repositories.storeModel; }
  private get sellerModel()    { return this.db.repositories.sellerModel; }

  // ── Helpers ──────────────────────────────────────────────────────────────

  private round(n: number) { return round(n); }

  /**
   * Every multi-document ledger mutation (balance + transaction rows, or
   * balance + payout + transaction rows) runs inside a real Mongo session
   * transaction — a crash or error partway through rolls the whole write
   * back instead of leaving a balance updated with no matching ledger entry
   * (or vice versa). MongoDB Atlas is always a replica set, so transactions
   * are available in every environment this API runs in.
   */
  private async withTransaction<T>(fn: (session: ClientSession) => Promise<T>): Promise<T> {
    return this.connection.transaction(fn);
  }

  private async verifyStoreOwnership(sellerId: string, storeId: string) {
    return verifyStoreOwnershipStrict(this.storeModel, storeId, sellerId);
  }

  /** A suspended seller / store is on hold: no payout is paid or auto-created until an admin unsuspends them. */
  private async isPayoutHold(storeId: string, sellerId?: string): Promise<boolean> {
    const store: any = await this.storeModel.findOne({ _id: storeId }).select('status sellerId').lean();
    if (store && store.status === 'suspended') return true;
    const sid = sellerId ?? store?.sellerId;
    if (!sid) return false;
    const seller: any = await this.sellerModel.findOne({ _id: sid }).select('status').lean();
    return seller?.status === 'suspended';
  }

  /** Payouts need an approved identity verification (KYC). Earnings still accrue; only withdrawals wait. */
  private async isKycApproved(sellerId: string | null | undefined): Promise<boolean> {
    if (!sellerId) return false;
    try {
      const seller: any = await this.sellerModel.findOne({ _id: sellerId }).select('kycStatus').lean();
      return seller?.kycStatus === 'approved';
    } catch {
      return false; // e.g. a malformed id: never pay out on doubt
    }
  }

  private async assertKycApproved(sellerId: string | null | undefined, adminFacing = false) {
    if (await this.isKycApproved(sellerId)) return;
    throw new BadRequestException(adminFacing
      ? 'This seller has not completed identity verification (KYC). Approve their KYC first, then pay them.'
      : KYC_PAYOUT_BLOCK_MESSAGE);
  }

  /** Admin-facing equivalent — admins may act on any store, so this only checks the store exists (not who owns it). */
  private async verifyStoreExistsForAdmin(storeId: string) {
    return verifyStoreExists(this.storeModel, storeId);
  }

  /**
   * A store can hold a balance in more than one currency — e.g. USD from
   * Stripe sales and PKR from Pakistan manual-transfer sales — cleared and
   * paid out independently (see SellerBalance.currency). Defaults to 'USD'
   * so every pre-existing caller (all of which predate multi-currency
   * support) keeps behaving exactly as before.
   */
  async getOrCreateBalance(storeId: string, sellerId: string, currency = 'USD', session?: ClientSession) {
    let balance = await this.balanceModel.findOne({ storeId, currency }, null, { session });
    if (!balance) {
      balance = new this.balanceModel({ storeId, sellerId, currency });
      await balance.save({ session });
    }
    return balance;
  }

  private async getOrCreateSchedule(storeId: string, sellerId: string, currency = 'USD') {
    let schedule = await this.scheduleModel.findOne({ storeId, currency });
    if (!schedule) {
      // New schedules follow the platform payout policy (AdminConfig
      // payoutConfig.payoutFrequency — 'monthly' on the 1st by default: the
      // platform collects every payment and settles sellers once a month).
      // Existing schedule documents keep whatever they already have.
      const frequency = await this.adminConfigService.getPayoutFrequency();
      const defaults = { frequency, dayOfWeek: 1, dayOfMonth: 1 };
      schedule = await this.scheduleModel.create({
        storeId, sellerId, currency, ...defaults,
        nextPayoutAt: this.computeNextPayoutDate(defaults),
      });
    }
    return schedule;
  }

  /**
   * Flags (or clears the flag on) a seller balance that's gone negative —
   * typically because a refund/chargeback reversal exceeded what was still
   * held after the seller already withdrew it (see Module 5 of the payout
   * spec: "do not silently fail or ignore this case"). The negative balance
   * itself is the debt — future sales naturally pay it down as
   * `pendingBalance`/`availableBalance` climb back toward zero; this just
   * makes the situation visible to admins (`isFlaggedForReview`) instead of
   * it being a number buried in a list. Mutates `balance` in place; caller
   * is responsible for saving it.
   */
  private reevaluateDebtFlag(balance: any, reason?: string): { justFlagged: boolean; justCleared: boolean } {
    const isNegative = balance.availableBalance < 0 || balance.pendingBalance < 0;
    const wasFlagged = balance.isFlaggedForReview;

    if (isNegative && !wasFlagged) {
      balance.isFlaggedForReview = true;
      balance.flaggedReason = reason ?? 'Available or pending balance went negative';
      balance.flaggedAt = new Date();
      return { justFlagged: true, justCleared: false };
    }
    if (!isNegative && wasFlagged) {
      balance.isFlaggedForReview = false;
      balance.flaggedReason = null;
      balance.flaggedAt = null;
      return { justFlagged: false, justCleared: true };
    }
    return { justFlagged: false, justCleared: false };
  }

  /**
   * Aggregate revenue and fee totals for a date range, scoped to ONE
   * currency — summing USD and PKR transaction amounts together would
   * produce a meaningless number, so every caller must resolve which
   * currency's stats it wants (see `getDashboard`, which now computes this
   * once per currency the store actually holds).
   */
  private async getPeriodStats(storeId: string, from: Date, to: Date, currency: string) {
    const agg = await this.txModel.aggregate([
      { $match: { storeId, currency, status: 'completed', createdAt: { $gte: from, $lte: to } } },
      {
        $group: {
          _id: '$type',
          total: { $sum: { $abs: '$amount' } },
          count: { $sum: 1 },
        },
      },
    ]);
    const stats: Record<string, number> = { sale: 0, fee: 0, refund: 0, payout: 0 };
    for (const row of agg) stats[row._id] = this.round(row.total);
    return stats;
  }

  /** Compute next scheduled payout date from current schedule */
  private computeNextPayoutDate(schedule: any): Date | null {
    // Frequencies other than the known ones (e.g. 'manual') have no next date.
    if (!(SCHEDULED_FREQUENCIES as readonly string[]).includes(schedule?.frequency)) return null;
    return nextPayoutDate(schedule, new Date());
  }

  /**
   * The ONE "next payout" answer used by the overview wallets AND every month of the statement.
   * Computed fresh from the schedule (the stored `nextPayoutAt` can be stale), and null when nothing
   * is payable (available + clearing <= 0). When nothing is available yet, the date is pushed to the
   * first schedule date after the earliest clearing release.
   */
  private async resolveNextPayoutAt(storeId: string, currency: string, schedule: any, balance: any): Promise<Date | null> {
    const available = Number(balance?.availableBalance ?? 0);
    const payable = available + Number(balance?.pendingBalance ?? 0);
    if (!(payable > 0)) return null;
    let notBefore: Date | null = null;
    if (!(available > 0)) {
      try {
        const pending: any[] = await this.txModel.find({ storeId, currency, type: 'sale', status: 'pending' }).select('createdAt metadata.clearingDays').limit(2000).lean();
        notBefore = earliestRelease(pending, CLEARING_DAYS);
      } catch { notBefore = null; }
    }
    let sched = schedule;
    if (!sched?.frequency) sched = { frequency: await this.adminConfigService.getPayoutFrequency().catch(() => 'monthly'), dayOfMonth: 1, dayOfWeek: 1 };
    if (!(SCHEDULED_FREQUENCIES as readonly string[]).includes(sched.frequency)) return null;
    return resolveNextPayout(sched, payable, new Date(), notBefore);
  }

  /** Get quarterly date range for a given year and period */
  private getPeriodDateRange(year: number, period: string): { from: Date; to: Date } {
    const ranges: Record<string, [number, number, number, number]> = {
      q1: [0, 1, 2, 31],
      q2: [3, 4, 5, 30],
      q3: [6, 7, 8, 30],
      q4: [9, 10, 11, 31],
    };
    if (period === 'annual') {
      return { from: new Date(year, 0, 1), to: new Date(year, 11, 31, 23, 59, 59) };
    }
    const [startMonth, , endMonth, endDay] = ranges[period];
    return {
      from: new Date(year, startMonth, 1),
      to: new Date(year, endMonth, endDay, 23, 59, 59),
    };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // DASHBOARD
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Multi-currency wallet dashboard — a store can hold entirely separate
   * balances (USD from Stripe sales, PKR from Pakistan manual-transfer
   * sales), each with its own schedule/default-method/pending-payout, so
   * this returns one `wallets[]` entry per currency the store actually has
   * a balance or schedule document in (defaulting to just `['USD']` for a
   * brand-new store with neither yet) instead of a single flat balance —
   * a PKR-earning seller must never see "$0 available" just because their
   * balance happens to live in a different currency document.
   */
  async getDashboard(sellerId: string, storeId: string) {
    const store: any = await this.verifyStoreOwnership(sellerId, storeId);

    const now = new Date();
    const thisMonthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const lastMonthStart = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const lastMonthEnd   = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59);

    const [rawBalances, rawSchedules, rawMethods, rawPendingPayouts, commissionRate, defaultFrequency] = await Promise.all([
      this.balanceModel.find({ storeId }).lean(),
      this.scheduleModel.find({ storeId }).lean(),
      this.methodModel.find({ storeId }).lean(),
      this.payoutModel.find({ storeId, status: { $in: ['pending', 'processing'] } }).sort({ createdAt: -1 }).lean(),
      this.displayFeeRate(storeId),
      this.adminConfigService.getPayoutFrequency(),
    ]);

    // `.lean()` bypasses Mongoose schema defaults, so a document saved before
    // `currency` existed on these schemas comes back with the field entirely
    // absent rather than defaulted to 'USD' — left alone that creates a
    // phantom extra "currency" bucket below. Normalize once, here, so this
    // can never happen again regardless of what's actually stored.
    const balances = (rawBalances as any[]).map((b) => ({ ...b, currency: b.currency || 'USD' }));
    const schedules = (rawSchedules as any[]).map((s) => ({ ...s, currency: s.currency || 'USD' }));
    const methods = (rawMethods as any[]).map((m) => ({ ...m, currency: m.currency || 'USD' }));
    const pendingPayouts = (rawPendingPayouts as any[]).map((p) => ({ ...p, currency: p.currency || 'USD' }));

    // One wallet per currency the store holds a balance in. A schedule alone (e.g. the USD one an old GET
    // payout-schedule created for a PKR store) no longer adds an empty wallet. No balance yet = the store's currency.
    const currencies = [...new Set((balances as any[]).map((b) => b.currency))];
    if (currencies.length === 0) currencies.push(store?.baseCurrency || 'USD');

    const wallets = await Promise.all(currencies.map(async (currency) => {
      const balance = (balances as any[]).find((b) => b.currency === currency) ?? {
        availableBalance: 0, pendingBalance: 0, totalRevenue: 0, totalFees: 0, totalRefunds: 0, totalPayouts: 0,
        isFlaggedForReview: false, flaggedReason: null,
      };
      const schedule = (schedules as any[]).find((s) => s.currency === currency) ?? {
        frequency: defaultFrequency, isEnabled: true, minimumAmount: currency === 'PKR' ? 1500 : 5, nextPayoutAt: null,
      };
      const defaultMethod = (methods as any[]).find((m) => m.currency === currency && m.isDefault) ?? null;
      const pendingPayout = (pendingPayouts as any[]).find((p) => p.currency === currency) ?? null;

      const [thisMonth, lastMonth] = await Promise.all([
        this.getPeriodStats(storeId, thisMonthStart, now, currency),
        this.getPeriodStats(storeId, lastMonthStart, lastMonthEnd, currency),
      ]);
      const revenueGrowth = lastMonth.sale > 0
        ? this.round(((thisMonth.sale - lastMonth.sale) / lastMonth.sale) * 100)
        : 0;
      const nextPayoutAt = await this.resolveNextPayoutAt(storeId, currency, schedule, balance);

      return {
        currency,
        availableBalance: balance.availableBalance,
        pendingBalance: balance.pendingBalance,
        isFlaggedForReview: balance.isFlaggedForReview ?? false,
        flaggedReason: balance.flaggedReason ?? null,
        nextPayout: {
          pendingAmount: pendingPayout?.amount ?? null,
          scheduledAt: nextPayoutAt,
          method: defaultMethod
            ? { type: defaultMethod.type, bankName: defaultMethod.bankName, last4: defaultMethod.accountLast4 }
            : null,
        },
        summary: {
          thisMonthRevenue: thisMonth.sale,
          revenueGrowthPercent: revenueGrowth,
          platformFees: thisMonth.fee,
          totalPaidOut: balance.totalPayouts,
          pendingTax: this.round(thisMonth.sale * ESTIMATED_TAX_RATE),
        },
        payoutSchedule: {
          frequency: schedule.frequency,
          isEnabled: schedule.isEnabled,
          minimumAmount: schedule.minimumAmount,
          nextPayoutAt,
        },
      };
    }));

    // One source of truth: the admin's Platform fees when set, else the legacy commission rule.
    const adminFees: any = typeof this.adminConfigService?.getPlatformFees === 'function'
      ? await this.adminConfigService.getPlatformFees().catch(() => null) : null;
    const feeLabel = (r: any) => (r?.mode === 'percentage' ? `${Number(Number(r.value).toFixed(2))}%` : r?.mode === 'fixed' ? `$${Number(Number(r.value).toFixed(2))} per item` : null);
    const dLabel = feeLabel(adminFees?.digital);
    const pLabel = feeLabel(adminFees?.physical);
    const platformFeeText = dLabel && pLabel
      ? (dLabel === pLabel ? `${dLabel} per sale` : `${dLabel} digital, ${pLabel} physical`)
      : dLabel ? `${dLabel} digital` : pLabel ? `${pLabel} physical` : null;
    const managedFee = commissionRate.source === 'managed_mou' ? `${Number((commissionRate.rate * 100).toFixed(2))}% per sale (Edudeen-managed store, per your MOU)` : null;
    const feeBreakdown = {
      marketplaceListingFee: 'Free',
      transactionFee: managedFee ?? platformFeeText ?? `${Number((commissionRate.rate * 100).toFixed(2))}% per sale`,
      transactionFeeSource: managedFee ? 'managed_mou' : platformFeeText ? 'platform_fees' : commissionRate.source,
      paymentProcessing: `${Number((PAYMENT_PROCESSING_RATE * 100).toFixed(2))}% + $${PAYMENT_PROCESSING_FIXED} (card payments only — not charged for COD or bank transfer)`,
      digitalDelivery: 'Included',
      aiCredits: '750 / month',
    };
    return {
      wallets,
      // Structured card fee (card payments are charged in USD): the web renders it per wallet currency.
      cardProcessing: { percent: Number((PAYMENT_PROCESSING_RATE * 100).toFixed(2)), fixedUSD: PAYMENT_PROCESSING_FIXED },
      // Old name kept as an alias so existing clients keep working.
      feeBreakdown,
      platformFeeRate: commissionRate.rate,
      platformFeeBreakdown: {
        marketplaceListingFee: feeBreakdown.marketplaceListingFee,
        platformFee: feeBreakdown.transactionFee,
        platformFeeSource: feeBreakdown.transactionFeeSource,
        paymentProcessing: feeBreakdown.paymentProcessing,
        digitalDelivery: feeBreakdown.digitalDelivery,
        aiCredits: feeBreakdown.aiCredits,
      },
    };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // TRANSACTIONS
  // ═══════════════════════════════════════════════════════════════════════════

  /** Shared filter builder — used by the seller's own transaction list/export and by the admin platform-wide equivalents. */
  private buildTransactionFilter(query: any, extra?: Record<string, any>): Record<string, any> {
    const filter: Record<string, any> = { ...extra };
    // Plain strings only — ?status[$ne]=x would otherwise reach Mongo as an operator.
    const text = (v: unknown, name: string) => {
      if (v === undefined || v === null || v === '') return undefined;
      if (typeof v !== 'string' || v.length > 100) throw new BadRequestException(`${name} is not valid`);
      return v;
    };
    const type = text(query.type, 'type');
    const status = text(query.status, 'status');
    const storeId = text(query.storeId, 'storeId');
    const sellerId = text(query.sellerId, 'sellerId');
    const currency = text(query.currency, 'currency');
    if (type) filter.type = type;
    if (status) filter.status = status;
    if (storeId && !extra?.storeId) filter.storeId = storeId;
    if (sellerId) filter.sellerId = sellerId;
    if (currency) filter.currency = currency;
    const from = parseDateParam(query.from, 'from');
    const to = parseDateParam(query.to, 'to');
    if (from || to) {
      filter.createdAt = {};
      if (from) filter.createdAt.$gte = from;
      if (to)   filter.createdAt.$lte = to;
    }
    return filter;
  }

  /** Shared paginated transaction query — used by both the seller and admin transaction-list endpoints. */
  private async queryTransactions(filter: Record<string, any>, query: any, maxLimit = 100) {
    const page  = Math.max(1, clampInt(query.page, 1, 1, 100000));
    const limit = Math.min(maxLimit, clampInt(query.limit, 20, 1, 100));
    const skip  = (page - 1) * limit;

    const [transactions, total] = await Promise.all([
      this.txModel.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      this.txModel.countDocuments(filter),
    ]);

    return { transactions, total, page, limit, pages: Math.ceil(total / limit) };
  }

  /** `truncated` = the query hit the export row cap, so older rows are missing — said in the file itself. */
  private transactionsToCsv(txs: any[], truncated = false): string {
    const header = 'Date,Store,Description,Type,Currency,Amount,Balance After,Status\n';
    const rows = txs.map((t: any) => {
      const date = new Date(t.createdAt).toISOString().split('T')[0];
      const currency = t.currency || 'USD';
      // Text cells go through csvCell (escapes quotes, defuses =,+,-,@ — descriptions/store ids can carry user text).
      // The two amount cells are built from numbers only, so their "+"/"-" sign is data, not a formula: quoted as-is.
      const amount = t.amount >= 0 ? `+${amountFmt(t.amount, currency)}` : `-${amountFmt(Math.abs(t.amount), currency)}`;
      return [csvCell(date), csvCell(t.storeId), csvCell(t.description), csvCell(t.type), csvCell(currency), `"${amount}"`, `"${amountFmt(t.balanceAfter, currency)}"`, csvCell(t.status)].join(',');
    }).join('\n');
    const note = truncated ? `\n${csvLine([`TRUNCATED: only the newest ${EXPORT_ROW_CAP} rows are included - narrow the date range to see older rows`])}` : '';
    return header + rows + note;
  }

  async getTransactions(sellerId: string, storeId: string, query: any) {
    await this.verifyStoreOwnership(sellerId, storeId);
    const filter = this.buildTransactionFilter(query, { storeId });
    return this.queryTransactions(filter, query);
  }

  async exportTransactionsCsv(sellerId: string, storeId: string, query: any): Promise<string> {
    await this.verifyStoreOwnership(sellerId, storeId);
    const filter = this.buildTransactionFilter(query, { storeId });
    const txs = await this.txModel.find(filter).sort({ createdAt: -1 }).limit(EXPORT_ROW_CAP + 1).lean();
    return this.transactionsToCsv(txs.slice(0, EXPORT_ROW_CAP), txs.length > EXPORT_ROW_CAP);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // PAYOUTS
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Core debit + payout-record + ledger-entry write shared by the seller's
   * on-demand "Withdraw" (`requestPayout`) and the scheduled auto-payout
   * batch (`processScheduledPayouts`) — both are the same money movement,
   * differing only in who/what triggered it (`source`) and where the amount
   * came from. Caller must already be inside `withTransaction`.
   */
  private async debitAndCreatePayout(
    session: ClientSession,
    storeId: string, sellerId: string, currency: string, amount: number,
    method: any, notes: string | null, source: 'seller_manual' | 'scheduled_auto',
  ) {
    const balance = await this.getOrCreateBalance(storeId, sellerId, currency, session);
    if (amount > balance.availableBalance) {
      throw new BadRequestException(`Insufficient balance — available: ${currency} ${balance.availableBalance.toFixed(2)}`);
    }

    const balanceBefore = balance.availableBalance;
    balance.availableBalance = this.round(balance.availableBalance - amount);
    balance.totalPayouts = this.round(balance.totalPayouts + amount);
    await balance.save({ session });

    const payout = new this.payoutModel({
      storeId,
      sellerId,
      amount,
      currency,
      payoutMethodId: method._id?.toString?.() ?? method.payoutMethodId,
      payoutMethodSnapshot: {
        type: method.type,
        bankName: method.bankName,
        accountLast4: method.accountLast4 ?? undefined,
      },
      notes: notes || null,
      status: 'processing',
      source,
    });
    await payout.save({ session });

    const tx = new this.txModel({
      storeId,
      sellerId,
      currency,
      type: 'payout',
      amount: -amount,
      balanceBefore,
      balanceAfter: balance.availableBalance,
      description: `Payout — ${method.bankName || method.type} ••${method.accountLast4 || ''}`,
      referenceId: (payout as any)._id.toString(),
      referenceType: 'payout',
      status: 'completed',
    });
    await tx.save({ session });

    return payout;
  }

  /** Money amounts must be finite and have at most 2 decimals; anything else
   *  (10.005, 0.1+0.2 artefacts) would let the ledger and the payout row drift. */
  private normalizeAmount(raw: number): number {
    if (!Number.isFinite(raw) || raw <= 0) throw new BadRequestException('Amount must be a positive number');
    if (Math.abs(raw * 100 - Math.round(raw * 100)) > 1e-6) {
      throw new BadRequestException('Amount can have at most 2 decimal places');
    }
    return this.round(raw);
  }

  async requestPayout(sellerId: string, storeId: string, dto: RequestPayoutDto) {
    await this.verifyStoreOwnership(sellerId, storeId);
    await this.assertKycApproved(sellerId);
    const amount = this.normalizeAmount(dto.amount);

    const method = await this.methodModel.findById(dto.payoutMethodId);
    if (!method || method.storeId !== storeId) throw new NotFoundException('Payout method not found');
    if (method.status !== 'active') {
      throw new BadRequestException(
        method.status === 'pending_verification'
          ? 'This payout method is still awaiting admin verification'
          : 'Payout method is not active',
      );
    }

    const currency = method.currency || 'USD';
    const minimum = await this.adminConfigService.getPayoutMinimum(currency);
    if (amount < minimum) {
      throw new BadRequestException(`Minimum payout amount is ${currency} ${minimum.toFixed(2)}`);
    }

    // One open payout per wallet at a time (the scheduled job already waits for it too). The check runs INSIDE the
    // transaction: two parallel requests both write the same balance row, so the second one retries and then sees the first.
    return this.withTransaction(async (session) => {
      const open = await this.payoutModel.exists({ storeId, currency, status: { $in: ['pending', 'processing'] } }).session(session);
      if (open) {
        throw new BadRequestException('You already have a payout being processed. Request another one after it is done.');
      }
      return this.debitAndCreatePayout(session, storeId, sellerId, currency, amount, method, dto.notes ?? null, 'seller_manual');
    });
  }

  /**
   * Weekly (configurable per-schedule via `frequency`/`dayOfWeek`/`dayOfMonth`)
   * auto-payout batch — invoked daily by SchedulerService so each schedule's
   * OWN `nextPayoutAt` (not the cron's cadence) decides when it's actually
   * due. For every due, enabled schedule: sweeps the store's full available
   * balance into a new payout request (same 'processing' status + admin
   * queue as a seller-initiated withdrawal — see `source: 'scheduled_auto'`
   * for how they're told apart) if it's at/above the greater of the
   * schedule's own minimum and the platform-wide floor, the store has an
   * active default payout method, and it doesn't already have one in flight.
   * One schedule's failure never aborts the batch for the rest.
   */
  async processScheduledPayouts(): Promise<{ schedulesChecked: number; payoutsCreated: number; totalAmount: number; skipped: number }> {
    const now = new Date();
    const dueSchedules = await this.scheduleModel.find({
      isEnabled: true,
      frequency: { $ne: 'manual' },
      nextPayoutAt: { $lte: now },
    }).lean();

    let payoutsCreated = 0;
    let totalAmount = 0;
    let skipped = 0;

    for (const schedule of dueSchedules as any[]) {
      try {
        // Ticks the schedule forward regardless of outcome — a cycle with
        // nothing (yet) to pay out still needs its next due date advanced.
        const nextDate = this.computeNextPayoutDate(schedule);
        await this.scheduleModel.updateOne({ _id: schedule._id }, { $set: { nextPayoutAt: nextDate } });

        if (!schedule.defaultPayoutMethodId) { skipped++; continue; }
        if (await this.isPayoutHold(schedule.storeId, schedule.sellerId)) { skipped++; continue; }
        if (!(await this.isKycApproved(schedule.sellerId))) { skipped++; continue; }

        const currency = schedule.currency || 'USD';
        const [method, balance, hasPendingPayout] = await Promise.all([
          this.methodModel.findById(schedule.defaultPayoutMethodId),
          // Read only: a schedule in a currency the store never earned in must not create an empty wallet.
          this.balanceModel.findOne({ storeId: schedule.storeId, currency }),
          this.payoutModel.exists({ storeId: schedule.storeId, currency, status: { $in: ['pending', 'processing'] } }),
        ]);

        if (!balance) { skipped++; continue; }
        if (!method || method.status !== 'active') { skipped++; continue; }
        if (hasPendingPayout) { skipped++; continue; }

        const platformMinimum = await this.adminConfigService.getPayoutMinimum(currency);
        const effectiveMinimum = Math.max(schedule.minimumAmount ?? 0, platformMinimum);
        if (balance.availableBalance < effectiveMinimum) { skipped++; continue; }

        const amount = balance.availableBalance;
        const payout = await this.withTransaction((session) =>
          this.debitAndCreatePayout(session, schedule.storeId, schedule.sellerId, currency, amount, method, 'Auto-generated by scheduled payout batch', 'scheduled_auto'),
        );

        payoutsCreated++;
        totalAmount = this.round(totalAmount + amount);

        this.notificationsService.notify({
          recipientId: schedule.sellerId,
          recipientRole: 'seller',
          type: NOTIFICATION_TYPES.PAYOUT_AUTO_INITIATED,
          title: 'Payout initiated',
          body: `We've automatically initiated a ${currency} ${amount.toFixed(2)} payout to your ${method.bankName || method.type} account, per your payout schedule.`,
          data: { payoutId: (payout as any)._id.toString(), storeId: schedule.storeId },
        }).catch(() => {});
      } catch (err: any) {
        skipped++;
        console.error(`Scheduled payout failed for store ${schedule.storeId}:`, err?.message);
      }
    }

    return { schedulesChecked: dueSchedules.length, payoutsCreated, totalAmount, skipped };
  }

  async getPayouts(sellerId: string, storeId: string, query: any) {
    await this.verifyStoreOwnership(sellerId, storeId);

    const page  = Math.max(1, clampInt(query.page, 1, 1, 100000));
    const limit = Math.min(50, clampInt(query.limit, 20, 1, 100));
    const skip  = (page - 1) * limit;

    const filter: any = { storeId };
    if (query.status) filter.status = query.status;
    if (query.currency) filter.currency = query.currency;

    const [payouts, total] = await Promise.all([
      this.payoutModel.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      this.payoutModel.countDocuments(filter),
    ]);
    return { payouts, total, page, limit, pages: Math.ceil(total / limit) };
  }

  async getPayoutById(sellerId: string, storeId: string, payoutId: string) {
    await this.verifyStoreOwnership(sellerId, storeId);
    const payout = await this.payoutModel.findOne({ _id: payoutId, storeId });
    if (!payout) throw new NotFoundException('Payout not found');
    return payout;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // PAYOUT METHODS
  // ═══════════════════════════════════════════════════════════════════════════

  private readonly PKR_METHOD_TYPES = ['jazzcash', 'easypaisa'];

  /**
   * Soft ownership-sanity check — flags (never blocks) a payout method whose
   * declared account holder doesn't reasonably match the seller's registered
   * name, so an admin can review it before the first payout goes out.
   */
  private async checkAccountTitleMismatch(sellerId: string, accountHolder?: string | null) {
    if (!accountHolder) return { flagged: false, note: null as string | null };
    const seller = await this.sellerModel.findById(sellerId).select('name').lean();
    const sellerName = (seller as any)?.name?.trim().toLowerCase();
    const holderName = accountHolder.trim().toLowerCase();
    if (!sellerName || !holderName) return { flagged: false, note: null };

    const matches = sellerName === holderName || holderName.includes(sellerName) || sellerName.includes(holderName);
    if (matches) return { flagged: false, note: null };

    return {
      flagged: true,
      note: `Account holder "${accountHolder}" does not closely match the seller's registered name "${(seller as any).name}" — flagged for admin review, not blocked.`,
    };
  }

  /** Per-type validation of the merged method values. Normalises accountNumber (IBAN → upper, no spaces) in place. */
  private validatePayoutMethodFields(v: {
    type: string; currency: string; bankName?: string | null; accountHolder?: string | null;
    accountNumber?: string | null; externalAccountId?: string | null;
  }) {
    const errors: string[] = [];
    const clean = (s?: string | null) => (s ?? '').trim();
    if (v.type === 'bank_transfer') {
      if (!clean(v.bankName)) errors.push('Bank name is required');
      if (!clean(v.accountHolder)) errors.push('Account holder name is required');
      if (v.currency === 'PKR') {
        const iban = clean(v.accountNumber).replace(/\s+/g, '').toUpperCase();
        if (!/^PK\d{2}[A-Z]{4}\d{16}$/.test(iban)) errors.push('A valid Pakistani IBAN is required (e.g. PK36SCBL0000001123456702)');
        v.accountNumber = iban;
      } else if (!clean(v.accountNumber)) {
        errors.push('Account number is required');
      }
    } else if (v.type === 'jazzcash' || v.type === 'easypaisa') {
      if (!clean(v.accountNumber)) errors.push('Mobile account number is required');
    } else if (v.type === 'paypal') {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean(v.externalAccountId))) errors.push('A valid PayPal email is required');
    } else if (v.type === 'stripe') {
      if (!/^acct_[A-Za-z0-9]+$/.test(clean(v.externalAccountId))) errors.push('A valid Stripe connected account id (acct_...) is required');
    }
    if (errors.length) throw new BadRequestException(errors.length === 1 ? errors[0] : errors);
  }

  async addPayoutMethod(sellerId: string, storeId: string, dto: AddPayoutMethodDto) {
    await this.verifyStoreOwnership(sellerId, storeId);

    const currency = dto.currency ?? (this.PKR_METHOD_TYPES.includes(dto.type) ? 'PKR' : 'USD');
    const fields = { type: dto.type, currency, bankName: dto.bankName, accountHolder: dto.accountHolder, accountNumber: dto.accountNumber, externalAccountId: dto.externalAccountId };
    this.validatePayoutMethodFields(fields);
    dto.accountNumber = fields.accountNumber || undefined;
    // "Default" is scoped per currency — a store can hold a USD wallet and a
    // PKR wallet at once, each needing its own default payout method, so
    // adding a store's first-ever PKR method (say) must not touch whichever
    // method is already the USD default.
    const isFirstForCurrency = !(await this.methodModel.exists({ storeId, currency }));
    const { flagged, note } = await this.checkAccountTitleMismatch(sellerId, dto.accountHolder);

    const method = await this.methodModel.create({
      storeId,
      sellerId,
      type: dto.type,
      currency,
      bankName: dto.bankName || null,
      accountHolder: dto.accountHolder || null,
      accountLast4: dto.accountNumber ? dto.accountNumber.slice(-4) : null,
      accountNumberEnc: dto.accountNumber ? encryptAccountNumber(dto.accountNumber.trim()) : null,
      routingNumber: dto.routingNumber || null,
      externalAccountId: dto.externalAccountId || null,
      isDefault: dto.setAsDefault || isFirstForCurrency,
      accountTitleMismatchFlagged: flagged,
      accountTitleMismatchNote: note,
    });

    // If this is set as default, unset only the other methods IN THE SAME CURRENCY.
    if (method.isDefault) {
      await this.methodModel.updateMany(
        { storeId, currency, _id: { $ne: method._id } },
        { $set: { isDefault: false } },
      );
    }

    return this.withoutSecrets(method);
  }

  /** Seller-facing copy of a payout method: the encrypted full account number never leaves the server. */
  private withoutSecrets(method: any) {
    const { accountNumberEnc: _enc, ...safe } = typeof method.toObject === 'function' ? method.toObject() : method;
    return safe;
  }

  /** Admin-only — the full destination for a payout, so the admin can actually send the money.
   *  Every reveal is written to the activity log. */
  async adminGetPayoutDestination(payoutId: string, adminId: string, ip?: string, userAgent?: string) {
    const payout = await this.payoutModel.findById(payoutId).lean<any>();
    if (!payout) throw new NotFoundException('Payout not found');
    const method: any = payout.payoutMethodId && payout.payoutMethodId !== 'admin-manual'
      ? await this.methodModel.findById(payout.payoutMethodId).select('+accountNumberEnc').lean()
      : null;
    let accountNumber: string | null = null;
    if (method?.accountNumberEnc) {
      try { accountNumber = decryptAccountNumber(method.accountNumberEnc); } catch { throw new BadRequestException('Could not decrypt this account number — ask the seller to re-enter it.'); }
    }
    // Fail closed: a full account number is only revealed once the reveal is on record (field is `ip` — it used to be `ipAddress`, which was dropped).
    const audited = await this.activityLogService.log({
      storeId: payout.storeId, category: 'finance', action: 'payout_destination_viewed',
      description: 'Admin viewed a payout destination (full account number)', actorId: adminId, actorRole: 'admin',
      targetId: payoutId, targetType: 'payout', ip, userAgent,
    });
    if (audited === false) throw new ServiceUnavailableException('Could not record this access in the audit log - try again');
    return {
      payoutId, amount: payout.amount, currency: payout.currency, type: method?.type ?? payout.payoutMethodSnapshot?.type ?? null,
      bankName: method?.bankName ?? payout.payoutMethodSnapshot?.bankName ?? null, accountHolder: method?.accountHolder ?? null,
      accountNumber, last4: method?.accountLast4 ?? payout.payoutMethodSnapshot?.accountLast4 ?? null,
      routingNumber: method?.routingNumber ?? null, externalAccountId: method?.externalAccountId ?? null,
      needsReentry: !!method && !accountNumber && (method.type === 'bank_transfer' || method.type === 'jazzcash' || method.type === 'easypaisa'),
    };
  }

  /** Admin-only — moves a payout method to 'active' (or back to 'inactive') after reviewing it. No live automated verification exists yet, so every new method starts 'pending_verification' and must pass through here before a seller can withdraw to it. */
  async adminVerifyPayoutMethod(storeId: string, methodId: string, adminId: string, approve: boolean, note?: string, ip?: string, userAgent?: string) {
    await this.verifyStoreExistsForAdmin(storeId);
    const target = approve ? 'active' : 'inactive';

    // Transition check done atomically: a method that is already in the requested state is not "verified" twice
    // (that would overwrite who verified it and when), and two admins clicking at once can't both win.
    const before = await this.methodModel.findOneAndUpdate(
      { _id: methodId, storeId, status: { $ne: target } },
      { $set: { status: target, verifiedByAdminId: adminId, verifiedAt: new Date(), ...(note ? { accountTitleMismatchNote: note } : {}) } },
      { returnDocument: 'before' },
    );
    if (!before) {
      const existing = await this.methodModel.findOne({ _id: methodId, storeId }).select('status').lean<{ status: string }>();
      if (!existing) throw new NotFoundException('Payout method not found');
      throw new BadRequestException(`Payout method is already ${existing.status === 'active' ? 'active' : 'inactive'}`);
    }
    const method = await this.methodModel.findById(methodId);

    await this.activityLogService.log({
      storeId,
      category: 'finance',
      action: approve ? 'payout_method_verified' : 'payout_method_rejected',
      description: `Payout method (${before.type}) ${approve ? 'verified and activated' : 'rejected'} by admin (was ${before.status})`,
      actorId: adminId,
      actorRole: 'admin',
      targetId: methodId,
      targetType: 'payout_method',
      ip, userAgent,
      metadata: { from: before.status, to: target },
    });

    return method;
  }

  async getPayoutMethods(sellerId: string, storeId: string) {
    await this.verifyStoreOwnership(sellerId, storeId);
    return this.methodModel.find({ storeId }).sort({ isDefault: -1, createdAt: -1 }).lean();
  }

  async updatePayoutMethod(sellerId: string, storeId: string, methodId: string, dto: AddPayoutMethodDto) {
    await this.verifyStoreOwnership(sellerId, storeId);
    const method = await this.methodModel.findOne({ _id: methodId, storeId });
    if (!method) throw new NotFoundException('Payout method not found');

    // Validate the merged result so partial updates can't blank required fields.
    const merged = {
      type: method.type, currency: dto.currency ?? method.currency,
      bankName: dto.bankName !== undefined ? dto.bankName : method.bankName,
      accountHolder: dto.accountHolder !== undefined ? dto.accountHolder : method.accountHolder,
      // Full number is encrypted; when not re-sent, only validate the rest.
      accountNumber: dto.accountNumber ?? undefined as string | undefined,
      externalAccountId: dto.externalAccountId !== undefined ? dto.externalAccountId : method.externalAccountId,
    };
    if (!dto.accountNumber && method.accountNumberEnc) merged.accountNumber = 'stored';
    const needsAcct = method.type === 'bank_transfer' || method.type === 'jazzcash' || method.type === 'easypaisa';
    if (dto.accountNumber || !needsAcct || !method.accountNumberEnc) {
      this.validatePayoutMethodFields(merged);
      if (dto.accountNumber) dto.accountNumber = merged.accountNumber || undefined;
    } else {
      // account number untouched: validate the other fields with a placeholder that satisfies the IBAN/number check
      const probe = { ...merged, accountNumber: merged.currency === 'PKR' && method.type === 'bank_transfer' ? 'PK00ABCD0000000000000000' : 'stored' };
      this.validatePayoutMethodFields(probe);
    }

    // Any change to the actual destination invalidates a prior admin
    // verification — otherwise a seller could get a method verified once,
    // then quietly swap in a different account/routing number afterwards.
    const destinationChanged =
      (dto.bankName !== undefined && dto.bankName !== method.bankName) ||
      (!!dto.accountNumber && dto.accountNumber.slice(-4) !== method.accountLast4) ||
      (dto.routingNumber !== undefined && dto.routingNumber !== method.routingNumber) ||
      (dto.externalAccountId !== undefined && dto.externalAccountId !== method.externalAccountId) ||
      // Currency decides WHICH wallet this method pays out of — flipping it on an
      // already-verified method must send it back to review. (accountHolder alone
      // is deliberately not a destination change; checkAccountTitleMismatch covers it.)
      (dto.currency !== undefined && dto.currency !== method.currency);

    if (dto.bankName !== undefined)    method.bankName    = dto.bankName;
    if (dto.accountHolder !== undefined) method.accountHolder = dto.accountHolder;
    if (dto.accountNumber) {
      method.accountLast4 = dto.accountNumber.slice(-4);
      method.accountNumberEnc = encryptAccountNumber(dto.accountNumber.trim());
    }
    if (dto.routingNumber !== undefined) method.routingNumber = dto.routingNumber;
    if (dto.externalAccountId !== undefined) method.externalAccountId = dto.externalAccountId;
    if (dto.currency !== undefined)    method.currency = dto.currency;

    if (destinationChanged) (method as any).destinationChangedAt = new Date();
    if (destinationChanged && method.status !== 'pending_verification') {
      method.status = 'pending_verification';
      method.verifiedByAdminId = null;
      method.verifiedAt = null;
    }

    if (dto.accountHolder !== undefined) {
      const { flagged, note } = await this.checkAccountTitleMismatch(sellerId, dto.accountHolder);
      method.accountTitleMismatchFlagged = flagged;
      method.accountTitleMismatchNote = note;
    }

    await method.save();
    return this.withoutSecrets(method);
  }

  async deletePayoutMethod(sellerId: string, storeId: string, methodId: string) {
    await this.verifyStoreOwnership(sellerId, storeId);
    const method = await this.methodModel.findOne({ _id: methodId, storeId });
    if (!method) throw new NotFoundException('Payout method not found');
    if (method.isDefault) {
      const pending = await this.payoutModel.exists({ storeId, payoutMethodId: methodId, status: { $in: ['pending', 'processing'] } });
      if (pending) throw new BadRequestException('This is your default payout method and a payout to it is still pending — wait for it to complete first');
    }
    await method.deleteOne();
    if (method.isDefault) {
      const next = await this.methodModel.findOne({ storeId, currency: method.currency }).sort({ createdAt: -1 });
      if (next) { next.isDefault = true; await next.save(); }
    }
    return { deleted: true };
  }

  async setDefaultPayoutMethod(sellerId: string, storeId: string, methodId: string) {
    await this.verifyStoreOwnership(sellerId, storeId);
    const method = await this.methodModel.findOne({ _id: methodId, storeId });
    if (!method) throw new NotFoundException('Payout method not found');

    // Scoped to this method's own currency — setting a PKR method as default
    // must not clear the store's separate USD default.
    await this.methodModel.updateMany({ storeId, currency: method.currency }, { $set: { isDefault: false } });
    method.isDefault = true;
    await method.save();
    return { isDefault: true };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // PAYOUT SCHEDULE
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Read-only: the saved schedule for `currency` (default: the store's own currency), or the default a new schedule
   * would get - NOT saved (a GET used to create a USD schedule doc, which then showed an empty USD wallet next to
   * PKR earnings). Defaults carry `saved: false`; a schedule is only created by PATCH (or by a payout flow).
   */
  async getPayoutSchedule(sellerId: string, storeId: string, currency?: string) {
    const store: any = await this.verifyStoreOwnership(sellerId, storeId);
    const cur = await this.resolveWalletCurrency(storeId, store, currency);
    const existing = await this.scheduleModel.findOne({ storeId, currency: cur });
    if (existing) return existing;
    const frequency = await this.adminConfigService.getPayoutFrequency();
    const defaults = { frequency, dayOfWeek: 1, dayOfMonth: 1 };
    return {
      storeId, sellerId, currency: cur, ...defaults, minimumAmount: 50, isEnabled: true, defaultPayoutMethodId: null,
      nextPayoutAt: this.computeNextPayoutDate(defaults), saved: false,
    };
  }

  async updatePayoutSchedule(sellerId: string, storeId: string, dto: UpdatePayoutScheduleDto, ip?: string, userAgent?: string) {
    const store: any = await this.verifyStoreOwnership(sellerId, storeId);
    // No currency = the store's own currency (it used to be USD, which made a USD schedule for a PKR store).
    const currency = await this.resolveWalletCurrency(storeId, store, dto.currency);
    const schedule = await this.getOrCreateSchedule(storeId, sellerId, currency);
    const oldFrequency = schedule.frequency;

    if (dto.frequency !== undefined) schedule.frequency = dto.frequency;
    if (dto.dayOfWeek !== undefined) schedule.dayOfWeek = dto.dayOfWeek;
    if (dto.dayOfMonth !== undefined) schedule.dayOfMonth = dto.dayOfMonth;
    if (dto.minimumAmount !== undefined) schedule.minimumAmount = dto.minimumAmount;
    if (dto.isEnabled !== undefined) schedule.isEnabled = dto.isEnabled;
    if (dto.defaultPayoutMethodId !== undefined) schedule.defaultPayoutMethodId = dto.defaultPayoutMethodId;

    // Recompute next payout date
    const nextDate = this.computeNextPayoutDate(schedule);
    if (nextDate) schedule.nextPayoutAt = nextDate;

    await schedule.save();

    this.activityLogService.log({
      storeId,
      category: 'finance',
      action: 'payout_schedule_changed',
      description: dto.frequency && dto.frequency !== oldFrequency
        ? `${oldFrequency} → ${dto.frequency} payout schedule`
        : 'Payout schedule updated',
      actorId: sellerId,
      actorRole: 'seller',
      targetType: 'payout_schedule',
      ip,
      userAgent,
    });

    return schedule;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // TAX REPORTS
  // ═══════════════════════════════════════════════════════════════════════════

  async getTaxReports(sellerId: string, storeId: string) {
    await this.verifyStoreOwnership(sellerId, storeId);
    return this.taxModel.find({ storeId }).sort({ year: -1, period: 1 }).lean();
  }

  async generateTaxReport(sellerId: string, storeId: string, year: number, period: string, currency = 'USD') {
    await this.verifyStoreOwnership(sellerId, storeId);

    const validPeriods = ['q1', 'q2', 'q3', 'q4', 'annual'];
    if (!validPeriods.includes(period)) throw new BadRequestException('Invalid period — use q1, q2, q3, q4, or annual');

    const { from, to } = this.getPeriodDateRange(year, period);
    const stats = await this.getPeriodStats(storeId, from, to, currency);
    const txCount = await this.txModel.countDocuments({ storeId, currency, status: 'completed', createdAt: { $gte: from, $lte: to } });

    const netRevenue = this.round(stats.sale - stats.fee - stats.refund);
    const estimatedTax = this.round(netRevenue * ESTIMATED_TAX_RATE);

    const report = await this.taxModel.findOneAndUpdate(
      { storeId, year, period, currency },
      {
        storeId, sellerId, year, period, currency,
        fromDate: from, toDate: to,
        totalRevenue: stats.sale,
        totalFees: stats.fee,
        totalRefunds: stats.refund,
        totalPayouts: stats.payout,
        netRevenue,
        estimatedTax,
        transactionCount: txCount,
        generatedAt: new Date(),
      },
      { upsert: true, returnDocument: 'after' },
    );

    return report;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // ANALYTICS
  // ═══════════════════════════════════════════════════════════════════════════

  async getAnalytics(sellerId: string, storeId: string, query: any) {
    await this.verifyStoreOwnership(sellerId, storeId);

    const months = Math.min(12, parseInt(query.months) || 6);
    const currency = (query.currency as string) || 'USD';
    const now = new Date();

    // Build monthly revenue for last N months
    const monthlyData: Array<{ month: string; revenue: number; fees: number; refunds: number; net: number }> = [];
    for (let i = months - 1; i >= 0; i--) {
      const from = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const to   = new Date(now.getFullYear(), now.getMonth() - i + 1, 0, 23, 59, 59);
      const stats = await this.getPeriodStats(storeId, from, to, currency);
      monthlyData.push({
        month: from.toLocaleDateString('en-US', { month: 'short', year: 'numeric' }),
        revenue: stats.sale,
        fees: stats.fee,
        refunds: stats.refund,
        net: this.round(stats.sale - stats.fee - stats.refund),
      });
    }

    // Overall balance summary
    const balance = await this.getOrCreateBalance(storeId, sellerId, currency);

    // Payment type breakdown for current month
    const thisMonthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const thisMonthStats = await this.getPeriodStats(storeId, thisMonthStart, now, currency);

    return {
      currency,
      monthly: monthlyData,
      totals: {
        totalRevenue: balance.totalRevenue,
        totalFees: balance.totalFees,
        totalRefunds: balance.totalRefunds,
        totalPayouts: balance.totalPayouts,
        netRevenue: this.round(balance.totalRevenue - balance.totalFees - balance.totalRefunds),
      },
      currentMonth: thisMonthStats,
    };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // MONTHLY STATEMENT / SETTLEMENT — the platform collects every buyer payment
  // and settles each seller once a month, net of commission. Computed from the
  // Transaction ledger for one store+currency within a calendar month (UTC).
  // ═══════════════════════════════════════════════════════════════════════════

  /** Parses `YYYY-MM` (defaults to the current UTC month) into a [from, to) UTC range. */
  private resolveMonth(month?: string): { month: string; from: Date; to: Date } {
    let y: number;
    let m: number;
    if (month) {
      const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(month);
      if (!match) throw new BadRequestException('month must be in YYYY-MM format');
      y = Number(match[1]);
      m = Number(match[2]) - 1;
    } else {
      const now = new Date();
      y = now.getUTCFullYear();
      m = now.getUTCMonth();
    }
    return {
      month: `${y}-${String(m + 1).padStart(2, '0')}`,
      from: new Date(Date.UTC(y, m, 1)),
      to: new Date(Date.UTC(y, m + 1, 1)),
    };
  }

  /** The label of the calendar month before the current one (UTC) — what a settlement run on the 1st is paying out. */
  private previousMonthLabel(): string {
    const now = new Date();
    const prev = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
    return `${prev.getUTCFullYear()}-${String(prev.getUTCMonth() + 1).padStart(2, '0')}`;
  }

  private settlementNote(month: string) {
    return `Monthly settlement ${month}`;
  }

  /**
   * Per-store ledger summary for a month, one row per storeId matching
   * `match`. `net` is what the month's activity actually moved in the
   * seller's wallet: card/bank-transfer sales net of commission + processing
   * fees and wallet-debited refunds, minus commission owed on cash (COD)
   * orders (whose cash the seller already holds), plus reversed COD
   * commission and platform-sponsored discounts credited on cash orders.
   * Payouts and admin adjustments are not earnings and are excluded.
   */
  private async summarizeMonthlyLedger(match: Record<string, any>) {
    const isCash = { $eq: ['$metadata.collectedBy', 'seller'] };
    const isType = (t: string) => ({ $eq: ['$type', t] });
    const feeCommission = { $ifNull: ['$metadata.platformFee', { $abs: '$amount' }] };

    const rows = await this.txModel.aggregate([
      { $match: { status: { $ne: 'failed' }, ...match } },
      {
        $group: {
          _id: '$storeId',
          sellerId: { $first: '$sellerId' },
          grossSales: { $sum: { $cond: [isType('sale'), '$amount', 0] } },
          cashGross: { $sum: { $cond: [{ $and: [isType('sale'), isCash] }, '$amount', 0] } },
          orderIds: { $addToSet: { $cond: [{ $and: [isType('sale'), { $eq: ['$referenceType', 'order'] }] }, '$referenceId', null] } },
          commission: { $sum: { $cond: [isType('fee'), feeCommission, 0] } },
          processingFees: { $sum: { $cond: [isType('fee'), { $ifNull: ['$metadata.processingFee', 0] }, 0] } },
          cashCommission: { $sum: { $cond: [{ $and: [isType('fee'), isCash] }, feeCommission, 0] } },
          refunds: { $sum: { $cond: [isType('refund'), { $abs: '$amount' }, 0] } },
          cashRefunds: { $sum: { $cond: [{ $and: [isType('refund'), isCash] }, { $abs: '$amount' }, 0] } },
          cashCommissionReversed: { $sum: { $cond: [{ $and: [isType('adjustment'), { $eq: ['$metadata.codCommissionReversal', true] }] }, '$amount', 0] } },
          subsidyCredited: { $sum: { $cond: [{ $and: [isType('platform_subsidy'), { $eq: ['$metadata.creditedToWallet', true] }] }, '$amount', 0] } },
        },
      },
    ]);

    return (rows as any[]).map((r) => {
      const net = (r.grossSales - r.cashGross) - r.commission - r.processingFees - (r.refunds - r.cashRefunds)
        + r.cashCommissionReversed + r.subsidyCredited;
      return {
        storeId: r._id as string,
        sellerId: r.sellerId as string,
        orderCount: (r.orderIds as any[]).filter((id) => id !== null).length,
        grossSales: this.round(r.grossSales),
        commission: this.round(r.commission),
        processingFees: this.round(r.processingFees),
        refunds: this.round(r.refunds),
        codCommissionOwed: this.round(r.cashCommission - r.cashCommissionReversed),
        net: this.round(net),
      };
    });
  }

  /**
   * The payout that settles a given month: the one tagged by the admin
   * monthly-settlement run (`notes` = "Monthly settlement YYYY-MM"), otherwise
   * the earliest payout created in the FOLLOWING month (a monthly schedule on
   * the 1st pays out the month just ended). `payouts` must be sorted oldest-first.
   */
  private pickSettlementPayout(payouts: any[], month: string, to: Date, nextTo: Date) {
    const note = this.settlementNote(month);
    return payouts.find((p) => p.notes === note)
      ?? payouts.find((p) => new Date(p.createdAt) >= to && new Date(p.createdAt) < nextTo)
      ?? null;
  }

  private settlementPayoutQuery(storeIds: string[], currency: string, month: string, to: Date, nextTo: Date) {
    return this.payoutModel.find({
      storeId: { $in: storeIds },
      currency,
      $or: [{ notes: this.settlementNote(month) }, { createdAt: { $gte: to, $lt: nextTo } }],
    }).sort({ createdAt: 1 }).lean();
  }

  async getMonthlyStatement(sellerId: string, storeId: string, query: { month?: string; currency?: string }) {
    const store = await this.verifyStoreOwnership(sellerId, storeId);
    const { month, from, to } = this.resolveMonth(query.month);
    const nextTo = new Date(Date.UTC(to.getUTCFullYear(), to.getUTCMonth() + 1, 1));

    let currency = query.currency?.trim().toUpperCase() || (store as any).baseCurrency || null;
    if (!currency) {
      const anyBalance = await this.balanceModel.findOne({ storeId }).select('currency').lean();
      currency = (anyBalance as any)?.currency || 'USD';
    }

    const match = { storeId, currency, createdAt: { $gte: from, $lt: to } };
    const [summaries, txs, balance, schedule, commissionRate, payouts, defaultFrequency] = await Promise.all([
      this.summarizeMonthlyLedger(match),
      this.txModel.find(match).sort({ createdAt: -1 }).limit(200).lean(),
      this.balanceModel.findOne({ storeId, currency }).lean(),
      this.scheduleModel.findOne({ storeId, currency }).lean(),
      this.displayFeeRate(storeId),
      this.settlementPayoutQuery([storeId], currency, month, to, nextTo),
      this.adminConfigService.getPayoutFrequency(),
    ]);

    const s = summaries[0] ?? {
      orderCount: 0, grossSales: 0, commission: 0, processingFees: 0, refunds: 0, codCommissionOwed: 0, net: 0,
    };
    const payout: any = this.pickSettlementPayout(payouts as any[], month, to, nextTo);
    // Same function as the overview wallets: the date never depends on which month is being viewed.
    const nextPayoutAt = await this.resolveNextPayoutAt(storeId, currency, schedule, balance);

    return {
      month,
      currency,
      // New names first; the old commission* names stay as aliases for existing clients.
      platformFeeRate: commissionRate.rate,
      platformFeeText: await this.platformFeeText(storeId),
      platformFee: s.commission,
      codPlatformFeeOwed: s.codCommissionOwed,
      commissionRate: commissionRate.rate,
      orderCount: s.orderCount,
      grossSales: s.grossSales,
      commission: s.commission,
      processingFees: s.processingFees,
      refunds: s.refunds,
      codCommissionOwed: s.codCommissionOwed,
      netEarnings: s.net,
      availableBalance: (balance as any)?.availableBalance ?? 0,
      pendingBalance: (balance as any)?.pendingBalance ?? 0,
      nextPayoutDate: nextPayoutAt ? new Date(nextPayoutAt).toISOString() : null,
      payoutFrequency: (schedule as any)?.frequency ?? defaultFrequency,
      payout: payout
        ? { id: payout._id.toString(), status: payout.status, amount: payout.amount, createdAt: payout.createdAt, processedAt: payout.processedAt ?? null }
        : null,
      transactions: (txs as any[]).map((t) => ({
        id: t._id.toString(),
        type: t.type,
        amount: t.amount,
        description: t.description,
        referenceId: t.referenceId ?? null,
        createdAt: t.createdAt,
        status: t.status,
      })),
    };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // SELLER EARNINGS PAGE — read-only views over the existing ledger/orders
  // ═══════════════════════════════════════════════════════════════════════════

  private async resolveWalletCurrency(storeId: string, store: any, requested?: string) {
    let currency = requested?.trim().toUpperCase() || store?.baseCurrency || null;
    if (!currency) {
      const anyBalance: any = await this.balanceModel.findOne({ storeId }).select('currency').lean();
      currency = anyBalance?.currency || 'USD';
    }
    if (!/^[A-Z]{3}$/.test(currency)) throw new BadRequestException('currency is not valid');
    return currency as string;
  }

  /**
   * Hero numbers for the Earnings page: available, clearing (+ earliest release), an ESTIMATE of what open
   * orders will add, commission owed, next payout date, default method, fee config. Computed values only.
   */
  async getEarningsSummary(sellerId: string, storeId: string, query: { currency?: string } = {}) {
    const store: any = await this.verifyStoreOwnership(sellerId, storeId);
    const currency = await this.resolveWalletCurrency(storeId, store, query.currency);

    const [balance, schedule, defaultMethod, pendingSales, transactionCount, defaultFrequency, fees, feeRate] = await Promise.all([
      this.balanceModel.findOne({ storeId, currency }).lean() as Promise<any>,
      this.scheduleModel.findOne({ storeId, currency }).lean() as Promise<any>,
      this.methodModel.findOne({ storeId, currency, isDefault: true, status: { $ne: 'inactive' } }).lean() as Promise<any>,
      this.txModel.find({ storeId, currency, type: 'sale', status: 'pending' }).select('createdAt metadata.clearingDays').limit(2000).lean() as Promise<any[]>,
      this.txModel.countDocuments({ storeId, currency }),
      this.adminConfigService.getPayoutFrequency().catch(() => 'monthly'),
      typeof this.adminConfigService?.getPlatformFees === 'function' ? this.adminConfigService.getPlatformFees().catch(() => null) : Promise.resolve(null),
      this.displayFeeRate(storeId),
    ]);

    const available = this.round(Number(balance?.availableBalance ?? 0));
    const clearing = this.round(Number(balance?.pendingBalance ?? 0));
    const nextAt = await this.resolveNextPayoutAt(storeId, currency, schedule, balance);
    const expected = await this.estimateOpenOrders(storeId, currency);

    return {
      currency,
      available,
      clearing,
      clearingReleaseAt: clearing > 0 ? (earliestRelease(pendingSales, CLEARING_DAYS)?.toISOString() ?? null) : null,
      expected,
      // The current debt from seller-collected COD commission (it is netted off by later sales / the next payout).
      commissionOwed: this.round(Math.max(0, -available)),
      isFlaggedForReview: balance?.isFlaggedForReview ?? false,
      nextPayoutDate: nextAt ? nextAt.toISOString() : null,
      payoutFrequency: schedule?.frequency ?? defaultFrequency,
      defaultMethod: defaultMethod
        ? { id: String(defaultMethod._id), type: defaultMethod.type, bankName: defaultMethod.bankName ?? null, last4: defaultMethod.accountLast4 ?? null, status: defaultMethod.status ?? 'active' }
        : null,
      transactionCount,
      platformFees: fees ? { digital: fees.digital ?? null, physical: fees.physical ?? null } : null,
      fallbackFeeRate: feeRate.rate,
      cardProcessing: { percent: Number((PAYMENT_PROCESSING_RATE * 100).toFixed(2)), fixedUSD: PAYMENT_PROCESSING_FIXED },
      clearingDays: { card: CLEARING_DAYS_CARD, other: CLEARING_DAYS },
      generatedAt: new Date().toISOString(),
    };
  }

  /**
   * Plan & Billing "fee estimate" (read-only, writes nothing): what the platform would take from ONE sale of
   * `price` (store currency, item price only - never shipping) of `type`. Calls the SAME `perTypePlatformFee`
   * that `recordSale` uses. `fee: null` = Edudeen has not set a fee for that type (UI: "Set by Edudeen").
   */
  async estimatePlatformFee(sellerId: string, storeId: string, input: { price: number; type: string; currency?: string; premiumPercent?: string | number; productId?: string }) {
    const store: any = await this.verifyStoreOwnership(sellerId, storeId);
    const currency = await this.resolveWalletCurrency(storeId, store, input.currency);
    const type = input.type === 'physical' ? 'physical' : input.type === 'digital' ? 'digital' : null;
    if (!type) throw new BadRequestException('type must be digital or physical');
    const price = Number(input.price);
    if (!Number.isFinite(price) || price <= 0 || price > 100_000_000) throw new BadRequestException('price must be a positive number');
    const base = { currency, type, price: this.round(price), generatedAt: new Date().toISOString() };
    // The member-price block does not depend on the per-type fee (a premium line pays the premium fee % instead),
    // so it is computed first and sent even when the normal fee is not set or needs an unknown rate.
    const premium = await this.estimatePremiumEarnings(store, storeId, currency, type, price, input);
    const withPremium = premium !== undefined ? { premium } : {};
    let result: Awaited<ReturnType<FinanceService['perTypePlatformFee']>> = null;
    const fees: any = typeof this.adminConfigService?.getPlatformFees === 'function'
      ? await this.adminConfigService.getPlatformFees().catch(() => null) : null;
    if (!fees?.[type]) return { ...base, fee: null, net: null, reason: 'not_set' as const, ...withPremium };
    try {
      result = await this.perTypePlatformFee(price, currency, [{ type, totalPrice: price, quantity: 1 }]);
    } catch {
      // A fixed fee needs a USD -> currency rate; none known yet, so no number rather than a wrong one.
      return { ...base, fee: null, net: null, reason: 'rate_unavailable' as const, ...withPremium };
    }
    if (!result) return { ...base, fee: null, net: null, reason: 'not_set' as const, ...withPremium };
    const fee = result.platformFee;
    return { ...base, fee, net: this.round(price - fee), reason: null, ...withPremium };
  }

  /**
   * Fee estimate at the Premium MEMBER price (additive `premium` block; only when premiumPercent or productId is sent).
   * Same money logic as a real premium sale: the member pays LIST x (1 - seller% - platform%) (premiumLinePrice), the
   * seller is credited that plus the platform-funded part (recordSale's saleAmount), and the admin's premium sale fee %
   * replaces the per-type fee on that line (perTypePlatformFee with feePercent). null = no member price applies.
   */
  private async estimatePremiumEarnings(
    store: any, storeId: string, currency: string, type: 'digital' | 'physical', price: number,
    input: { premiumPercent?: string | number; productId?: string },
  ) {
    const hasPercent = input.premiumPercent !== undefined && input.premiumPercent !== '';
    if (!hasPercent && !input.productId) return undefined;
    let sellerPercent: number;
    if (hasPercent) {
      const n = Number(input.premiumPercent);
      if (!Number.isFinite(n) || n < PREMIUM_MIN_PERCENT || n > PREMIUM_MAX_PERCENT) {
        throw new BadRequestException(`premiumPercent must be between ${PREMIUM_MIN_PERCENT} and ${PREMIUM_MAX_PERCENT}`);
      }
      sellerPercent = Math.round(n * 100) / 100;
    } else {
      if (!isValidObjectId(input.productId)) throw new BadRequestException('Invalid productId');
      const product: any = await this.db.repositories.productModel
        .findOne({ _id: input.productId, storeId, isDelete: false }).select('premiumDiscountPercent premiumOptOut').lean();
      if (!product) throw new NotFoundException('Product not found');
      sellerPercent = premiumPercentFor(product, store);
    }
    const terms = this.premiumEntitlements ? await this.premiumEntitlements.getTerms() : DEFAULT_PREMIUM_TERMS;
    const calc = premiumLinePrice(price, null, sellerPercent, terms.platformPercent);
    if (!calc.applies) return null;
    const saleValue = this.round(calc.unit + calc.platformUnitDiscount);
    let fee: number;
    try {
      const r = await this.perTypePlatformFee(saleValue, currency, [{ type, totalPrice: saleValue, quantity: 1, feePercent: terms.sellerFeePercent }]);
      fee = r ? r.platformFee : 0;
    } catch {
      return null;
    }
    return {
      memberPrice: calc.unit,
      sellerPercent: calc.sellerPercent,
      platformPercent: calc.platformPercent,
      memberDiscountPercent: calc.totalPercent,
      platformFunded: calc.platformUnitDiscount,
      saleValue,
      feePercent: terms.sellerFeePercent,
      fee,
      net: this.round(saleValue - fee),
    };
  }

  /**
   * ESTIMATE of money still to come from open orders (nothing is credited yet): unpaid COD packages that
   * Edudeen's courier collects, and paid packages whose sale credit has not been written. Seller-collected
   * COD is NOT counted (the seller holds that cash; only the commission is debited later). The platform fee is
   * the configured one, estimated. Packages in another currency are skipped and counted in `skipped`.
   */
  private async estimateOpenOrders(storeId: string, currency: string) {
    const out = { amount: 0, feeEstimate: 0, orders: 0, toShip: 0, openOrders: 0, platformCollectedCod: 0, sellerCollectedCod: 0, skipped: 0, feeEstimateOk: true, capped: false };
    let orders: any[] = [];
    try {
      orders = await this.db.repositories.orderModel
        .find({ isFreeClaim: { $ne: true }, sellerOrders: { $elemMatch: { storeId, status: { $in: ['pending', 'processing', 'shipped', 'delivered'] } } } })
        .select('currency paymentType isPaid sellerOrders')
        .sort({ createdAt: -1 }).limit(500).lean() as any[];
    } catch { return out; }

    type Cand = { order: any; so: any; amount: number; cod: boolean };
    const candidates: Cand[] = [];
    for (const order of orders) {
      for (const so of order.sellerOrders ?? []) {
        if (so.storeId !== storeId || !['pending', 'processing', 'shipped', 'delivered'].includes(so.status)) continue;
        const open = ['pending', 'processing', 'shipped'].includes(so.status);
        if (open) { out.openOrders++; if (so.status !== 'shipped') out.toShip++; }
        const cod = order.paymentType === 'cash_on_delivery';
        const paid = so.isPaid === true || order.isPaid === true;
        if (cod && paid) continue;
        if (!cod && !(paid && open)) continue;
        const amount = so.settlementCurrency === currency && so.settlementAmount != null ? Number(so.settlementAmount)
          : order.currency === currency ? Number(so.subtotal ?? 0) : null;
        if (amount === null) { out.skipped++; continue; }
        if (cod && cashMode(so) === 'seller') { out.sellerCollectedCod++; continue; }
        candidates.push({ order, so, amount, cod });
      }
    }

    // A paid package that already has its sale credit is part of "Clearing", not of this estimate.
    const paidIds = candidates.filter((c) => !c.cod).map((c) => String(c.order._id));
    let credited = new Set<string>();
    if (paidIds.length) {
      const rows: any[] = await this.txModel.find({ storeId, type: 'sale', referenceType: 'order', referenceId: { $in: paidIds } }).select('referenceId').lean().catch(() => []);
      credited = new Set(rows.map((r) => String(r.referenceId)));
    }
    const counted = candidates.filter((c) => c.cod || !credited.has(String(c.order._id)));
    out.capped = counted.length > 200;
    for (const c of counted.slice(0, 200)) {
      let fee = 0;
      try {
        fee = (await this.platformCommission(storeId, c.amount, currency, feeItemsFor(c.so))).platformFee;
      } catch { out.feeEstimateOk = false; }
      out.amount += c.amount - fee;
      out.feeEstimate += fee;
      out.orders++;
      if (c.cod) out.platformCollectedCod++;
    }
    out.amount = this.round(out.amount);
    out.feeEstimate = this.round(out.feeEstimate);
    return out;
  }

  /** Every ledger row of the month for one wallet, capped. `truncated` = the month has more rows than we read. */
  private async loadMonthLedger(storeId: string, currency: string, from: Date, to: Date) {
    const cap = 20000;
    const rows: any[] = await this.txModel.find({ storeId, currency, createdAt: { $gte: from, $lt: to } })
      .select('type amount status referenceId referenceType createdAt metadata').sort({ createdAt: -1 }).limit(cap + 1).lean();
    return { rows: rows.slice(0, cap), truncated: rows.length > cap };
  }

  private async orderNumbersFor(ids: string[]): Promise<Map<string, string>> {
    const map = new Map<string, string>();
    const valid = [...new Set(ids)].filter((id) => isValidObjectId(id)).slice(0, 5000);
    if (!valid.length) return map;
    const rows: any[] = await this.db.repositories.orderModel.find({ _id: { $in: valid } }).select('orderNumber').lean().catch(() => []);
    for (const r of rows) map.set(String(r._id), r.orderNumber ?? String(r._id));
    return map;
  }

  private async monthStatementData(sellerId: string, storeId: string, query: { month?: string; currency?: string }) {
    const store: any = await this.verifyStoreOwnership(sellerId, storeId);
    const currency = await this.resolveWalletCurrency(storeId, store, query.currency);
    const { month, from, to } = this.resolveMonth(query.month);
    const nextTo = new Date(Date.UTC(to.getUTCFullYear(), to.getUTCMonth() + 1, 1));
    const [{ rows, truncated }, payouts] = await Promise.all([
      this.loadMonthLedger(storeId, currency, from, to),
      this.settlementPayoutQuery([storeId], currency, month, to, nextTo),
    ]);
    const payout: any = this.pickSettlementPayout(payouts as any[], month, to, nextTo);
    const { lines, totals } = buildStatementLines(rows as LedgerTx[], { monthPayoutCompleted: payout?.status === 'completed' });
    return { store, currency, month, lines, totals, truncated, payout };
  }

  /** One statement line per order for a month (25/page): the rows add up to `totals`. */
  async getEarningsStatement(sellerId: string, storeId: string, query: { month?: string; currency?: string; page?: any; limit?: any }) {
    const d = await this.monthStatementData(sellerId, storeId, query);
    const page = Math.max(1, clampInt(query.page, 1, 1, 100000));
    const limit = clampInt(query.limit, 25, 1, 100);
    const slice = d.lines.slice((page - 1) * limit, page * limit);
    const numbers = await this.orderNumbersFor(slice.map((l) => l.orderId ?? '').filter(Boolean));
    return {
      month: d.month, currency: d.currency, totals: d.totals, truncated: d.truncated,
      total: d.lines.length, page, limit, pages: Math.max(1, Math.ceil(d.lines.length / limit)),
      rows: slice.map((l) => ({ ...l, orderNumber: l.orderId ? (numbers.get(l.orderId) ?? null) : null, statusText: lineStatusText(l) })),
      payout: d.payout ? { id: String(d.payout._id), status: d.payout.status, amount: d.payout.amount, createdAt: d.payout.createdAt, processedAt: d.payout.processedAt ?? null } : null,
    };
  }

  /** CSV or PDF of the whole month. Owner-only; the audit entry is awaited (no log = no download). */
  async exportEarningsStatement(sellerId: string, storeId: string, query: { month?: string; currency?: string; format?: string }, ip?: string, userAgent?: string): Promise<{ body: Buffer | string; contentType: string; filename: string }> {
    const format = query.format === 'pdf' ? 'pdf' : query.format === 'csv' || !query.format ? 'csv' : null;
    if (!format) throw new BadRequestException('format must be csv or pdf');
    const d = await this.monthStatementData(sellerId, storeId, query);
    const capped = d.lines.slice(0, EXPORT_ROW_CAP);
    const truncated = d.truncated || d.lines.length > EXPORT_ROW_CAP;
    const numbers = await this.orderNumbersFor(capped.map((l) => l.orderId ?? '').filter(Boolean));

    const logged = await this.activityLogService.log({
      storeId, category: 'finance', action: 'earnings_statement_downloaded',
      description: `Downloaded the ${d.month} earnings statement (${format.toUpperCase()}, ${d.currency}).`,
      actorId: sellerId, actorRole: 'seller', targetId: storeId, targetType: 'store',
      metadata: { month: d.month, currency: d.currency, format, rows: capped.length }, ip, userAgent,
    });
    if (logged === false) throw new ServiceUnavailableException('Could not record this download - please try again.');

    const filename = `earnings-${d.month}-${d.currency}.${format}`;
    if (format === 'csv') {
      return { body: statementCsv({ month: d.month, currency: d.currency, orderNumbers: numbers }, capped, d.totals, truncated), contentType: 'text/csv', filename };
    }
    return { body: await this.statementPdf(d.store?.name ?? 'Store', d.month, d.currency, capped, d.totals, numbers, truncated), contentType: 'application/pdf', filename };
  }

  private async statementPdf(storeName: string, month: string, currency: string, lines: any[], totals: any, numbers: Map<string, string>, truncated: boolean): Promise<Buffer> {
    const { PDFDocument, StandardFonts, rgb } = await import('pdf-lib');
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const bold = await doc.embedFont(StandardFonts.HelveticaBold);
    const ascii = (s: string) => String(s ?? '').replace(/[^\x20-\x7E]/g, '?');
    const money = (n: number) => `${currency} ${currency === 'PKR' ? Math.round(n).toLocaleString('en-US') : n.toFixed(2)}`;
    const W = 595, H = 842, M = 36;
    const cols = [M, M + 62, M + 150, M + 218, M + 288, M + 350, M + 410, M + 475];
    let page = doc.addPage([W, H]);
    let y = H - M;
    const text = (s: string, x: number, size = 8, f = font, right = false) => {
      const t = ascii(s);
      page.drawText(t, { x: right ? x - f.widthOfTextAtSize(t, size) : x, y, size, font: f, color: rgb(0.1, 0.1, 0.1) });
    };
    const header = () => {
      ['Date', 'Order', 'Status'].forEach((h, i) => text(h, cols[[0, 1, 2][i]], 8, bold));
      ['Gross', 'Fee', 'Processing', 'Refund', 'Net'].forEach((h, i) => text(h, cols[i + 3] + 56, 8, bold, true));
      y -= 12;
    };
    text(`Earnings statement - ${ascii(storeName)}`, M, 14, bold); y -= 18;
    text(`${month}  |  ${currency}  |  Generated ${new Date().toISOString().slice(0, 10)}`, M, 9); y -= 22;
    header();
    for (const l of lines) {
      if (y < M + 40) { page = doc.addPage([W, H]); y = H - M; header(); }
      text(l.date.slice(0, 10), cols[0]);
      text(l.orderId ? (numbers.get(l.orderId) ?? l.orderId).slice(0, 18) : '-', cols[1]);
      text(lineStatusText(l).slice(0, 24), cols[2]);
      [l.gross, l.platformFee, l.processingFee, l.refund, l.net].forEach((v: number, i: number) => text(money(v), cols[i + 3] + 56, 8, font, true));
      y -= 11;
    }
    if (y < M + 60) { page = doc.addPage([W, H]); y = H - M; }
    y -= 8;
    text('TOTAL', cols[0], 9, bold);
    [totals.gross, totals.platformFee, totals.processingFee, totals.refunds, totals.net].forEach((v: number, i: number) => text(money(v), cols[i + 3] + 56, 9, bold, true));
    if (truncated) { y -= 16; text('TRUNCATED: more rows exist than are listed here; totals cover the rows listed only.', M, 8); }
    return Buffer.from(await doc.save());
  }

  /**
   * Admin monthly settlement sheet — one row per store with ledger activity
   * in `month` (for `currency`) or a non-zero current balance in it. `net` is
   * the month's wallet movement (see summarizeMonthlyLedger); balances are
   * current snapshots, and `payout` is the payout settling that month.
   */
  async adminGetMonthlySettlement(query: { month?: string; currency?: string }) {
    const { month, from, to } = this.resolveMonth(query.month);
    const nextTo = new Date(Date.UTC(to.getUTCFullYear(), to.getUTCMonth() + 1, 1));
    const currency = query.currency?.trim().toUpperCase() || 'USD';

    const [summaries, balances] = await Promise.all([
      this.summarizeMonthlyLedger({ currency, createdAt: { $gte: from, $lt: to } }),
      this.balanceModel.find({
        currency,
        $or: [{ availableBalance: { $ne: 0 } }, { pendingBalance: { $ne: 0 } }],
      }).lean(),
    ]);

    const summaryByStore = new Map(summaries.map((s) => [s.storeId, s]));
    const balanceByStore = new Map((balances as any[]).map((b) => [b.storeId, b]));
    const storeIds = [...new Set([...summaryByStore.keys(), ...balanceByStore.keys()])];

    const [stores, methods, payouts] = await Promise.all([
      this.storeModel.find({ _id: { $in: storeIds } }).select('name sellerId').lean(),
      this.methodModel.find({ storeId: { $in: storeIds }, currency, isDefault: true }).lean(),
      this.settlementPayoutQuery(storeIds, currency, month, to, nextTo),
    ]);
    // Stores missing from the balance query above (zero balance, activity only) still need their current snapshot.
    const missingBalanceIds = storeIds.filter((id) => !balanceByStore.has(id));
    if (missingBalanceIds.length > 0) {
      const extra = await this.balanceModel.find({ storeId: { $in: missingBalanceIds }, currency }).lean();
      for (const b of extra as any[]) balanceByStore.set(b.storeId, b);
    }

    const storeMap = new Map((stores as any[]).map((s) => [s._id.toString(), s]));
    const sellerIds = [...new Set(storeIds.map((id) =>
      summaryByStore.get(id)?.sellerId ?? balanceByStore.get(id)?.sellerId ?? storeMap.get(id)?.sellerId?.toString(),
    ).filter(Boolean))];
    const sellers = await this.sellerModel.find({ _id: { $in: sellerIds } }).select('name').lean();
    const sellerMap = new Map((sellers as any[]).map((s) => [s._id.toString(), s]));
    const methodMap = new Map((methods as any[]).map((m) => [m.storeId, m]));
    const payoutsByStore = new Map<string, any[]>();
    for (const p of payouts as any[]) payoutsByStore.set(p.storeId, [...(payoutsByStore.get(p.storeId) ?? []), p]);

    const rows = storeIds.map((storeId) => {
      const s = summaryByStore.get(storeId);
      const b = balanceByStore.get(storeId);
      const sellerId = s?.sellerId ?? b?.sellerId ?? storeMap.get(storeId)?.sellerId?.toString() ?? null;
      const method = methodMap.get(storeId);
      const payout = this.pickSettlementPayout(payoutsByStore.get(storeId) ?? [], month, to, nextTo);
      return {
        storeId,
        storeName: storeMap.get(storeId)?.name ?? 'Unknown store',
        sellerId,
        sellerName: (sellerId && sellerMap.get(sellerId)?.name) || 'Unknown seller',
        grossSales: s?.grossSales ?? 0,
        commission: s?.commission ?? 0,
        net: s?.net ?? 0,
        availableBalance: b?.availableBalance ?? 0,
        pendingBalance: b?.pendingBalance ?? 0,
        payoutMethod: method
          ? { id: method._id.toString(), type: method.type, bankName: method.bankName ?? null, last4: method.accountLast4 ?? null, status: method.status }
          : null,
        payout: payout ? { id: payout._id.toString(), status: payout.status, amount: payout.amount } : null,
      };
    }).sort((a, b) => b.availableBalance - a.availableBalance);

    return {
      month,
      currency,
      totals: {
        sellers: rows.length,
        grossSales: this.round(rows.reduce((sum, r) => sum + r.grossSales, 0)),
        commission: this.round(rows.reduce((sum, r) => sum + r.commission, 0)),
        netOwedToSellers: this.round(rows.reduce((sum, r) => sum + r.net, 0)),
        payoutsCreated: rows.filter((r) => r.payout !== null).length,
      },
      rows,
    };
  }

  /**
   * Admin "run monthly settlement" — for every seller balance (optionally one
   * currency) whose availableBalance ≥ the platform minimum, with an active
   * default payout method in that currency and no payout already
   * pending/processing, sweeps the full available balance into a payout via
   * the shared `debitAndCreatePayout` path (source 'scheduled_auto', note
   * "Monthly settlement YYYY-MM"). Payouts then go through the normal admin
   * approve/reject queue. `month` labels the settlement (defaults to the
   * previous UTC month — a run on the 1st settles the month just ended).
   * One store's failure never aborts the run.
   */
  async adminRunMonthlySettlement(
    adminId: string, opts: { currency?: string; month?: string }, ip?: string, userAgent?: string,
  ) {
    const month = opts.month ? this.resolveMonth(opts.month).month : this.previousMonthLabel();
    const note = this.settlementNote(month);
    const filter: Record<string, any> = {};
    if (opts.currency) filter.currency = opts.currency.trim().toUpperCase();
    const balances = await this.balanceModel.find(filter).lean();

    const minimums = new Map<string, number>();
    const totalsByCurrency = new Map<string, number>();
    const details: Array<{ storeId: string; currency: string; result: 'created' | 'skipped'; reason?: string; amount?: number; payoutId?: string }> = [];
    let created = 0;
    let totalAmount = 0;

    for (const b of balances as any[]) {
      const currency = b.currency || 'USD';
      const skip = (reason: string) => details.push({ storeId: b.storeId, currency, result: 'skipped', reason });
      try {
        if (!minimums.has(currency)) minimums.set(currency, await this.adminConfigService.getPayoutMinimum(currency));
        const amount = this.round(b.availableBalance ?? 0);
        if (amount < minimums.get(currency)! || amount <= 0) { skip('below_minimum'); continue; }
        if (!(await this.isKycApproved(b.sellerId))) { skip('kyc_not_approved'); continue; }

        const [method, inFlight] = await Promise.all([
          this.methodModel.findOne({ storeId: b.storeId, currency, isDefault: true, status: 'active' }),
          this.payoutModel.exists({ storeId: b.storeId, currency, status: { $in: ['pending', 'processing'] } }),
        ]);
        if (!method) { skip('no_active_default_payout_method'); continue; }
        if (inFlight) { skip('payout_already_pending'); continue; }

        const payout = await this.withTransaction((session) =>
          this.debitAndCreatePayout(session, b.storeId, b.sellerId, currency, amount, method, note, 'scheduled_auto'),
        );
        created++;
        totalAmount = this.round(totalAmount + amount);
        totalsByCurrency.set(currency, this.round((totalsByCurrency.get(currency) ?? 0) + amount));
        details.push({ storeId: b.storeId, currency, result: 'created', amount, payoutId: (payout as any)._id.toString() });

        this.notificationsService.notify({
          recipientId: b.sellerId,
          recipientRole: 'seller',
          type: NOTIFICATION_TYPES.PAYOUT_AUTO_INITIATED,
          title: 'Monthly payout initiated',
          body: `Your ${month} settlement of ${currency} ${amount.toFixed(2)} (net of platform commission) has been queued to your ${method.bankName || method.type} account.`,
          data: { payoutId: (payout as any)._id.toString(), storeId: b.storeId },
        }).catch(() => {});
      } catch (err: any) {
        skip(err?.message || 'error');
      }
    }

    const skipped = details.length - created;
    const byCurrency = [...totalsByCurrency.entries()].map(([c, amount]) => ({ currency: c, amount }));

    this.activityLogService.log({
      storeId: 'platform',
      category: 'finance',
      action: 'monthly_settlement_run',
      description: `Monthly settlement ${month}${filter.currency ? ` (${filter.currency})` : ''} run — ${created} payout(s) created, ${skipped} skipped${byCurrency.length ? `; ${byCurrency.map((c) => `${c.currency} ${c.amount.toFixed(2)}`).join(', ')}` : ''}`,
      actorId: adminId,
      actorRole: 'admin',
      targetType: 'payout',
      ip, userAgent,
      metadata: { month, currency: filter.currency ?? null, created, skipped, byCurrency },
    });

    return { month, created, skipped, totalAmount, byCurrency, details };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // ADMIN — platform-wide drill-down + payout lifecycle management.
  // Admins act on any store, so these skip seller-ownership checks (existence
  // only, via `verifyStoreExistsForAdmin`) and skip storeId-scoping on ledger
  // queries where the admin explicitly wants a platform-wide view.
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * The seller "wallet inspector" for admins — a store can hold a balance
   * and payout schedule in more than one currency (USD from Stripe sales,
   * PKR from Pakistan manual-transfer sales — see SellerBalance.currency),
   * so this fetches every currency's document rather than just the USD one,
   * to avoid a PKR-only seller looking like they have zero balance.
   */
  async adminGetSellerFinancialDetails(storeId: string) {
    const store = await this.verifyStoreExistsForAdmin(storeId);

    const [balances, schedules, methods, recentPayouts, seller] = await Promise.all([
      this.balanceModel.find({ storeId }).lean(),
      this.scheduleModel.find({ storeId }).lean(),
      this.methodModel.find({ storeId }).sort({ isDefault: -1, createdAt: -1 }).lean(),
      this.payoutModel.find({ storeId }).sort({ createdAt: -1 }).limit(10).lean(),
      this.sellerModel.findById(store.sellerId).select('name email').lean(),
    ]);

    // A brand-new store has no balance doc yet in any currency — show a
    // zeroed USD placeholder rather than an empty array.
    const balanceRows = balances.length > 0 ? balances : [{
      currency: 'USD', availableBalance: 0, pendingBalance: 0,
      totalRevenue: 0, totalFees: 0, totalRefunds: 0, totalPayouts: 0,
      isFlaggedForReview: false, flaggedReason: null,
    }];

    return {
      store: { storeId, name: store.name, sellerId: store.sellerId },
      seller: seller ? { name: (seller as any).name, email: (seller as any).email } : null,
      balances: (balanceRows as any[]).map((b) => ({
        currency: b.currency,
        availableBalance: b.availableBalance,
        pendingBalance: b.pendingBalance,
        totalRevenue: b.totalRevenue,
        totalFees: b.totalFees,
        totalRefunds: b.totalRefunds,
        totalPayouts: b.totalPayouts,
        isFlaggedForReview: b.isFlaggedForReview ?? false,
        flaggedReason: b.flaggedReason ?? null,
      })),
      payoutSchedules: (schedules as any[]).map((s) => ({
        currency: s.currency,
        frequency: s.frequency,
        isEnabled: s.isEnabled,
        minimumAmount: s.minimumAmount,
        nextPayoutAt: s.nextPayoutAt,
      })),
      payoutMethods: methods,
      recentPayouts,
    };
  }

  async adminGetSellerTransactions(storeId: string, query: any) {
    await this.verifyStoreExistsForAdmin(storeId);
    const filter = this.buildTransactionFilter(query, { storeId });
    return this.queryTransactions(filter, query);
  }

  /**
   * Admin-only refinement — `Transaction` doesn't carry a payment method
   * (only `Order.paymentType` does), so a `paymentMethodType` filter
   * (stripe / cash_on_delivery / manual_bank_transfer) resolves the matching
   * order ids first and constrains the ledger query to those.
   */
  private async applyPaymentMethodTypeFilter(filter: Record<string, any>, paymentMethodType?: string): Promise<Record<string, any>> {
    if (!paymentMethodType) return filter;
    const orders = await this.db.repositories.orderModel.find({ paymentType: paymentMethodType }).select('_id').lean();
    return { ...filter, referenceId: { $in: (orders as any[]).map((o) => o._id.toString()) }, referenceType: 'order' };
  }

  async adminGetPlatformTransactions(query: any) {
    const filter = await this.applyPaymentMethodTypeFilter(this.buildTransactionFilter(query), query.paymentMethodType);
    return this.queryTransactions(filter, query);
  }

  async adminExportTransactionsCsv(query: any): Promise<string> {
    const filter = await this.applyPaymentMethodTypeFilter(this.buildTransactionFilter(query), query.paymentMethodType);
    const txs = await this.txModel.find(filter).sort({ createdAt: -1 }).limit(EXPORT_ROW_CAP + 1).lean();
    return this.transactionsToCsv(txs.slice(0, EXPORT_ROW_CAP), txs.length > EXPORT_ROW_CAP);
  }

  async adminGetPayoutQueue(query: any) {
    const page  = Math.max(1, clampInt(query.page, 1, 1, 100000));
    const limit = Math.min(100, clampInt(query.limit, 20, 1, 100));
    const skip  = (page - 1) * limit;

    const filter: Record<string, any> = {};
    for (const k of ['status', 'storeId', 'sellerId'] as const) {
      const v = query[k];
      if (v === undefined || v === null || v === '') continue;
      if (typeof v !== 'string' || v.length > 100) throw new BadRequestException(`${k} is not valid`);
      filter[k] = v;
    }

    const [payouts, total, statusRows] = await Promise.all([
      this.payoutModel.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      this.payoutModel.countDocuments(filter),
      // Grouped by currency too: a PKR and a USD payout must never be summed into one figure.
      this.payoutModel.aggregate([{ $group: { _id: { status: '$status', currency: { $ifNull: ['$currency', 'USD'] } }, count: { $sum: 1 }, amount: { $sum: '$amount' } } }]),
    ]);

    // `amount` = USD payouts only (kept so older clients still read a number); the full split is in `byCurrency`.
    const statusCounts: Record<string, { count: number; amount: number; byCurrency: { currency: string; count: number; amount: number }[] }> = {
      pending: { count: 0, amount: 0, byCurrency: [] }, processing: { count: 0, amount: 0, byCurrency: [] },
      completed: { count: 0, amount: 0, byCurrency: [] }, failed: { count: 0, amount: 0, byCurrency: [] },
    };
    for (const row of statusRows) {
      const bucket = statusCounts[row._id?.status];
      if (!bucket) continue;
      const currency = row._id.currency as string;
      bucket.count += row.count;
      bucket.byCurrency.push({ currency, count: row.count, amount: this.round(row.amount) });
      if (currency === 'USD') bucket.amount = this.round(bucket.amount + row.amount);
    }

    return { payouts, total, page, limit, pages: Math.ceil(total / limit), statusCounts };
  }

  /** Distinguishes "no such payout" from "already actioned" after a failed atomic claim. */
  private async throwPayoutNotActionable(payoutId: string, verb: string): Promise<never> {
    const existing = await this.payoutModel.findById(payoutId).select('status').lean<{ status: string }>();
    if (!existing) throw new NotFoundException('Payout not found');
    throw new BadRequestException(`Cannot ${verb} a payout with status "${existing.status}"`);
  }

  /**
   * Marks a pending/processing payout as completed. There is no live payment-processor
   * integration anywhere in this codebase (payouts, like COD orders, are fulfilled
   * manually outside the app) — this records that an admin has confirmed the transfer
   * was actually sent via their bank/PayPal/Stripe dashboard. It does not itself move money.
   */
  async adminApprovePayout(payoutId: string, adminId: string, ip?: string, userAgent?: string) {
    // The method may have been edited (back to pending_verification) or deleted
    // after the seller requested this payout — never wire money to a destination
    // nobody has verified. The admin can reject instead.
    const pending = await this.payoutModel.findOne({ _id: payoutId, status: { $in: ['pending', 'processing'] } }).select('payoutMethodId storeId sellerId').lean<{ payoutMethodId: string; storeId: string; sellerId: string }>();
    if (pending && await this.isPayoutHold(pending.storeId, pending.sellerId)) {
      throw new BadRequestException('This seller is suspended - the payout is on hold. Unsuspend the seller to pay it, or reject it to return the money to their balance');
    }
    if (pending && !(await this.isKycApproved(pending.sellerId))) {
      throw new BadRequestException('This seller has not completed identity verification (KYC). Approve their KYC first, or reject this payout to return the money to their balance');
    }
    if (pending && this.trust) {
      // Trust & Safety: bank details just changed, refund/cancel spikes, shared accounts, self-orders.
      const blocked = await this.trust.payoutCheck(payoutId);
      if (blocked) throw new BadRequestException(blocked);
    }
    if (pending && pending.payoutMethodId !== 'admin-manual') {
      const method = await this.methodModel.findById(pending.payoutMethodId).select('status').lean<{ status: string }>();
      if (!method || method.status !== 'active') {
        throw new BadRequestException('The payout method is no longer verified — reject this payout, or have the seller re-verify the method');
      }
    }

    // Atomic claim: only one caller can move the payout out of pending/processing,
    // so a double-click or a racing reject/approve can never both act on it.
    const payout = await this.payoutModel.findOneAndUpdate(
      { _id: payoutId, status: { $in: ['pending', 'processing'] } },
      { $set: { status: 'completed', processedAt: new Date() } },
      { returnDocument: 'after' },
    );
    if (!payout) return this.throwPayoutNotActionable(payoutId, 'approve');

    this.activityLogService.log({
      storeId: payout.storeId,
      category: 'finance',
      action: 'payout_approved',
      description: `Payout of ${payout.currency || 'USD'} ${payout.amount.toFixed(2)} approved and marked completed`,
      actorId: adminId,
      actorRole: 'admin',
      targetId: payoutId,
      targetType: 'payout',
      ip, userAgent,
    });

    this.notificationsService.notify({
      recipientId: payout.sellerId,
      recipientRole: 'seller',
      type: NOTIFICATION_TYPES.PAYOUT_COMPLETED,
      title: 'Payout completed',
      body: `Your ${payout.currency || 'USD'} ${payout.amount.toFixed(2)} payout has been sent.`,
      data: { payoutId },
    }).catch(() => {});

    return payout;
  }

  /** Rejects a pending/processing payout and returns the deducted funds to the seller's available balance via a reversing ledger entry (the original ledger history is never edited). */
  async adminRejectPayout(payoutId: string, adminId: string, reason: string, ip?: string, userAgent?: string) {
    const payout = await this.withTransaction(async (session) => {
      // Claim first, inside the transaction: a concurrent reject/approve either
      // wins the claim (and we find nothing to do) or conflicts and retries.
      // Nothing is credited unless THIS call moved the payout to 'failed'.
      const claimed = await this.payoutModel.findOneAndUpdate(
        { _id: payoutId, status: { $in: ['pending', 'processing'] } },
        { $set: { status: 'failed', failureReason: reason, processedAt: new Date() } },
        { returnDocument: 'after', session },
      );
      if (!claimed) return this.throwPayoutNotActionable(payoutId, 'reject');

      const currency = claimed.currency || 'USD';
      const balance = await this.getOrCreateBalance(claimed.storeId, claimed.sellerId, currency, session);
      const balanceBefore = balance.availableBalance;
      balance.availableBalance = this.round(balance.availableBalance + claimed.amount);
      balance.totalPayouts = this.round(balance.totalPayouts - claimed.amount);
      this.reevaluateDebtFlag(balance);
      await balance.save({ session });

      const tx = new this.txModel({
        storeId: claimed.storeId,
        sellerId: claimed.sellerId,
        currency,
        type: 'adjustment',
        amount: claimed.amount,
        balanceBefore,
        balanceAfter: balance.availableBalance,
        description: `Payout rejected — funds returned (${reason})`,
        referenceId: payoutId,
        referenceType: 'payout',
        status: 'completed',
        metadata: { rejectedBy: adminId, reason },
      });
      await tx.save({ session });
      return claimed;
    });

    this.activityLogService.log({
      storeId: payout.storeId,
      category: 'finance',
      action: 'payout_rejected',
      description: `Payout of ${payout.currency || 'USD'} ${payout.amount.toFixed(2)} rejected — ${reason}`,
      actorId: adminId,
      actorRole: 'admin',
      targetId: payoutId,
      targetType: 'payout',
      ip, userAgent,
    });

    this.notificationsService.notify({
      recipientId: payout.sellerId,
      recipientRole: 'seller',
      type: NOTIFICATION_TYPES.PAYOUT_REJECTED,
      title: 'Payout rejected',
      body: `Your ${payout.currency || 'USD'} ${payout.amount.toFixed(2)} payout was rejected (${reason}) — the funds have been returned to your available balance.`,
      data: { payoutId, reason },
    }).catch(() => {});

    return payout;
  }

  /** Re-attempts a previously-rejected payout — re-deducts the balance (rejecting already refunded it) and puts it back into `processing`. */
  async adminRetryFailedPayout(payoutId: string, adminId: string, ip?: string, userAgent?: string) {
    const payout = await this.withTransaction(async (session) => {
      // Claim inside the transaction so two concurrent retries can't both
      // re-deduct; if the balance check below throws, the claim rolls back too.
      const claimed = await this.payoutModel.findOneAndUpdate(
        { _id: payoutId, status: 'failed' },
        { $set: { status: 'processing', failureReason: null, processedAt: null } },
        { returnDocument: 'after', session },
      );
      if (!claimed) {
        if (!(await this.payoutModel.exists({ _id: payoutId }))) throw new NotFoundException('Payout not found');
        throw new BadRequestException('Only failed payouts can be retried');
      }

      // The method may have been rejected / deactivated since the payout failed — never re-queue money to it.
      // (Off-platform manual payouts have no method document, so only real method ids are checked.)
      if (claimed.payoutMethodId && isValidObjectId(claimed.payoutMethodId)) {
        const method = await this.methodModel.findOne({ _id: claimed.payoutMethodId, storeId: claimed.storeId }).session(session).select('status').lean<{ status: string }>();
        if (!method) throw new BadRequestException('Cannot retry — the payout method no longer exists');
        if (method.status !== 'active') throw new BadRequestException('Cannot retry — the payout method is not active any more');
      }

      const currency = claimed.currency || 'USD';
      const balance = await this.getOrCreateBalance(claimed.storeId, claimed.sellerId, currency, session);
      if (claimed.amount > balance.availableBalance) {
        throw new BadRequestException(
          `Cannot retry — available balance (${currency} ${balance.availableBalance.toFixed(2)}) is less than the payout amount (${currency} ${claimed.amount.toFixed(2)})`,
        );
      }

      const balanceBefore = balance.availableBalance;
      balance.availableBalance = this.round(balance.availableBalance - claimed.amount);
      balance.totalPayouts = this.round(balance.totalPayouts + claimed.amount);
      await balance.save({ session });

      const tx = new this.txModel({
        storeId: claimed.storeId,
        sellerId: claimed.sellerId,
        currency,
        type: 'payout',
        amount: -claimed.amount,
        balanceBefore,
        balanceAfter: balance.availableBalance,
        description: `Payout retry — ${claimed.payoutMethodSnapshot?.bankName || claimed.payoutMethodSnapshot?.type || 'payout method'}`,
        referenceId: payoutId,
        referenceType: 'payout',
        status: 'completed',
        metadata: { retriedBy: adminId },
      });
      await tx.save({ session });
      return claimed;
    });

    await this.activityLogService.log({
      storeId: payout.storeId,
      category: 'finance',
      action: 'payout_retried',
      description: `Payout of ${payout.currency || 'USD'} ${payout.amount.toFixed(2)} re-queued for processing`,
      actorId: adminId,
      actorRole: 'admin',
      targetId: payoutId,
      targetType: 'payout',
      ip, userAgent,
    });

    this.notificationsService.notify({
      recipientId: payout.sellerId,
      recipientRole: 'seller',
      type: NOTIFICATION_TYPES.PAYOUT_RETRIED,
      title: 'Payout re-queued',
      body: `Your ${payout.currency || 'USD'} ${payout.amount.toFixed(2)} payout is being processed again.`,
      data: { payoutId },
    }).catch(() => {});

    return payout;
  }

  /** Admin-initiated off-cycle payout (corrections/manual reconciliation) — completed immediately, no approval step needed since an admin is the one creating it. */
  async adminCreateManualPayout(
    storeId: string, adminId: string,
    amount: number, payoutMethodId: string | undefined, notes: string | undefined,
    ip?: string, userAgent?: string,
    requestedCurrency?: string,
  ) {
    const store = await this.verifyStoreExistsForAdmin(storeId);
    await this.assertKycApproved(store.sellerId, true);
    amount = this.normalizeAmount(amount);
    if (amount > MANUAL_PAYOUT_MAX) throw new BadRequestException(`A single manual payout cannot exceed ${MANUAL_PAYOUT_MAX.toLocaleString('en-US')}`);
    if (requestedCurrency !== undefined && !MANUAL_PAYOUT_CURRENCIES.includes(requestedCurrency)) {
      throw new BadRequestException(`Currency must be one of ${MANUAL_PAYOUT_CURRENCIES.join(', ')}`);
    }

    let methodSnapshot: { type: string; bankName: string | null; accountLast4?: string } = {
      type: 'manual', bankName: null, accountLast4: 'ADMIN',
    };
    let resolvedMethodId = 'admin-manual';
    // Off-platform payouts: the admin names the currency (default = the store's settlement currency, else USD)
    // and the balance debited is that currency's balance — never silently USD.
    let currency = requestedCurrency || (store as any).currency || 'USD';
    if (payoutMethodId) {
      const method = await this.methodModel.findOne({ _id: payoutMethodId, storeId });
      if (!method) throw new NotFoundException('Payout method not found');
      if (method.status !== 'active') throw new BadRequestException('Payout method is not verified/active');
      const methodCurrency = method.currency || 'USD';
      if (requestedCurrency && requestedCurrency !== methodCurrency) {
        throw new BadRequestException(`This payout method pays in ${methodCurrency}, not ${requestedCurrency}`);
      }
      methodSnapshot = { type: method.type, bankName: method.bankName, accountLast4: method.accountLast4 ?? undefined };
      resolvedMethodId = payoutMethodId;
      currency = methodCurrency;
    }
    if (!MANUAL_PAYOUT_CURRENCIES.includes(currency)) currency = 'USD';

    const payout = await this.withTransaction(async (session) => {
      const balance = await this.getOrCreateBalance(storeId, store.sellerId, currency, session);
      if (amount > balance.availableBalance) {
        throw new BadRequestException(`Insufficient balance — available: ${currency} ${balance.availableBalance.toFixed(2)}`);
      }
      // Duplicate guard: a double-click / retry issuing the same manual payout
      // within a minute. Concurrent calls both touch this balance doc, so the
      // transaction serialises them and the second one lands here.
      const duplicate = await this.payoutModel.exists({
        storeId, amount, currency, payoutMethodId: resolvedMethodId, status: 'completed',
        createdAt: { $gte: new Date(Date.now() - 60_000) },
      }).session(session);
      if (duplicate) {
        throw new ConflictException('An identical manual payout was just issued — refusing to pay twice');
      }

      const balanceBefore = balance.availableBalance;
      balance.availableBalance = this.round(balance.availableBalance - amount);
      balance.totalPayouts = this.round(balance.totalPayouts + amount);
      await balance.save({ session });

      const createdPayout = new this.payoutModel({
        storeId, sellerId: store.sellerId, amount, currency,
        payoutMethodId: resolvedMethodId,
        payoutMethodSnapshot: methodSnapshot,
        notes: notes || 'Manual payout issued by admin',
        status: 'completed',
        processedAt: new Date(),
      });
      await createdPayout.save({ session });

      const tx = new this.txModel({
        storeId, sellerId: store.sellerId, currency,
        type: 'payout',
        amount: -amount,
        balanceBefore,
        balanceAfter: balance.availableBalance,
        description: notes || 'Manual payout (admin-initiated)',
        referenceId: (createdPayout as any)._id.toString(),
        referenceType: 'payout',
        status: 'completed',
        metadata: { manualByAdmin: adminId },
      });
      await tx.save({ session });

      return createdPayout;
    });

    await this.activityLogService.log({
      storeId,
      category: 'finance',
      action: 'manual_payout_issued',
      description: `Admin issued a manual payout of ${currency} ${amount.toFixed(2)}`,
      actorId: adminId,
      actorRole: 'admin',
      targetId: (payout as any)._id.toString(),
      targetType: 'payout',
      ip, userAgent,
    });

    return payout;
  }

  /**
   * Promotes sale transactions past the clearing window from `pendingBalance` to
   * `availableBalance` — previously `CLEARING_DAYS` was defined but nothing ever
   * acted on it, so pending balances never became payout-eligible. Idempotent:
   * once a transaction's status flips to `completed` it's excluded from the next run.
   * Invoked hourly by `SchedulerService` and exposed to admins as a manual trigger.
   */
  async processClearingBalances(): Promise<{ processed: number; totalAmount: number; byCurrency: { currency: string; amount: number }[] }> {
    // No single global cutoff — each sale's own `metadata.clearingDays`
    // (set at recordSale time via clearingDaysForRail) decides when IT
    // becomes eligible, since a card-funded sale must clear later than a
    // bank-transfer one. Fetches every still-pending sale and filters in
    // JS rather than in the query — clearingDays varies per row, so a
    // single Mongo date-range filter can't express it directly.
    // Only rows whose OWN window has passed are selected (createdAt + clearingDays <= now, expressed with $expr), read
    // in _id-ordered batches so a large backlog never sits in memory at once. Rows flip to 'completed' as they are
    // claimed; a row that fails stays pending and is skipped by the _id cursor (retried on the next run).
    const now = Date.now();
    const batchSize = CLEARING_BATCH_SIZE;
    const dueFilter = (afterId: unknown): Record<string, any> => ({
      type: 'sale', status: 'pending',
      ...(afterId ? { _id: { $gt: afterId } } : {}),
      $expr: { $lte: [{ $add: ['$createdAt', { $multiply: [{ $ifNull: ['$metadata.clearingDays', CLEARING_DAYS] }, 24 * 60 * 60 * 1000] }] }, new Date(now)] },
    });

    let processed = 0;
    let totalAmount = 0;
    // `totalAmount` blends every currency (kept for backward compatibility)
    // — `byCurrency` is the correct figure to actually display, since PKR
    // and USD amounts cleared in the same run must never be summed together.
    const totalsByCurrency = new Map<string, number>();

    let afterId: unknown = null;
    for (;;) {
      const batch = (await this.txModel.find(dueFilter(afterId)).sort({ _id: 1 }).limit(batchSize).lean()) as any[];
      if (batch.length === 0) break;
      afterId = batch[batch.length - 1]._id;
    for (const tx of batch) {
      const clearingDays = tx.metadata?.clearingDays ?? CLEARING_DAYS;
      const eligibleAt = new Date(tx.createdAt).getTime() + clearingDays * 24 * 60 * 60 * 1000;
      if (eligibleAt > now) continue; // not yet past its own clearing window

      const netAmount = tx.metadata?.netAmount ?? 0;
      const currency = tx.currency || 'USD';
      try {
        const credited = await this.withTransaction(async (session) => {
          // Claim the sale row first. If the hourly cron and an admin trigger (or
          // two instances) race on the same row, only the one that flips
          // pending→completed may credit the balance.
          const claim = await this.txModel.updateOne(
            { _id: tx._id, status: 'pending' },
            { $set: { status: 'completed' } },
            { session },
          );
          if (claim.modifiedCount !== 1) return null;
          if (netAmount > 0) {
            const balance = await this.getOrCreateBalance(tx.storeId, tx.sellerId, currency, session);
            // A refund that overdrew the seller can leave pendingBalance
            // NEGATIVE (see recordRefund). Clamping that to 0 would forgive the
            // debt and release the full sale to availableBalance, so the
            // shortfall is netted against what this sale releases instead —
            // available + pending stays exactly conserved.
            const pendingAfter = this.round(balance.pendingBalance - netAmount);
            if (pendingAfter >= 0) {
              balance.pendingBalance = pendingAfter;
              balance.availableBalance = this.round(balance.availableBalance + netAmount);
            } else {
              balance.pendingBalance = 0;
              balance.availableBalance = this.round(balance.availableBalance + netAmount + pendingAfter);
            }
            this.reevaluateDebtFlag(balance);
            await balance.save({ session });
          }
          return netAmount;
        });
        if (credited === null) continue; // already cleared by someone else
        processed += 1;
        if (credited > 0) {
          totalAmount = this.round(totalAmount + credited);
          totalsByCurrency.set(currency, this.round((totalsByCurrency.get(currency) ?? 0) + credited));
        }
      } catch (err: any) {
        // One poison row must not starve every later sale on every run.
        this.logger.error(`Clearing failed for sale tx ${tx._id}: ${err?.message}`, err?.stack);
      }
    }
      if (batch.length < batchSize) break;
    }

    const byCurrency = [...totalsByCurrency.entries()].map(([currency, amount]) => ({ currency, amount }));
    return { processed, totalAmount, byCurrency };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // INTERNAL — called by other modules (OrdersService, etc.)
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Record a completed sale and deduct platform + processing fees.
   * Call this from OrdersService when an order is marked as completed.
   *
   * The platform-fee rate is now resolved per-store from the store's
   * PlatformPlan (`transactionFeeRate`) instead of the flat `PLATFORM_FEE_RATE`
   * constant — this is the single biggest financial incentive to upgrade a
   * platform tier (3% → 1% → 0.5% → 0%). `PLATFORM_FEE_RATE` remains as the
   * fallback for a store with no platform-plan record yet (pre-launch stores).
   */
  /**
   * `platformSponsoredUSD` (default 0) is the portion of `saleAmount` that
   * came from a `sponsorType: 'platform'` campaign discount — the caller
   * (OrdersService) has already folded it INTO `saleAmount` so the seller is
   * credited as if that discount never happened; this param only controls
   * the extra audit-trail entry and the `campaignId`'s running subsidy
   * total below, it does not change the balance math itself.
   */
  /** The ONE commission calculation for order sales (commission rules: seller
   *  override / category / default) — shared by `recordSale` and the COD
   *  commission debit so the two can never drift. */
  private async platformCommission(storeId: string, saleAmount: number, currency = 'USD', feeItems?: FeeItem[], fxSnapshots?: any[]) {
    // Managed (MOU) store: the MOU commission on the item price REPLACES every other fee (per-type platform
    // fees, Premium line fees, commission rules). `saleAmount` never includes shipping.
    const mouRate = await this.managedMouRate(storeId);
    if (mouRate !== null) return { rate: mouRate, source: 'managed_mou', platformFee: this.round(Math.max(0, saleAmount) * mouRate) };
    const perType = await this.perTypePlatformFee(saleAmount, currency, feeItems, fxSnapshots);
    if (perType) return perType;
    const { rate, source } = await this.commissionRulesService.resolveRate(storeId);
    return { rate, source, platformFee: this.round(saleAmount * rate) };
  }

  /** MOU commission (fraction) of a managed store, or null for a self-managed store. */
  private async managedMouRate(storeId: any): Promise<number | null> {
    if (!storeId) return null;
    let q: any = this.storeModel.findById(storeId);
    if (typeof q?.select === 'function') q = q.select('managementType +mou');
    if (typeof q?.lean === 'function') q = q.lean();
    return managedCommissionRate(await q);
  }

  /** Seller-facing text of the configured platform fees, e.g. "20% digital, 10% physical" (null when unset).
   *  A managed store sees its MOU commission instead. */
  private async platformFeeText(storeId?: any): Promise<string | null> {
    const mouRate = await this.managedMouRate(storeId);
    if (mouRate !== null) return `${Number((mouRate * 100).toFixed(2))}% per sale (Edudeen-managed store, per your MOU)`;
    const fees: any = typeof this.adminConfigService?.getPlatformFees === 'function'
      ? await this.adminConfigService.getPlatformFees().catch(() => null) : null;
    const label = (r: any) => (r?.mode === 'percentage' ? `${Number(Number(r.value).toFixed(2))}%` : r?.mode === 'fixed' ? `$${Number(Number(r.value).toFixed(2))} per item` : null);
    const d = label(fees?.digital); const p = label(fees?.physical);
    if (d && p) return d === p ? `${d} per sale` : `${d} digital, ${p} physical`;
    return d ? `${d} digital` : p ? `${p} physical` : null;
  }

  /** Single fee rate (0-1) shown in seller screens: the admin's Platform fees when digital and physical are
   *  the same percentage, otherwise the legacy commission rule. */
  private async displayFeeRate(storeId: any): Promise<{ rate: number; source: string }> {
    const mouRate = await this.managedMouRate(storeId);
    if (mouRate !== null) return { rate: mouRate, source: 'managed_mou' };
    const fees: any = typeof this.adminConfigService?.getPlatformFees === 'function'
      ? await this.adminConfigService.getPlatformFees().catch(() => null) : null;
    const d = fees?.digital; const p = fees?.physical;
    if (d?.mode === 'percentage' && p?.mode === 'percentage' && Number(d.value) === Number(p.value)) {
      return { rate: Number(d.value) / 100, source: 'platform_fees' };
    }
    return this.commissionRulesService.resolveRate(storeId);
  }

  /** Admin-configured platform fee per product type (`PlatformConfig.platformFees`), or null when it is not
   *  configured / no sold lines were passed (callers then fall back to the legacy commission rules).
   *  percentage: the type's share of `saleAmount` (in the seller's currency) x value / 100.
   *  fixed: value (USD) x units sold, converted to `currency`. The result never exceeds `saleAmount`. */
  private async perTypePlatformFee(saleAmount: number, currency: string, feeItems?: FeeItem[], fxSnapshots?: any[]) {
    if (!feeItems?.length) return null;
    const hasPremiumLines = feeItems.some((i) => typeof i.feePercent === 'number');
    const canReadFees = typeof this.adminConfigService?.getPlatformFees === 'function';
    if (!canReadFees && !hasPremiumLines) return null;
    const fees: any = canReadFees ? await this.adminConfigService.getPlatformFees().catch(() => null) : null;
    if (!fees && !hasPremiumLines) return null;
    const totalWeight = feeItems.reduce((s, i) => s + Math.max(0, i.totalPrice), 0);
    let fee = 0;
    const breakdown: Record<string, number> = {};
    // Premium lines pay their own percent of their share of the sale (replaces the per-type fee, percentage OR fixed).
    const premiumLines = feeItems.filter((i) => typeof i.feePercent === 'number');
    if (premiumLines.length) {
      const part = premiumLines.reduce((s, i) => {
        const w = Math.max(0, i.totalPrice);
        const share = totalWeight > 0 ? (saleAmount * w) / totalWeight : saleAmount / feeItems.length;
        return s + (share * (i.feePercent as number)) / 100;
      }, 0);
      breakdown.premium = this.round(part);
      fee += part;
    }
    for (const type of ['digital', 'physical'] as const) {
      const rule = fees?.[type];
      if (!rule) continue;
      const lines = feeItems.filter((i) => i.type === type && typeof i.feePercent !== 'number');
      if (!lines.length) continue;
      let part = 0;
      if (rule.mode === 'percentage') {
        const weight = lines.reduce((s, i) => s + Math.max(0, i.totalPrice), 0);
        const basis = totalWeight > 0 ? (saleAmount * weight) / totalWeight : (saleAmount / feeItems.length) * lines.length;
        part = (basis * rule.value) / 100;
      } else {
        const units = lines.reduce((s, i) => s + Math.max(0, i.quantity), 0);
        const usd = rule.value * units;
        part = currency === 'USD' || !usd ? usd : await this.convertFixedFee(usd, currency, fxSnapshots);
      }
      breakdown[type] = this.round(part);
      fee += part;
    }
    const platformFee = this.round(Math.min(Math.max(fee, 0), Math.max(saleAmount, 0)));
    return { rate: saleAmount > 0 ? platformFee / saleAmount : 0, source: 'platform_fees', platformFee, breakdown };
  }

  /** USD fixed fee -> order/settlement currency. Preference: the order's frozen fxSnapshots, then the last-known
   *  stored rate (no stale ceiling). If neither exists this throws and the sale-credit job simply stays pending. */
  private async convertFixedFee(usd: number, currency: string, fxSnapshots?: any[]): Promise<number> {
    const snap = (fxSnapshots ?? []).find((s) => s?.currency === currency && Number(s?.ratePerUSD) > 0);
    if (snap) {
      const v = usd * Number(snap.ratePerUSD);
      return currency === 'PKR' ? Math.round(v) : Math.round(v * 100) / 100;
    }
    return this.requireFx().convertLastKnown(usd, 'USD', currency);
  }

  private requireFx(): ExchangeRateService {
    if (!this.exchangeRateService) throw new Error('ExchangeRateService unavailable — cannot convert the fixed platform fee');
    return this.exchangeRateService;
  }

  /**
   * `paymentMethodType` ('stripe' | 'cash_on_delivery' | 'manual_bank_transfer')
   * gates the card-processing-fee component: it models Stripe's real 2.9%+$0.30
   * card-network fee, which is only ever actually incurred on a Stripe sale —
   * charging it on a COD or manual-bank-transfer sale would deduct a cost the
   * platform never paid. Defaults to 'stripe' only as a defensive fallback for
   * a caller that doesn't pass it; every real call site always does.
   */
  async recordSale(
    storeId: string, sellerId: string, orderId: string, saleAmount: number, description: string,
    platformSponsoredUSD = 0, campaignId?: string | null, currency = 'USD', paymentMethodType = 'stripe',
    fulfillmentMode?: string | null,
    shippingCredit = 0,
    feeItems?: FeeItem[],
    fxSnapshots?: any[],
  ) {
    // Nothing was paid for and no platform-funded discount is owed (a free order): there is no sale to
    // credit and no commission to take, so no ledger rows at all.
    if (!(saleAmount > 0) && !(shippingCredit > 0)) return;
    // Cash collected by the seller's own courier never reaches the platform —
    // crediting sale-minus-commission here would pay the seller for money they
    // already hold. Debit the commission instead.
    if (isSellerCollectedCod(paymentMethodType, { fulfillmentMode })) {
      return this.recordCodCommissionDebit(storeId, sellerId, orderId, saleAmount, platformSponsoredUSD, campaignId, currency, feeItems, fxSnapshots);
    }
    const chargesProcessingFee = paymentMethodType === 'stripe';
    const { rate: platformFeeRate, source: feeRateSource, platformFee } = await this.platformCommission(storeId, saleAmount, currency, feeItems, fxSnapshots);
    // The card network charges on everything the buyer paid, shipping included; the platform
    // commission is on the sale only — never on shipping, which passes through to the seller.
    const processingFee = chargesProcessingFee ? this.round((saleAmount + shippingCredit) * PAYMENT_PROCESSING_RATE + PAYMENT_PROCESSING_FIXED) : 0;
    const netAmount     = this.round(saleAmount - platformFee - processingFee + shippingCredit);

    await this.withTransaction(async (session) => {
      // Idempotent per (order, store): a repeated call (double-click on
      // "completed", two admins approving the same proof, markPaid racing
      // approve, a retry after a partial failure) must never credit twice.
      // Concurrent callers both update this store's balance document, so
      // Mongo's write-conflict retry serialises them and the loser lands here.
      const alreadyRecorded = await this.txModel.exists({
        storeId, referenceId: orderId, referenceType: 'order', type: 'sale',
      }).session(session);
      if (alreadyRecorded) {
        this.logger.warn(`recordSale skipped — sale for order ${orderId} / store ${storeId} already recorded`);
        return;
      }

      const balance = await this.getOrCreateBalance(storeId, sellerId, currency, session);
      const balanceBefore = balance.availableBalance;

      // Sale credit goes to pending for CLEARING_DAYS days
      balance.pendingBalance  = this.round(balance.pendingBalance + netAmount);
      balance.totalRevenue    = this.round(balance.totalRevenue + saleAmount);
      balance.totalFees       = this.round(balance.totalFees + platformFee + processingFee);
      // A credit can pay down a prior debt (see recordRefund) — re-check
      // whether the balance has climbed back to non-negative.
      this.reevaluateDebtFlag(balance);
      await balance.save({ session });

      // Ledger: sale entry
      const saleTx = new this.txModel({
        storeId, sellerId, currency,
        type: 'sale',
        amount: saleAmount,
        balanceBefore,
        balanceAfter: balance.availableBalance,
        description: description || `Sale — Order #${orderId}`,
        referenceId: orderId,
        referenceType: 'order',
        status: 'pending',
        metadata: { platformFee, processingFee, netAmount, clearingDays: clearingDaysForRail(paymentMethodType), feeRate: platformFeeRate, feeRateSource, ...(shippingCredit > 0 ? { shippingCredit } : {}) },
      });
      await saleTx.save({ session });

      // Ledger: fee entry
      const feeTx = new this.txModel({
        storeId, sellerId, currency,
        type: 'fee',
        amount: -(platformFee + processingFee),
        balanceBefore,
        balanceAfter: balance.availableBalance,
        description: chargesProcessingFee
          ? `Platform Fee (${(platformFeeRate * 100).toFixed(1)}%) + Card Processing — Order #${orderId}`
          : `Platform Fee (${(platformFeeRate * 100).toFixed(1)}%) — Order #${orderId}`,
        referenceId: orderId,
        referenceType: 'order',
        status: 'completed',
        metadata: { platformFee, processingFee, paymentMethodType },
      });
      await feeTx.save({ session });

      // Ledger: shipping audit entry — informational only (already folded into
      // `netAmount` above, no commission taken on it), so the seller's history can
      // show the shipping line separately from the sale. Same idempotency as the sale.
      if (shippingCredit > 0) {
        await new this.txModel({
          storeId, sellerId, currency,
          type: 'adjustment',
          amount: shippingCredit,
          balanceBefore: balance.availableBalance,
          balanceAfter: balance.availableBalance,
          description: `Shipping — Order #${orderId} (no commission)`,
          referenceId: orderId,
          referenceType: 'order',
          status: 'completed',
          metadata: { shippingCredit: true },
        }).save({ session });
      }

      // Ledger: platform-subsidy audit entry — informational only, doesn't move
      // the balance again (already folded into `saleAmount`/netAmount above);
      // it exists purely so the seller's transaction history and the admin
      // finance dashboard can both explain why this sale paid out more than
      // the buyer's checkout total for that store.
      if (platformSponsoredUSD > 0) {
        const subsidyTx = new this.txModel({
          storeId, sellerId, currency,
          type: 'platform_subsidy',
          amount: platformSponsoredUSD,
          balanceBefore: balance.availableBalance,
          balanceAfter: balance.availableBalance,
          description: `Platform-sponsored sale discount — Order #${orderId}`,
          referenceId: orderId,
          referenceType: 'order',
          status: 'completed',
          metadata: { campaignId: campaignId ?? null },
        });
        await subsidyTx.save({ session });

        if (campaignId) {
          await this.db.repositories.campaignModel.findByIdAndUpdate(
            campaignId,
            { $inc: { totalPlatformSubsidyUSD: platformSponsoredUSD } },
            { session },
          );
        }
      }

      // Dispatch Phase 3: a package Edudeen paid for outside the wallet (credit / cash / bank / online at pickup) is
      // taken straight back out in this same transaction, so this credit can never be paid out a second time.
      await this.offsetPickupSettlementInSale({ storeId, sellerId, orderId, currency, netAmount, saleTxId: saleTx._id, balance, session });
    });
  }

  // ── Dispatch Phase 3: packages paid outside the wallet ─────────────────────
  // A pickup_settlements row (src/dispatch) says how the seller is paid for one package Edudeen picked up. For every
  // method but 'wallet', the package's net credit must leave the wallet exactly once: here (sale credited after the
  // settlement exists, the usual order) or in offsetPickupSettlement (sale already credited). The settlement row's
  // `offsetApplied` flag is claimed atomically inside the transaction, so the two paths can never both apply it.

  private pickupSettlementCollection(): any {
    const c: any = this.connection as any;
    return typeof c?.collection === 'function' ? c.collection('pickup_settlements') : null;
  }

  private async offsetPickupSettlementInSale(a: {
    storeId: string; sellerId: string; orderId: string; currency: string; netAmount: number; saleTxId: unknown; balance: any; session: ClientSession;
  }) {
    const coll = this.pickupSettlementCollection();
    if (!coll) return;
    const net = this.round(a.netAmount);
    const now = new Date();
    const res: any = await coll.findOneAndUpdate(
      { storeId: a.storeId, orderId: a.orderId, method: { $ne: 'wallet' }, status: { $ne: 'void' }, offsetApplied: { $ne: true } },
      { $set: { offsetApplied: true, offsetAmount: net, finalShare: net, offsetAt: now }, $push: { history: { action: 'wallet_offset', at: now, actorId: 'system', note: `Sale credited (${net}); taken out of the wallet` } } },
      { session: a.session, returnDocument: 'after' },
    );
    const doc: any = res && typeof res === 'object' && 'value' in res && 'ok' in res ? res.value : res;
    if (!doc) return;
    // The credit just went to pending: take it back out and close the sale row so clearing never moves it.
    a.balance.pendingBalance = this.round(a.balance.pendingBalance - net);
    this.reevaluateDebtFlag(a.balance);
    await a.balance.save({ session: a.session });
    await this.txModel.updateOne({ _id: a.saleTxId as any }, { $set: { status: 'completed', 'metadata.settledOutsideWallet': String(doc._id) } }, { session: a.session });
    const tx = await new this.txModel({
      storeId: a.storeId, sellerId: a.sellerId, currency: a.currency,
      type: 'adjustment', amount: -net,
      balanceBefore: a.balance.availableBalance, balanceAfter: a.balance.availableBalance,
      description: offsetDescription(doc.method, doc.orderNumber),
      referenceId: a.orderId, referenceType: 'order', status: 'completed',
      metadata: { pickupSettlement: true, settlementId: String(doc._id), method: doc.method, bucket: 'pending' },
    }).save({ session: a.session });
    await coll.updateOne(
      { _id: doc._id },
      { $set: { offsetTxId: String(tx._id), status: settlementStatus({ ...doc, finalShare: net }) } },
      { session: a.session },
    );
  }

  /** Sale already credited when the settlement was made: neutralise it now (pending if not cleared yet, else available). */
  async offsetPickupSettlement(settlementId: string): Promise<{ status: 'applied' | 'already' | 'not_credited' | 'skipped'; amount?: number }> {
    const coll = this.pickupSettlementCollection();
    if (!coll || !isValidObjectId(settlementId)) return { status: 'skipped' };
    return this.withTransaction(async (session) => {
      const s: any = await coll.findOne({ _id: new Types.ObjectId(settlementId) }, { session });
      if (!s || s.method === 'wallet' || s.status === 'void') return { status: 'skipped' as const };
      if (s.offsetApplied) return { status: 'already' as const };
      const sale: any = await this.txModel.findOne({ storeId: s.storeId, referenceId: s.orderId, referenceType: 'order', type: 'sale' }).session(session).lean();
      if (!sale) return { status: 'not_credited' as const };
      const net = this.round(Number(sale.metadata?.netAmount ?? 0));
      const now = new Date();
      const claim = await coll.updateOne(
        { _id: s._id, offsetApplied: { $ne: true } },
        { $set: { offsetApplied: true, offsetAmount: net, finalShare: net, offsetAt: now }, $push: { history: { action: 'wallet_offset', at: now, actorId: 'system', note: `Sale already credited (${net}); taken out of the wallet` } } },
        { session },
      );
      if (claim.modifiedCount !== 1) return { status: 'already' as const };
      const currency = sale.currency || s.currency;
      const balance = await this.getOrCreateBalance(s.storeId, s.sellerId, currency, session);
      // Claim the sale row: still pending → it never reaches "available"; already cleared → take it from available.
      const flip = await this.txModel.updateOne({ _id: sale._id, status: 'pending' }, { $set: { status: 'completed', 'metadata.settledOutsideWallet': settlementId } }, { session });
      const bucket = flip.modifiedCount === 1 ? 'pending' : 'available';
      if (bucket === 'pending') balance.pendingBalance = this.round(balance.pendingBalance - net);
      else balance.availableBalance = this.round(balance.availableBalance - net);
      this.reevaluateDebtFlag(balance);
      await balance.save({ session });
      const tx = await new this.txModel({
        storeId: s.storeId, sellerId: s.sellerId, currency,
        type: 'adjustment', amount: -net,
        balanceBefore: balance.availableBalance, balanceAfter: balance.availableBalance,
        description: offsetDescription(s.method, s.orderNumber),
        referenceId: s.orderId, referenceType: 'order', status: 'completed',
        metadata: { pickupSettlement: true, settlementId, method: s.method, bucket },
      }).save({ session });
      await coll.updateOne({ _id: s._id }, { $set: { offsetTxId: String(tx._id), status: settlementStatus({ ...s, finalShare: net }) } }, { session });
      return { status: 'applied' as const, amount: net };
    });
  }

  /**
   * Trust & Safety advance: the buyer paid part of a cash-on-delivery package to Edudeen online and the seller collected only
   * the rest in cash, so that part is owed to the seller. Credited once per (order, package, purpose) to the available balance
   * (the money is already in Edudeen's hands). Books Dr Customer advances / Cr Seller payables (posting rule codAdvance).
   */
  async creditCodAdvance(a: { storeId: string; sellerId: string; orderId: string; orderNumber?: string | null; sellerOrderId: string; amount: number; currency: string; kept?: boolean }): Promise<{ txId: string; already: boolean }> {
    const amount = this.round(Math.abs(a.amount));
    if (!(amount > 0)) throw new BadRequestException('Nothing to credit');
    const ref = `${a.orderId}:${a.sellerOrderId}:${a.kept ? 'kept' : 'applied'}`;
    return this.withTransaction(async (session) => {
      const existing: any = await this.txModel.findOne({ storeId: a.storeId, type: 'adjustment', 'metadata.codAdvanceRef': ref }).session(session).lean();
      if (existing) return { txId: String(existing._id), already: true };
      const balance = await this.getOrCreateBalance(a.storeId, a.sellerId, a.currency, session);
      const before = balance.availableBalance;
      balance.availableBalance = this.round(balance.availableBalance + amount);
      this.reevaluateDebtFlag(balance);
      await balance.save({ session });
      const tx = await new this.txModel({
        storeId: a.storeId, sellerId: a.sellerId, currency: a.currency,
        type: 'adjustment', amount, balanceBefore: before, balanceAfter: balance.availableBalance,
        description: `${a.orderNumber ? `Order #${a.orderNumber}` : 'Order'} — ${a.kept ? 'advance kept after the buyer refused the parcel' : 'advance the buyer paid online'}`.slice(0, 300),
        referenceId: a.orderId, referenceType: 'order', status: 'completed',
        metadata: { codAdvance: true, codAdvanceRef: ref, sellerOrderId: a.sellerOrderId, kept: !!a.kept },
      }).save({ session });
      return { txId: String(tx._id), already: false };
    });
  }

  /**
   * Free delivery offer: Edudeen pays the delivery the buyer did not pay, so the seller is credited the waived fee
   * (settlement currency) once the package is delivered. Idempotent per package.
   */
  async creditDeliveryOffer(a: { storeId: string; sellerId: string; orderId: string; orderNumber?: string | null; sellerOrderId: string; amount: number; currency: string }): Promise<{ txId: string; already: boolean }> {
    const amount = this.round(Math.abs(a.amount));
    if (!(amount > 0)) throw new BadRequestException('Nothing to credit');
    const ref = `${a.orderId}:${a.sellerOrderId}`;
    return this.withTransaction(async (session) => {
      const existing: any = await this.txModel.findOne({ storeId: a.storeId, type: 'adjustment', 'metadata.deliveryOfferRef': ref }).session(session).lean();
      if (existing) return { txId: String(existing._id), already: true };
      const balance = await this.getOrCreateBalance(a.storeId, a.sellerId, a.currency, session);
      const before = balance.availableBalance;
      balance.availableBalance = this.round(balance.availableBalance + amount);
      this.reevaluateDebtFlag(balance);
      await balance.save({ session });
      const tx = await new this.txModel({
        storeId: a.storeId, sellerId: a.sellerId, currency: a.currency,
        type: 'adjustment', amount, balanceBefore: before, balanceAfter: balance.availableBalance,
        description: `${a.orderNumber ? `Order #${a.orderNumber}` : 'Order'} — free delivery offer: delivery fee paid by Edudeen`.slice(0, 300),
        referenceId: a.orderId, referenceType: 'order', status: 'completed',
        metadata: { deliveryOffer: true, deliveryOfferRef: ref, sellerOrderId: a.sellerOrderId },
      }).save({ session });
      return { txId: String(tx._id), already: false };
    });
  }

  /** The settlement was voided or switched back to the wallet: give the package back to the wallet (once). */
  async reversePickupOffset(settlementId: string, reason: string): Promise<{ status: 'reversed' | 'not_applied' | 'skipped'; amount?: number }> {
    const coll = this.pickupSettlementCollection();
    if (!coll || !isValidObjectId(settlementId)) return { status: 'skipped' };
    return this.withTransaction(async (session) => {
      const s: any = await coll.findOne({ _id: new Types.ObjectId(settlementId) }, { session });
      if (!s) return { status: 'skipped' as const };
      if (!s.offsetApplied) return { status: 'not_applied' as const };
      const amount = this.round(Number(s.offsetAmount) || 0);
      const now = new Date();
      const claim = await coll.updateOne(
        { _id: s._id, offsetApplied: true },
        { $set: { offsetApplied: false, offsetAmount: null, offsetAt: null, offsetTxId: null }, $push: { history: { action: 'wallet_offset_reversed', at: now, actorId: 'system', note: `${amount} returned to the wallet: ${reason}`.slice(0, 300) } } },
        { session },
      );
      if (claim.modifiedCount !== 1) return { status: 'not_applied' as const };
      const sale: any = await this.txModel.findOne({ storeId: s.storeId, referenceId: s.orderId, referenceType: 'order', type: 'sale' }).session(session).lean();
      const currency = sale?.currency || s.currency;
      const balance = await this.getOrCreateBalance(s.storeId, s.sellerId, currency, session);
      balance.availableBalance = this.round(balance.availableBalance + amount);
      this.reevaluateDebtFlag(balance);
      await balance.save({ session });
      await new this.txModel({
        storeId: s.storeId, sellerId: s.sellerId, currency,
        type: 'adjustment', amount,
        balanceBefore: this.round(balance.availableBalance - amount), balanceAfter: balance.availableBalance,
        description: `${s.orderNumber ? `Order #${s.orderNumber}` : 'Order'} — back to your wallet (${reason})`.slice(0, 300),
        referenceId: s.orderId, referenceType: 'order', status: 'completed',
        metadata: { pickupSettlement: true, settlementId, reversal: true },
      }).save({ session });
      return { status: 'reversed' as const, amount };
    });
  }

  /** Recovery of an overpaid pickup by deducting it from the seller's available balance (once per payment id). */
  async deductPickupRecovery(a: { storeId: string; sellerId: string; currency: string; amount: number; settlementId: string; paymentId: string; orderId: string; orderNumber?: string | null }): Promise<{ txId: string; already: boolean }> {
    const amount = this.round(Math.abs(a.amount));
    if (!(amount > 0)) throw new BadRequestException('Enter an amount above 0.');
    return this.withTransaction(async (session) => {
      const existing: any = await this.txModel.findOne({ storeId: a.storeId, type: 'adjustment', 'metadata.pickupPaymentId': a.paymentId }).session(session).lean();
      if (existing) return { txId: String(existing._id), already: true };
      const balance = await this.getOrCreateBalance(a.storeId, a.sellerId, a.currency, session);
      const before = balance.availableBalance;
      balance.availableBalance = this.round(balance.availableBalance - amount);
      this.reevaluateDebtFlag(balance, 'Pickup overpayment recovered from the wallet');
      await balance.save({ session });
      const tx = await new this.txModel({
        storeId: a.storeId, sellerId: a.sellerId, currency: a.currency,
        type: 'adjustment', amount: -amount, balanceBefore: before, balanceAfter: balance.availableBalance,
        description: `${a.orderNumber ? `Order #${a.orderNumber}` : 'Order'} — overpaid at pickup, recovered from your wallet`,
        referenceId: a.orderId, referenceType: 'order', status: 'completed',
        metadata: { pickupSettlement: true, recovery: true, settlementId: a.settlementId, pickupPaymentId: a.paymentId },
      }).save({ session });
      return { txId: String(tx._id), already: false };
    });
  }

  /** The seller's share of one package as the sale credit will compute it (same commission rules as recordSale). */
  async pickupShareEstimate(order: any, so: any) {
    const itemsTotal = this.round(so.settlementAmount != null ? Number(so.settlementAmount) : Number(so.subtotal ?? 0) + Number(so.platformSponsoredDiscountUSD ?? 0));
    const currency = so.settlementCurrency ?? order.currency ?? 'USD';
    const shippingCredit = shippingCreditFor(order, so);
    const { rate, source, platformFee } = await this.platformCommission(String(so.storeId), itemsTotal, currency, feeItemsFor(so), order.fxSnapshots ?? []);
    const processingFee = order.paymentType === 'stripe' ? this.round((itemsTotal + shippingCredit) * PAYMENT_PROCESSING_RATE + PAYMENT_PROCESSING_FIXED) : 0;
    return {
      itemsTotal, currency, shippingCredit,
      commission: this.round(platformFee), commissionRate: rate, commissionSource: source ?? null, processingFee,
      share: this.round(itemsTotal - platformFee - processingFee + shippingCredit),
    };
  }

  // ── Durable sale-credit outbox ───────────────────────────────────────────
  // A seller must never lose a credit because recordSale failed after the buyer paid (FX outage, Mongo
  // hiccup, deploy mid-request). Every call site goes through recordSaleDurable: the job row is written
  // first, success marks it done, failure leaves it pending for the retry cron / an admin. recordSale is
  // idempotent per (order, store) so retries can never double credit.

  private get jobModel() { return this.db.repositories.saleCreditJobModel; }

  private runRecordSale(p: SaleCreditArgs) {
    return this.recordSale(
      p.storeId, p.sellerId, p.orderId, p.saleAmount, p.description,
      p.platformSponsoredUSD ?? 0, p.campaignId ?? null, p.currency ?? 'USD', p.paymentMethodType ?? 'stripe',
      p.fulfillmentMode ?? null, p.shippingCredit ?? 0, p.feeItems, p.fxSnapshots,
    );
  }

  /**
   * First credited sale and no approved / pending KYC: tell the seller once that withdrawals need identity verification.
   * One atomic claim on Seller.kycNudgeSentAt, so a retry or two parallel credits can never send it twice.
   * Wrapped in try/catch: a failure here must never touch the sale credit that already succeeded.
   */
  private async nudgeKycAfterFirstSale(sellerId: string, storeId: string): Promise<void> {
    try {
      if (!sellerId || !storeId) return;
      const claimed = await this.sellerModel.updateOne(
        { _id: sellerId, kycNudgeSentAt: null, kycStatus: { $in: [null, 'not_started', 'rejected'] } },
        { $set: { kycNudgeSentAt: new Date() } },
      );
      if (!claimed?.modifiedCount) return;
      await this.notificationsService.notify({
        recipientId: sellerId, recipientRole: 'seller',
        type: NOTIFICATION_TYPES.KYC_REMINDER,
        title: 'You made your first sale!',
        body: 'Your earnings are safe. To withdraw them, complete your identity verification (KYC). It takes a few minutes.',
        data: { link: `/store/${storeId}/verification`, storeId },
      });
    } catch (e: any) {
      this.logger.warn(`KYC first-sale reminder skipped: ${e?.message}`);
    }
  }

  async recordSaleDurable(args: SaleCreditArgs): Promise<{ creditStatus: 'credited' | 'pending' | 'not_applicable'; jobId?: string; error?: string }> {
    if (!(args.saleAmount > 0) && !(((args.shippingCredit as number) ?? 0) > 0)) return { creditStatus: 'not_applicable' };
    const payload: SaleCreditArgs = JSON.parse(JSON.stringify(args));
    let job: any = null;
    try {
      const key = { orderId: args.orderId, storeId: args.storeId };
      try {
        job = await this.jobModel.findOneAndUpdate(
          key,
          { $setOnInsert: { sellerId: args.sellerId, payload, status: 'pending', attempts: 0, nextAttemptAt: new Date() } },
          { upsert: true, returnDocument: 'after' },
        );
      } catch {
        job = await this.jobModel.findOne(key); // lost the upsert race on the unique index
      }
    } catch (e: any) {
      this.logger.error(`Could not write sale-credit job for order ${args.orderId}: ${e?.message}`);
    }
    if (job?.status === 'done') return { creditStatus: 'credited', jobId: String(job._id) };
    try {
      await this.runRecordSale(payload);
      if (job) await this.jobModel.updateOne({ _id: job._id }, { $set: { status: 'done', doneAt: new Date(), lastError: null } });
      void this.nudgeKycAfterFirstSale(args.sellerId, args.storeId); // best effort, never affects the credit
      return { creditStatus: 'credited', jobId: job ? String(job._id) : undefined };
    } catch (e: any) {
      const msg = e?.message ?? String(e);
      this.logger.error(`recordSale failed for order ${args.orderId} / store ${args.storeId}: ${msg}`);
      if (job) await this.recordCreditFailure(job, msg);
      else await this.alertCreditFailure(args.storeId, args.orderId, msg, false);
      return { creditStatus: 'pending', jobId: job ? String(job._id) : undefined, error: msg };
    }
  }

  // ── Gift card credit (paid store gift cards) ─────────────────────────────
  // A store gift card bought on Edudeen's Stripe is money Edudeen holds. When the buyer spends it, the package's
  // normal sale credit covers only what was paid by other means, so the gift card part is credited here, at the
  // same moment as the sale (every recordSaleDurable call site), net of the same commission. Idempotent per
  // (order, store) via metadata.giftCardCreditKey (unique index). See gift-card-credit.util.ts.

  private convertAmount(amount: number, from: string, to: string, fxSnapshots?: any[]): number {
    if (!(amount > 0) || from === to) return this.round(amount);
    return this.round(this.requireFx().convertWithSnapshots(amount, from, to, (fxSnapshots as any) ?? []));
  }

  /** What crediting the gift card part of this package would do (no writes). `skip` explains why there is nothing. */
  async giftCardCreditPlan(order: any, so: any): Promise<
    | { skip: string }
    | { key: string; storeId: string; sellerId: string; orderId: string; checkoutId: string | null; currency: string; giftCardId: string; gross: number; fee: number; net: number; feeRate: number; feeRateSource: string; clearingDays: number }
  > {
    const orderId = String(order?._id ?? '');
    if (!order?.giftCardCode) return { skip: 'no gift card on this order' };
    if (!so?.storeId || !so?.sellerId) return { skip: 'package has no store' };
    if (so.status === 'cancelled' || so.status === 'refunded') return { skip: `package ${so.status}` };
    const share = giftCardShareOfPackage(so);
    if (!(share > 0)) return { skip: 'no gift card value on this package' };
    const card: any = await this.db.repositories.giftCardModel
      .findOne({ storeId: String(so.storeId), code: String(order.giftCardCode).toUpperCase() })
      .select('issuedBy currency').lean();
    if (!card) return { skip: 'gift card not found' };
    if (card.issuedBy !== 'purchase') return { skip: 'seller-issued card (no money was paid for it)' };

    const currency = so.settlementCurrency ?? order.currency ?? 'USD';
    const fx = (order.fxSnapshots as any[]) ?? [];
    const wanted = this.convertAmount(share, order.currency ?? currency, currency, fx);

    // Never credit more than this checkout really took from the card at this store (minus restores and what other
    // orders of the same checkout already hold) — a card can pay for a physical and a digital order at once.
    const moves: any[] = order.checkoutId
      ? await this.db.repositories.giftCardTransactionModel.find({ storeId: String(so.storeId), giftCardId: String(card._id), checkoutId: String(order.checkoutId) }).select('type amount').lean()
      : [];
    const redeemed = moves.filter((m) => m.type === 'redeem').reduce((s, m) => s - Number(m.amount ?? 0), 0);
    const restored = moves.filter((m) => m.type === 'refund').reduce((s, m) => s + Number(m.amount ?? 0), 0);
    const cardCur = card.currency ?? currency;
    let creditedElsewhere = 0;
    if (order.checkoutId) {
      const others: any[] = await this.txModel
        .find({ storeId: String(so.storeId), referenceType: GIFT_CARD_REF_TYPE, 'metadata.giftCard': true, 'metadata.checkoutId': String(order.checkoutId), referenceId: { $ne: orderId }, type: { $in: ['sale', 'refund'] } })
        .select('type amount currency metadata').lean();
      for (const t of others) {
        const gross = t.type === 'sale' ? Number(t.amount ?? 0) : -Number(t.metadata?.grossReversed ?? 0);
        creditedElsewhere += this.convertAmount(Math.abs(gross), t.currency ?? cardCur, cardCur, fx) * Math.sign(gross);
      }
    }
    const capCard = moves.length ? creditableOnCard({ redeemed, restored, creditedElsewhere }) : wanted;
    const cap = moves.length ? this.convertAmount(capCard, cardCur, currency, fx) : wanted;
    const gross = this.round(Math.min(wanted, cap));
    if (!(gross > 0)) return { skip: 'nothing left on the card for this order (restored to the buyer)' };

    const base = packagePayoutBasis(so);
    const feeItems = feeItemsFor(so);
    const alone = (await this.platformCommission(String(so.storeId), base, currency, feeItems, fx)).platformFee;
    const withGift = await this.platformCommission(String(so.storeId), this.round(base + gross), currency, feeItemsWithGiftCard(feeItems, so.items), fx);
    const fee = giftCardFee(withGift.platformFee, alone, gross);
    return {
      key: giftCardCreditKey(orderId, String(so.storeId)),
      storeId: String(so.storeId), sellerId: String(so.sellerId), orderId, checkoutId: order.checkoutId ? String(order.checkoutId) : null,
      currency, giftCardId: String(card._id), gross, fee, net: this.round(gross - fee),
      feeRate: gross > 0 ? this.round((fee / gross) * 10_000) / 10_000 : 0, feeRateSource: withGift.source,
      clearingDays: clearingDaysForRail(order.paymentType ?? ''),
    };
  }

  /**
   * Credits the seller for the paid gift card part of a package. Called next to every sale credit (also for
   * Connect-settled and fully gift-card-paid packages, which have no wallet sale credit of their own) and by the
   * admin "Gift card settlements" screen for past orders. Never throws: a failure is logged and the package shows
   * up on that screen, so it can be credited later with the same idempotent key.
   */
  async creditGiftCardForPackage(order: any, so: any, actor?: { id: string; role: string }): Promise<{ status: 'credited' | 'already' | 'skipped' | 'failed'; reason?: string; gross?: number; fee?: number; net?: number; currency?: string }> {
    try {
      const plan = await this.giftCardCreditPlan(order, so);
      if ('skip' in plan) return { status: 'skipped', reason: plan.skip };
      const done = await this.withTransaction(async (session) => {
        if (await this.txModel.exists({ 'metadata.giftCardCreditKey': plan.key }).session(session)) return false;
        const balance = await this.getOrCreateBalance(plan.storeId, plan.sellerId, plan.currency, session);
        const balanceBefore = balance.availableBalance;
        balance.pendingBalance = this.round(balance.pendingBalance + plan.net);
        balance.totalRevenue = this.round(balance.totalRevenue + plan.gross);
        balance.totalFees = this.round(balance.totalFees + plan.fee);
        this.reevaluateDebtFlag(balance);
        await balance.save({ session });
        const common = { storeId: plan.storeId, sellerId: plan.sellerId, currency: plan.currency, referenceId: plan.orderId, referenceType: GIFT_CARD_REF_TYPE, balanceBefore, balanceAfter: balance.availableBalance };
        await new this.txModel({
          ...common, type: 'sale', amount: plan.gross, status: 'pending',
          description: `Gift card payment — Order #${plan.orderId}`,
          metadata: {
            giftCard: true, giftCardCreditKey: plan.key, giftCardId: plan.giftCardId, checkoutId: plan.checkoutId,
            platformFee: plan.fee, processingFee: 0, netAmount: plan.net, clearingDays: plan.clearingDays,
            feeRate: plan.feeRate, feeRateSource: plan.feeRateSource, paymentMethodType: 'gift_card',
          },
        }).save({ session });
        if (plan.fee > 0) {
          await new this.txModel({
            ...common, type: 'fee', amount: -plan.fee, status: 'completed',
            description: `Platform Fee (${(plan.feeRate * 100).toFixed(1)}%) on gift card payment — Order #${plan.orderId}`,
            metadata: { giftCard: true, giftCardCreditOf: plan.key, platformFee: plan.fee, processingFee: 0, feeRateSource: plan.feeRateSource, paymentMethodType: 'gift_card' },
          }).save({ session });
        }
        return true;
      });
      if (!done) return { status: 'already' };
      void this.activityLogService.log({
        storeId: plan.storeId, category: 'finance', action: 'gift_card_credit',
        description: `Gift card payment credited for order #${plan.orderId}: ${plan.currency} ${plan.gross} − fee ${plan.fee} = ${plan.net}`,
        actorId: actor?.id ?? 'system', actorRole: actor?.role ?? 'system', targetId: plan.orderId, targetType: 'order',
      })?.catch?.(() => undefined);
      return { status: 'credited', gross: plan.gross, fee: plan.fee, net: plan.net, currency: plan.currency };
    } catch (e: any) {
      // A duplicate-key error means a concurrent call already credited it.
      if (e?.code === 11000) return { status: 'already' };
      const msg = e?.message ?? String(e);
      this.logger.error(`Gift card credit failed for order ${order?._id} / store ${so?.storeId}: ${msg}`);
      await this.activityLogService.log({
        storeId: so?.storeId ?? 'platform', category: 'finance', action: 'gift_card_credit_failed',
        description: `Gift card credit for order #${order?._id} failed and is listed under Accounting > Gift card settlements: ${msg}`,
        actorId: 'system', actorRole: 'system', targetId: String(order?._id ?? ''), targetType: 'order', isSecurityAlert: true,
      }).catch(() => undefined);
      return { status: 'failed', reason: msg };
    }
  }

  /**
   * The buyer got `restored` (card currency) back on the card for this order after the seller was credited for it:
   * take back the same share of the credit (gross minus the returned fee). Idempotent per refKey. Nothing to do when
   * the gift card part was never credited (a later credit only counts what is still on the card's books).
   */
  async reverseGiftCardCredit(args: { storeId: string; orderId: string; restored: number; currency: string; refKey: string; fxSnapshots?: any[] }) {
    const { storeId, orderId, refKey } = args;
    const credit: any = await this.txModel.findOne({ storeId, referenceType: GIFT_CARD_REF_TYPE, referenceId: orderId, type: 'sale', 'metadata.giftCard': true }).lean();
    if (!credit) return { reversed: 0 };
    const restored = this.convertAmount(args.restored, args.currency || credit.currency, credit.currency, args.fxSnapshots);
    const key = giftCardReversalKey(orderId, storeId, refKey);
    try {
      const out = await this.withTransaction(async (session) => {
        if (await this.txModel.exists({ 'metadata.giftCardReversalKey': key }).session(session)) return null;
        const prior: any[] = await this.txModel.find({ storeId, referenceType: GIFT_CARD_REF_TYPE, referenceId: orderId, type: 'refund', 'metadata.giftCard': true }, null, { session }).lean();
        const already = prior.reduce((s, t) => s + Number(t.metadata?.grossReversed ?? 0), 0);
        const part = reversalPortion({ gross: Number(credit.amount), fee: Number(credit.metadata?.platformFee ?? 0) }, already, restored);
        if (!(part.gross > 0)) return null;
        const balance = await this.getOrCreateBalance(storeId, credit.sellerId, credit.currency, session);
        const balanceBefore = balance.availableBalance;
        // Same order as recordRefund: available first, the rest from pending (may go negative = debt).
        if (balance.availableBalance >= part.net) balance.availableBalance = this.round(balance.availableBalance - part.net);
        else {
          const fromAvailable = Math.max(0, balance.availableBalance);
          balance.availableBalance = this.round(balance.availableBalance - fromAvailable);
          balance.pendingBalance = this.round(balance.pendingBalance - (part.net - fromAvailable));
        }
        balance.totalRefunds = this.round(balance.totalRefunds + part.gross);
        balance.totalFees = this.round(balance.totalFees - part.fee);
        this.reevaluateDebtFlag(balance, `Gift card refund on order #${orderId} exceeded the seller's held balance`);
        await balance.save({ session });
        await new this.txModel({
          storeId, sellerId: credit.sellerId, currency: credit.currency, type: 'refund', amount: -part.net,
          balanceBefore, balanceAfter: balance.availableBalance, status: 'completed',
          description: `Gift card part refunded to the buyer's card — Order #${orderId}${part.fee > 0 ? ` (fee ${part.fee} returned)` : ''}`,
          referenceId: orderId, referenceType: GIFT_CARD_REF_TYPE,
          metadata: { giftCard: true, giftCardReversalKey: key, grossReversed: part.gross, feeReturned: part.fee, feeRateSource: credit.metadata?.feeRateSource ?? null, refKey, checkoutId: credit.metadata?.checkoutId ?? null },
        }).save({ session });
        return part;
      });
      return { reversed: out?.net ?? 0 };
    } catch (e: any) {
      if (e?.code === 11000) return { reversed: 0 };
      throw e;
    }
  }

  /**
   * Admin "Gift card settlements": completed packages paid partly or fully with a PAID gift card whose gift card part
   * was never credited (orders from before automatic crediting, or a credit that failed). Read-only.
   */
  async giftCardSettlementCandidates(opts: { since: Date; limit?: number }) {
    const limit = clampInt(opts.limit, 2000, 1, 5000);
    const orders: any[] = await this.db.repositories.orderModel
      .find({ giftCardCode: { $ne: null }, giftCardDiscountTotal: { $gt: 0 }, createdAt: { $gte: opts.since }, isDelete: { $ne: true } })
      .select('orderNumber checkoutId currency fxSnapshots paymentType giftCardCode sellerOrders createdAt')
      .sort({ createdAt: 1 }).limit(limit + 1).lean();
    const truncated = orders.length > limit;
    const rows: any[] = [];
    const credited = new Set(
      ((await this.txModel.find({ referenceType: GIFT_CARD_REF_TYPE, type: 'sale', 'metadata.giftCard': true, referenceId: { $in: orders.map((o) => String(o._id)) } }).select('metadata.giftCardCreditKey').lean()) as any[])
        .map((t) => t.metadata?.giftCardCreditKey),
    );
    for (const o of orders.slice(0, limit)) {
      for (const so of o.sellerOrders ?? []) {
        if (so.status !== 'completed') continue; // credited when the package completes, like the sale itself
        if (!(giftCardShareOfPackage(so) > 0)) continue;
        if (credited.has(giftCardCreditKey(String(o._id), String(so.storeId)))) continue;
        let plan: any;
        try { plan = await this.giftCardCreditPlan(o, so); } catch (e: any) { plan = { skip: `cannot compute: ${e?.message ?? e}` }; }
        if ('skip' in plan) continue;
        rows.push({ orderId: String(o._id), orderNumber: o.orderNumber ?? null, storeId: plan.storeId, currency: plan.currency, gross: plan.gross, fee: plan.fee, net: plan.net, completedAt: so.deliveredAt ?? so.paidAt ?? o.createdAt });
      }
    }
    const storeIds = [...new Set(rows.map((r) => r.storeId))];
    const stores: any[] = storeIds.length ? await this.storeModel.find({ _id: { $in: storeIds } }).select('name').lean() : [];
    const names = new Map(stores.map((s) => [String(s._id), s.name ?? null]));
    const byStore = new Map<string, any>();
    for (const r of rows) {
      const k = `${r.storeId}:${r.currency}`;
      const g = byStore.get(k) ?? { storeId: r.storeId, storeName: names.get(r.storeId) ?? null, currency: r.currency, packages: 0, gross: 0, fee: 0, net: 0 };
      g.packages += 1; g.gross = this.round(g.gross + r.gross); g.fee = this.round(g.fee + r.fee); g.net = this.round(g.net + r.net);
      byStore.set(k, g);
      r.storeName = names.get(r.storeId) ?? null;
    }
    return { stores: [...byStore.values()].sort((a, b) => b.net - a.net), packages: rows, truncated };
  }

  /** Credits the listed past packages (all candidates, or only `storeIds`). Same idempotent credit as the automatic one. */
  async applyGiftCardSettlements(opts: { since: Date; storeIds?: string[] | null; actorId: string; ip?: string; userAgent?: string }) {
    const want = opts.storeIds?.length ? new Set(opts.storeIds.map(String)) : null;
    const { packages } = await this.giftCardSettlementCandidates({ since: opts.since });
    const orderIds = [...new Set(packages.filter((p) => !want || want.has(p.storeId)).map((p) => p.orderId))];
    const orders: any[] = orderIds.length ? await this.db.repositories.orderModel.find({ _id: { $in: orderIds } }).lean() : [];
    const byId = new Map(orders.map((o) => [String(o._id), o]));
    const result = { credited: 0, already: 0, skipped: 0, failed: 0, byCurrency: {} as Record<string, number> };
    for (const p of packages) {
      if (want && !want.has(p.storeId)) continue;
      const o = byId.get(p.orderId);
      const so = o?.sellerOrders?.find((x: any) => String(x.storeId) === p.storeId);
      if (!o || !so) { result.skipped++; continue; }
      const r = await this.creditGiftCardForPackage(o, so, { id: opts.actorId, role: 'admin' });
      if (r.status === 'credited') { result.credited++; result.byCurrency[r.currency!] = this.round((result.byCurrency[r.currency!] ?? 0) + (r.net ?? 0)); }
      else result[r.status]++;
    }
    await this.activityLogService.log({
      storeId: 'platform', category: 'accounting', action: 'gift_card_settlements_applied',
      description: `Gift card settlements: ${result.credited} package(s) credited${want ? ` for ${want.size} store(s)` : ''} (${Object.entries(result.byCurrency).map(([c, n]) => `${c} ${n}`).join(', ') || 'nothing'}); ${result.already} already credited, ${result.skipped} skipped, ${result.failed} failed`,
      actorId: opts.actorId, actorRole: 'admin', ip: opts.ip, userAgent: opts.userAgent,
    }).catch(() => undefined);
    return result;
  }

  private async alertCreditFailure(storeId: string, orderId: string, error: string, final: boolean) {
    try {
      await this.activityLogService.log({
        storeId,
        category: 'finance',
        action: final ? 'sale_credit_failed_final' : 'sale_credit_failed',
        description: final
          ? `Seller credit for order #${orderId} / store ${storeId} FAILED after ${SALE_CREDIT_MAX_ATTEMPTS} attempts and needs manual action (Admin > Finance > Failed credits): ${error}`
          : `Seller credit for order #${orderId} / store ${storeId} failed and is queued for automatic retry: ${error}`,
        actorId: 'system',
        actorRole: 'system',
        targetId: orderId,
        targetType: 'order',
        isSecurityAlert: true,
      });
    } catch (e: any) {
      this.logger.error(`Could not raise the sale-credit alert: ${e?.message}`);
    }
  }

  /** Exponential backoff: 5 min, 10, 20 ... capped at 6 h. */
  private creditBackoffMs(attempts: number) {
    return Math.min(5 * 60_000 * 2 ** Math.max(0, attempts - 1), 6 * 3_600_000);
  }

  private async recordCreditFailure(job: any, error: string) {
    const attempts = (job.attempts ?? 0) + 1;
    const final = attempts >= SALE_CREDIT_MAX_ATTEMPTS;
    await this.jobModel.updateOne(
      { _id: job._id },
      { $set: { attempts, lastError: error.slice(0, 500), status: final ? 'failed_final' : 'pending', nextAttemptAt: new Date(Date.now() + this.creditBackoffMs(attempts)), ...(attempts === 1 || final ? { alertedAt: new Date() } : {}) } },
    );
    if (attempts === 1 || final) await this.alertCreditFailure(job.storeId, job.orderId, error, final);
  }

  private async attemptCreditJob(job: any): Promise<boolean> {
    try {
      await this.runRecordSale(job.payload);
      await this.jobModel.updateOne({ _id: job._id }, { $set: { status: 'done', doneAt: new Date(), lastError: null } });
      return true;
    } catch (e: any) {
      await this.recordCreditFailure(job, e?.message ?? String(e));
      return false;
    }
  }

  /** Retry runner (cron): claims due pending jobs one at a time (10 min lease so two instances never race). */
  async processDueCreditJobs(limit = 25) {
    let processed = 0, succeeded = 0;
    while (processed < limit) {
      const now = new Date();
      const job = await this.jobModel.findOneAndUpdate(
        { status: 'pending', nextAttemptAt: { $lte: now } },
        { $set: { nextAttemptAt: new Date(now.getTime() + 10 * 60_000) } },
        { sort: { nextAttemptAt: 1 }, returnDocument: 'after' },
      );
      if (!job) break;
      processed++;
      if (await this.attemptCreditJob(job)) succeeded++;
    }
    return { processed, succeeded, failed: processed - succeeded };
  }

  async listCreditJobs(query: { status?: string; page?: number; limit?: number }) {
    const page = clampInt(query.page, 1, 1, 100000);
    const limit = clampInt(query.limit, 20, 1, 100);
    const filter: any = {};
    if (query.status && ['pending', 'done', 'failed_final'].includes(query.status)) filter.status = query.status;
    const [items, total] = await Promise.all([
      this.jobModel.find(filter).sort({ updatedAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      this.jobModel.countDocuments(filter),
    ]);
    return { items, total, page, limit, pages: Math.ceil(total / limit) };
  }

  /** Admin: retry one job right now (pending or failed_final). Audit-logged. */
  async retryCreditJob(jobId: string, adminId: string, ip?: string, userAgent?: string) {
    const job: any = await this.jobModel.findById(jobId);
    if (!job) throw new NotFoundException('Credit job not found');
    if (job.status === 'done') throw new BadRequestException('This credit was already recorded');
    job.attempts = 0; // a manual retry gets a fresh attempt budget (and re-alerts if it fails again)
    const ok = await this.attemptCreditJob(job);
    this.activityLogService.log({
      storeId: job.storeId,
      category: 'finance',
      action: 'sale_credit_retry',
      description: `Admin retried the seller credit for order #${job.orderId} / store ${job.storeId}: ${ok ? 'credited' : 'still failing'}`,
      actorId: adminId,
      actorRole: 'admin',
      targetId: job.orderId,
      targetType: 'order',
      ip, userAgent,
    });
    const fresh = await this.jobModel.findById(jobId).lean();
    return { creditStatus: ok ? 'credited' : 'pending', job: fresh };
  }

  /** True if this store/order was settled by a COD commission debit (as
   *  opposed to a legacy sale credit, or not settled at all). */
  private async findCodCommissionDebit(storeId: string, orderId: string, session?: ClientSession) {
    return this.txModel.findOne(
      { storeId, referenceId: orderId, referenceType: 'order', type: 'fee', 'metadata.codCommission': true },
      null,
      { session },
    ).lean() as Promise<any>;
  }

  /**
   * One entry point for "a paid sub-order is being refunded/returned — fix the
   * seller's ledger". Seller-collected COD that was settled by a commission
   * DEBIT: the seller returns the cash by hand and the debited commission is
   * credited back in proportion to the refunded share (no refund debit — they
   * were never credited the sale). Everything else (card, bank transfer,
   * platform-fulfilled COD, and COD orders settled by the OLD sale credit)
   * debits the refund exactly as before.
   *
   * @param refundedBuyerAmount refunded value in the ORDER currency
   * @param sellerOrderTotal    the sub-order's total in the same currency (proportion denominator)
   * @param sellerDebitAmount   refunded value in the seller's settlement currency
   * @param refKey              stable id of this return/refund (idempotency)
   */
  async recordRefundForSellerOrder(args: {
    order: { paymentType?: string | null };
    sellerOrder: { fulfillmentMode?: string | null; codCollector?: string | null };
    storeId: string; sellerId: string; orderId: string;
    refundedBuyerAmount: number; sellerOrderTotal: number; sellerDebitAmount: number;
    refKey: string; currency: string; description: string;
    actorId?: string; actorRole?: string; targetType?: string;
  }) {
    if (isSellerCollectedCod(args.order.paymentType, { fulfillmentMode: cashMode(args.sellerOrder) }) && (await this.findCodCommissionDebit(args.storeId, args.orderId))) {
      const fraction = args.sellerOrderTotal > 0 ? Math.min(1, args.refundedBuyerAmount / args.sellerOrderTotal) : 1;
      return this.reverseCodCommission(args.storeId, args.sellerId, args.orderId, args.refKey, fraction, args.currency);
    }
    return this.recordRefund(args.storeId, args.sellerId, args.orderId, args.sellerDebitAmount, args.actorId, args.actorRole, {
      description: args.description, targetType: args.targetType ?? 'order', currency: args.currency,
    });
  }

  /**
   * Credits back `fraction` (0–1] of the commission debited for this COD
   * order, so the seller does not pay commission on goods that were returned.
   * Idempotent per (store, order, refKey) and capped so the total credited back
   * can never exceed what was debited.
   */
  async reverseCodCommission(storeId: string, sellerId: string, orderId: string, refKey: string, fraction: number, currency = 'USD') {
    return this.withTransaction(async (session) => {
      const debit = await this.findCodCommissionDebit(storeId, orderId, session);
      if (!debit) return { creditedBack: 0 };

      const dup = await this.txModel.exists({
        storeId, referenceId: orderId, referenceType: 'order', type: 'adjustment', 'metadata.codCommissionReversalRef': refKey,
      }).session(session);
      if (dup) return { creditedBack: 0 };

      const priorRows = await this.txModel.find(
        { storeId, referenceId: orderId, referenceType: 'order', type: 'adjustment', 'metadata.codCommissionReversalRef': { $exists: true } },
        null, { session },
      ).lean() as any[];
      const alreadyBack = priorRows.reduce((sum, r) => sum + (r.amount || 0), 0);
      const originalCommission = Math.abs(debit.amount);
      const credit = this.round(Math.min(originalCommission - alreadyBack, originalCommission * Math.min(1, Math.max(0, fraction))));
      if (!(credit > 0)) return { creditedBack: 0 };

      const balance = await this.getOrCreateBalance(storeId, sellerId, debit.currency ?? currency, session);
      const balanceBefore = balance.availableBalance;
      balance.availableBalance = this.round(balance.availableBalance + credit);
      balance.totalFees = this.round(balance.totalFees - credit);
      this.reevaluateDebtFlag(balance);
      await balance.save({ session });

      await new this.txModel({
        storeId, sellerId, currency: debit.currency ?? currency,
        type: 'adjustment',
        amount: credit,
        balanceBefore,
        balanceAfter: balance.availableBalance,
        description: `COD commission credited back (returned goods) — Order #${orderId}`,
        referenceId: orderId,
        referenceType: 'order',
        status: 'completed',
        metadata: { codCommissionReversalRef: refKey, fraction },
      }).save({ session });
      return { creditedBack: credit };
    });
  }

  /**
   * COD sale in 'seller' fulfillment: the seller's courier collected the cash,
   * so the seller already holds the money. The platform's commission
   * (`saleAmount` × rate) is DEBITED from the seller's availableBalance — which
   * may go negative (flagged for review; payouts need availableBalance ≥ amount
   * so they are blocked until future sales net the debt off at clearing).
   * Platform-sponsored campaign discounts are still owed to the seller (the
   * buyer paid less cash because the platform funded part of the price), so
   * they are credited. Idempotent per (store, order): skipped if this
   * store/order already has a sale or fee entry (including orders credited by
   * the old behaviour).
   */
  private async recordCodCommissionDebit(
    storeId: string, sellerId: string, orderId: string, saleAmount: number,
    platformSponsoredUSD = 0, campaignId?: string | null, currency = 'USD', feeItems?: FeeItem[], fxSnapshots?: any[],
  ) {
    const { rate: feeRate, source: feeRateSource, platformFee: commission } = await this.platformCommission(storeId, saleAmount, currency, feeItems, fxSnapshots);

    const { justFlagged, balanceAfter } = await this.withTransaction(async (session) => {
      const already = await this.txModel.exists({
        storeId, referenceId: orderId, referenceType: 'order', type: { $in: ['sale', 'fee'] },
      }).session(session);
      if (already) {
        this.logger.warn(`recordCodCommissionDebit skipped — order ${orderId} / store ${storeId} already settled`);
        return { justFlagged: false, balanceAfter: null as number | null };
      }

      const balance = await this.getOrCreateBalance(storeId, sellerId, currency, session);
      const balanceBefore = balance.availableBalance;
      balance.availableBalance = this.round(balance.availableBalance - commission + platformSponsoredUSD);
      balance.totalRevenue = this.round(balance.totalRevenue + saleAmount);
      balance.totalFees = this.round(balance.totalFees + commission);
      const flag = this.reevaluateDebtFlag(
        balance,
        `COD commission on order #${orderId} (${currency} ${commission.toFixed(2)}) was debited — the seller collected the cash, so the balance went negative`,
      );
      await balance.save({ session });

      await new this.txModel({
        storeId, sellerId, currency,
        type: 'fee',
        amount: -commission,
        balanceBefore,
        balanceAfter: this.round(balance.availableBalance - platformSponsoredUSD),
        description: `COD commission (${(feeRate * 100).toFixed(1)}%) — Order #${orderId} (cash collected by seller)`,
        referenceId: orderId,
        referenceType: 'order',
        status: 'completed',
        metadata: { codCommission: true, saleAmount, platformFee: commission, processingFee: 0, feeRate, feeRateSource, paymentMethodType: 'cash_on_delivery' },
      }).save({ session });

      if (platformSponsoredUSD > 0) {
        await new this.txModel({
          storeId, sellerId, currency,
          type: 'platform_subsidy',
          amount: platformSponsoredUSD,
          balanceBefore: this.round(balance.availableBalance - platformSponsoredUSD),
          balanceAfter: balance.availableBalance,
          description: `Platform-sponsored sale discount — Order #${orderId}`,
          referenceId: orderId,
          referenceType: 'order',
          status: 'completed',
          metadata: { campaignId: campaignId ?? null, codCommission: true },
        }).save({ session });
        if (campaignId) {
          await this.db.repositories.campaignModel.findByIdAndUpdate(
            campaignId, { $inc: { totalPlatformSubsidyUSD: platformSponsoredUSD } }, { session },
          );
        }
      }
      return { justFlagged: flag.justFlagged, balanceAfter: balance.availableBalance };
    });

    if (justFlagged) {
      this.activityLogService.log({
        storeId,
        category: 'finance',
        action: 'seller_balance_negative',
        description: `Store ${storeId}'s balance went negative (${balanceAfter}) after the COD commission on order #${orderId}. Payouts are blocked until future sales cover it.`,
        actorId: 'system',
        actorRole: 'system',
        targetId: storeId,
        targetType: 'seller_balance',
        isSecurityAlert: true,
      });
    }
  }

  /**
   * COD branch of `recordSale`. The buyer's cash never reaches the platform —
   * the seller (or their courier) keeps it — so crediting the net sale to the
   * wallet would pay the seller twice. Instead:
   *  - the 'sale' row is recorded for stats only (metadata.collectedBy='seller',
   *    status 'completed' — there is nothing to clear, netAmount 0),
   *  - the platform commission is DEBITED from availableBalance as a debt
   *    (may go negative → flagged via reevaluateDebtFlag), which the next
   *    payout nets off automatically since payouts sweep availableBalance,
   *  - a platform-sponsored discount (folded into `saleAmount`, but never
   *    collected from the buyer) IS owed to the seller, so it's credited.
   * totalRevenue/totalFees stay consistent with the card/bank-transfer rails.
   */
  private async recordCashCollectedSale(
    storeId: string, sellerId: string, orderId: string, saleAmount: number, description: string,
    platformSponsoredUSD: number, campaignId: string | null, currency: string,
    platformFee: number, platformFeeRate: number, feeRateSource: string,
  ) {
    await this.withTransaction(async (session) => {
      const balance = await this.getOrCreateBalance(storeId, sellerId, currency, session);
      const balanceBefore = balance.availableBalance;

      balance.availableBalance = this.round(balance.availableBalance - platformFee);
      balance.totalRevenue     = this.round(balance.totalRevenue + saleAmount);
      balance.totalFees        = this.round(balance.totalFees + platformFee);
      const afterCommission = balance.availableBalance;
      if (platformSponsoredUSD > 0) {
        balance.availableBalance = this.round(balance.availableBalance + platformSponsoredUSD);
      }
      this.reevaluateDebtFlag(balance, 'Platform commission owed on cash-on-delivery orders exceeds the seller\'s available balance');
      await balance.save({ session });

      // Ledger: sale entry — informational, the cash is with the seller.
      await new this.txModel({
        storeId, sellerId, currency,
        type: 'sale',
        amount: saleAmount,
        balanceBefore,
        balanceAfter: balanceBefore,
        description: description ? `${description} (cash collected by seller)` : `Sale — Order #${orderId} (cash collected by seller)`,
        referenceId: orderId,
        referenceType: 'order',
        status: 'completed',
        metadata: {
          platformFee, processingFee: 0, netAmount: 0, clearingDays: 0,
          feeRate: platformFeeRate, feeRateSource,
          paymentMethodType: 'cash_on_delivery', collectedBy: 'seller', commissionOwed: platformFee,
        },
      }).save({ session });

      // Ledger: commission debt entry — this one actually moves the balance.
      await new this.txModel({
        storeId, sellerId, currency,
        type: 'fee',
        amount: -platformFee,
        balanceBefore,
        balanceAfter: afterCommission,
        description: `Platform commission owed on cash order #${orderId} (${(platformFeeRate * 100).toFixed(1)}%)`,
        referenceId: orderId,
        referenceType: 'order',
        status: 'completed',
        metadata: { platformFee, processingFee: 0, paymentMethodType: 'cash_on_delivery', collectedBy: 'seller' },
      }).save({ session });

      if (platformSponsoredUSD > 0) {
        await new this.txModel({
          storeId, sellerId, currency,
          type: 'platform_subsidy',
          amount: platformSponsoredUSD,
          balanceBefore: afterCommission,
          balanceAfter: balance.availableBalance,
          description: `Platform-sponsored sale discount credited (cash order) — Order #${orderId}`,
          referenceId: orderId,
          referenceType: 'order',
          status: 'completed',
          metadata: { campaignId, collectedBy: 'seller', creditedToWallet: true },
        }).save({ session });

        if (campaignId) {
          await this.db.repositories.campaignModel.findByIdAndUpdate(
            campaignId,
            { $inc: { totalPlatformSubsidyUSD: platformSponsoredUSD } },
            { session },
          );
        }
      }
    });
  }

  /**
   * Record a refund — reverses the net sale amount from available or pending
   * balance. Call this from OrdersService when a refund is issued, or from
   * the Stripe webhook handler on `charge.refunded`/`charge.dispute.created`.
   * Platform commission already taken at sale time is NOT refunded (the
   * seller absorbs the full refund amount) — if the refund exceeds what's
   * still held (seller already withdrew it), the excess drives the balance
   * negative and flags the seller account for admin review rather than
   * silently failing or being ignored (see `reevaluateDebtFlag`).
   */
  async recordRefund(
    storeId: string, sellerId: string, referenceId: string, refundAmount: number,
    actorId?: string, actorRole?: string,
    opts?: { referenceType?: 'order' | 'subscription_invoice' | 'platform_plan_invoice'; description?: string; targetType?: string; currency?: string },
  ) {
    const referenceType = opts?.referenceType ?? 'order';
    const currency = opts?.currency ?? 'USD';

    const { balanceAfter, justFlagged } = await this.withTransaction(async (session) => {
      const balance = await this.getOrCreateBalance(storeId, sellerId, currency, session);
      const balanceBefore = balance.availableBalance;

      // COD symmetry: a cash order never credited the wallet (see
      // recordCashCollectedSale) — the seller hands the cash back by hand —
      // so the wallet is NOT debited the refund. Instead the commission debt
      // recorded at sale time is reversed pro-rata to the refunded share
      // (never more than was originally owed across repeated partial refunds).
      let cashSale: any = referenceType === 'order'
        ? await this.txModel.findOne(
            { storeId, currency, referenceId, referenceType: 'order', type: 'sale', 'metadata.collectedBy': 'seller' },
            null, { session },
          )
        : null;
      // Seller-collected COD recorded by recordCodCommissionDebit has no 'sale' row — its 'fee' row carries the
      // commission and the sale amount, so refunds reverse that debt the same way.
      if (!cashSale && referenceType === 'order') {
        const codFee: any = await this.txModel.findOne(
          { storeId, currency, referenceId, referenceType: 'order', type: 'fee', 'metadata.codCommission': true },
          null, { session },
        );
        if (codFee) cashSale = { amount: Number(codFee.metadata?.saleAmount ?? 0), metadata: { platformFee: Number(codFee.metadata?.platformFee ?? 0) } };
      }
      if (cashSale) {
        const commissionOwed = Number(cashSale.metadata?.platformFee ?? 0);
        const priorReversals = await this.txModel
          .find({ storeId, currency, referenceId, type: 'adjustment', 'metadata.codCommissionReversal': true }, null, { session })
          .lean();
        const alreadyReversed = (priorReversals as any[]).reduce((s, t) => s + (t.amount ?? 0), 0);
        const share = cashSale.amount > 0 ? Math.min(1, refundAmount / cashSale.amount) : 1;
        const reversal = this.round(Math.max(0, Math.min(commissionOwed * share, commissionOwed - alreadyReversed)));

        balance.availableBalance = this.round(balance.availableBalance + reversal);
        balance.totalRefunds = this.round(balance.totalRefunds + refundAmount);
        balance.totalFees = this.round(balance.totalFees - reversal);
        this.reevaluateDebtFlag(balance);
        await balance.save({ session });

        await new this.txModel({
          storeId, sellerId, currency,
          type: 'refund',
          amount: -refundAmount,
          balanceBefore,
          balanceAfter: balanceBefore,
          description: opts?.description
            ? `${opts.description} (cash order — returned by seller, wallet not debited)`
            : `Refund — Order #${referenceId} (cash order — returned by seller, wallet not debited)`,
          referenceId,
          referenceType,
          status: 'completed',
          metadata: { collectedBy: 'seller', walletDebit: 0 },
        }).save({ session });

        if (reversal > 0) {
          await new this.txModel({
            storeId, sellerId, currency,
            type: 'adjustment',
            amount: reversal,
            balanceBefore,
            balanceAfter: balance.availableBalance,
            description: `Platform commission reversed on refunded cash order #${referenceId}`,
            referenceId,
            referenceType,
            status: 'completed',
            metadata: { codCommissionReversal: true, collectedBy: 'seller', refundAmount },
          }).save({ session });
        }

        return { balanceAfter: balance.availableBalance, justFlagged: false };
      }

      // Deduct from available first, then pending if not enough — allowed to
      // go negative (that negative number IS the seller's debt against
      // future earnings, see class doc comment above).
      if (balance.availableBalance >= refundAmount) {
        balance.availableBalance = this.round(balance.availableBalance - refundAmount);
      } else {
        const fromAvailable = balance.availableBalance;
        balance.availableBalance = 0;
        balance.pendingBalance   = this.round(balance.pendingBalance - (refundAmount - fromAvailable));
      }
      balance.totalRefunds = this.round(balance.totalRefunds + refundAmount);

      const { justFlagged } = this.reevaluateDebtFlag(
        balance,
        `Refund of ${refundAmount.toFixed(2)} ${currency} on order #${referenceId} exceeded the seller's held balance — funds were likely already paid out`,
      );
      await balance.save({ session });

      const tx = new this.txModel({
        storeId, sellerId, currency,
        type: 'refund',
        amount: -refundAmount,
        balanceBefore,
        balanceAfter: balance.availableBalance,
        description: opts?.description ?? `Refund — Order #${referenceId}`,
        referenceId,
        referenceType,
        status: 'completed',
      });
      await tx.save({ session });

      return { balanceAfter: balance.availableBalance, justFlagged };
    });

    this.activityLogService.log({
      storeId,
      category: 'finance',
      action: 'refund_issued',
      description: opts?.description ?? `Order #${referenceId} — ${refundAmount.toFixed(2)} ${currency} refunded`,
      actorId: actorId ?? sellerId,
      actorRole: actorRole ?? 'seller',
      targetId: referenceId,
      targetType: opts?.targetType ?? 'order',
    });

    if (justFlagged) {
      this.activityLogService.log({
        storeId,
        category: 'finance',
        action: 'seller_balance_negative',
        description: `Store ${storeId}'s balance went negative after refunding order #${referenceId} — the seller had likely already withdrawn these funds. Flagged for admin review.`,
        actorId: actorId ?? sellerId,
        actorRole: actorRole ?? 'seller',
        targetId: storeId,
        targetType: 'seller_balance',
        isSecurityAlert: true,
      });
    }

    return { balanceAfter };
  }
}
