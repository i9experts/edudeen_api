/* eslint-disable prettier/prettier */
import { BadRequestException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectModel } from '@nestjs/mongoose';
import { ModuleRef } from '@nestjs/core';
import { isValidObjectId, Model } from 'mongoose';
import { DatabaseService } from '../database/databaseservice';
import { RedisService } from '../redis/redis.service';
import { UploadService } from '../upload/upload.service';
import { AdminConfigService } from '../admin-config/admin-config.service';
import { ExchangeRateService } from '../exchange-rate/exchange-rate.service';
import { ActivityLogService } from '../activity-log/activity-log.service';
import { NotificationsService } from '../notifications/notifications.service';
import { NOTIFICATION_TYPES } from '../notifications/notification.types';
import { escapeHtml, notificationEmailShell } from '../notifications/templates/notification-email.template';
import { SellerPlatformSubscriptionsService } from '../platform-plans/seller-platform-subscriptions.service';
import { PlatformAddonsService } from '../platform-plans/platform-addons.service';
import { ReceiptCheckService } from '../manual-payments/receipt-check.service';
import { proofFileHash, referenceKey } from '../manual-payments/duplicate-proof.util';
import { assertProofFile } from '../common/proof-file.util';
import { clampInt, escapeRegex } from '../common/query-safety.util';
import { effectivePermissions } from '../staff/permissions';
import { StaffRole } from '../staff/staff.schemas';
import { PremiumPayment } from '../premium/premium.schemas';
import { PlatformBankPayment } from './bank-payments.schemas';
import {
  accountHints, GRACE_DAYS, graceEndsAt, instantDecision, pkrAmount, proofWindowOpen, quoteExpiresAt, renewalStageDue, round2,
} from './bank-payments.util';
import { receiptUsedElsewhere } from './receipt-reuse';

const WEB = () => (process.env.WEB_APP_URL || 'https://www.edudeen.com').replace(/\/$/, '');
const PROOF_FOLDER = 'private/platform-bank-proofs';
const PROOF_URL_TTL_SECONDS = 10 * 60;
const OPEN = ['awaiting_proof', 'pending_review'];

/**
 * Sellers paying Edudeen by bank transfer (scan the QR, transfer, upload the receipt) for a platform plan or an
 * AI credit pack. The receipt is read automatically; when everything fits, access is given at once and the team
 * confirms later (or reverses). Anything unclear waits for the team. Bank-paid plans get renewal reminders,
 * then a few days' grace, then the free plan.
 */
@Injectable()
export class BankPaymentsService {
  private readonly logger = new Logger('BankPayments');

  constructor(
    @InjectModel(PlatformBankPayment.name) private readonly model: Model<PlatformBankPayment>,
    @InjectModel(PremiumPayment.name) private readonly premiumPayments: Model<PremiumPayment>,
    @InjectModel(StaffRole.name) private readonly roles: Model<StaffRole>,
    private readonly db: DatabaseService,
    private readonly uploads: UploadService,
    private readonly adminConfig: AdminConfigService,
    private readonly fx: ExchangeRateService,
    private readonly subs: SellerPlatformSubscriptionsService,
    private readonly addons: PlatformAddonsService,
    private readonly receipts: ReceiptCheckService,
    private readonly notifications: NotificationsService,
    private readonly activity: ActivityLogService,
    private readonly moduleRef: ModuleRef,
    @Optional() private readonly redis?: RedisService,
  ) {}

  private get r() { return this.db.repositories; }

  // Loaded lazily: accounting imports half the app.
  private get accounting(): any {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('../accounting/accounting.service');
    return this.moduleRef.get(mod.AccountingService, { strict: false });
  }

  // ── shared ────────────────────────────────────────────────────────────────

  /** PKR per USD today: stored market rate, then an on-demand fetch, then the admin's bank-transfer rate. */
  async pkrRate(): Promise<number | null> {
    try {
      const r: any = await this.fx.getCurrentRate('PKR');
      if (r?.ratePerUSD > 0) return Number(r.ratePerUSD);
    } catch { /* fall through */ }
    try {
      const [s] = await this.fx.buildSnapshots(['PKR']);
      if (s?.ratePerUSD > 0) return Number(s.ratePerUSD);
    } catch { /* fall through */ }
    try {
      const mp: any = await this.adminConfig.getManualPaymentConfig();
      return mp?.usdToPkrRate > 0 ? Number(mp.usdToPkrRate) : null;
    } catch { return null; }
  }

  /** Edudeen's account (with the QR) every bank transfer goes to. */
  async bankDetails() {
    const dp: any = await this.adminConfig.getPlatformTransferDetails().catch(() => null);
    if (!dp) return null;
    return {
      payeeName: dp.accountTitle ?? 'Edudeen', bankName: dp.bankName ?? null, accountTitle: dp.accountTitle ?? null,
      accountNumber: dp.accountNumber ?? null, iban: dp.iban ?? null, jazzcashNumber: dp.jazzcashNumber ?? null,
      easypaisaNumber: dp.easypaisaNumber ?? null, instructions: dp.instructions ?? null, qrImageUrl: dp.qrImageUrl || null,
    };
  }

  private proofUrl(p: any): string | null {
    return p?.proofPublicId ? this.uploads.generateSignedUrl(p.proofPublicId, p.proofResourceType ?? 'image', PROOF_URL_TTL_SECONDS, undefined, true) : null;
  }

  private view(p: any) {
    const o = p?.toObject ? p.toObject() : p;
    const { proofPublicId, proofResourceType, proofHash, referenceKey: _rk, ...rest } = o;
    void proofHash; void _rk; void proofResourceType;
    return { ...rest, _id: String(o._id), hasProof: !!proofPublicId, proofWindowOpen: proofWindowOpen(o.quoteExpiresAt) };
  }

  private async ownStore(sellerId: string, storeId: string) {
    await this.subs.verifyStoreOwnership(storeId, sellerId);
    const store: any = await this.r.storeModel.findById(storeId).select('name sellerId').lean();
    if (!store) throw new NotFoundException('Store not found');
    return store;
  }

  // ── seller ────────────────────────────────────────────────────────────────

  /** Everything the plan & billing page needs: Edudeen's account + QR, the open payment, history, and renewal status. */
  async sellerOverview(sellerId: string, storeId: string) {
    await this.ownStore(sellerId, storeId);
    const [bank, rate, rows, sub] = await Promise.all([
      this.bankDetails(),
      this.pkrRate(),
      this.model.find({ storeId }).sort({ createdAt: -1 }).limit(10).lean(),
      this.r.sellerPlatformSubscriptionModel.findOne({ storeId, isDelete: false }).lean(),
    ]);
    let renewal: any = null;
    const s: any = sub;
    if (s?.paymentProvider === 'bank' && (s.amountUSD ?? 0) > 0 && ['active', 'past_due'].includes(s.status)) {
      const plan: any = await this.r.platformPlanModel.findById(s.platformPlanId).select('name').lean();
      const end = new Date(s.currentPeriodEnd);
      renewal = {
        planId: String(s.platformPlanId), planName: plan?.name ?? null, interval: s.billingInterval, periodEnd: end,
        graceEndsAt: graceEndsAt(end), ended: end.getTime() <= Date.now(),
        daysLeft: Math.ceil((end.getTime() - Date.now()) / 86_400_000),
        amountUSD: round2(s.amountUSD), amountPKR: pkrAmount(s.amountUSD, rate),
      };
    }
    const open = rows.find((p: any) => OPEN.includes(p.status) || (p.status === 'rejected' && proofWindowOpen(p.quoteExpiresAt)));
    return {
      success: true,
      data: { bank, fxRate: rate, available: !!bank && !!rate, open: open ? this.view(open) : null, payments: rows.map((p) => this.view(p)), renewal },
    };
  }

  /** Step 1: fixes the PKR amount for 48 hours. body: { kind: 'plan', planId, interval } | { kind: 'addon', addonType, quantity }. */
  async sellerCreate(sellerId: string, storeId: string, body: any) {
    const store = await this.ownStore(sellerId, storeId);
    const bank = await this.bankDetails();
    if (!bank) throw new BadRequestException('Bank transfer is not available right now. Please pay by card or try again later.');
    const waiting: any = await this.model.findOne({ storeId, status: 'pending_review' }).lean();
    if (waiting) throw new BadRequestException('Your last transfer is still being checked by the Edudeen team. You will hear from us shortly.');
    const rate = await this.pkrRate();
    if (!rate) throw new BadRequestException('PKR pricing is not available right now. Please try again shortly.');

    const kind = body?.kind === 'addon' ? 'addon' : 'plan';
    let doc: Partial<PlatformBankPayment>;
    if (kind === 'plan') {
      const interval = body?.interval === 'yearly' ? 'yearly' : 'monthly';
      if (!isValidObjectId(body?.planId)) throw new BadRequestException('Choose a plan');
      const q = await this.subs.bankPlanQuote(sellerId, storeId, String(body.planId), interval);
      doc = { kind, planId: String(q.plan._id), planName: q.plan.name, billingInterval: interval, renewal: q.renewal, amountUSD: q.amountUSD };
    } else {
      const q = await this.addons.bankAddonQuote(sellerId, storeId, String(body?.addonType ?? ''), Number(body?.quantity ?? 1));
      doc = { kind, addonType: q.addonType, quantity: q.quantity, amountUSD: q.amountUSD };
    }
    const amountPKR = pkrAmount(doc.amountUSD!, rate);
    if (!amountPKR) throw new BadRequestException('Nothing to pay');
    // One quote at a time: starting again replaces an unpaid one.
    await this.model.updateMany({ storeId, status: { $in: ['awaiting_proof', 'rejected'] } }, { $set: { status: 'cancelled' } });
    const p = await this.model.create({
      ...doc, storeId, sellerId: String(store.sellerId ?? sellerId), amountPKR, fxRateUsed: rate, quoteExpiresAt: quoteExpiresAt(), status: 'awaiting_proof',
    });
    return { success: true, message: 'Transfer the exact amount, then upload your receipt.', data: { payment: this.view(p), bank } };
  }

  async sellerCancel(sellerId: string, storeId: string, id: string) {
    await this.ownStore(sellerId, storeId);
    const p = await this.model.findOneAndUpdate({ _id: id, storeId, status: { $in: ['awaiting_proof', 'rejected'] } }, { $set: { status: 'cancelled' } }, { returnDocument: 'after' }).lean();
    if (!p) throw new BadRequestException('This payment can no longer be cancelled');
    return { success: true, data: this.view(p) };
  }

  /** Step 2: the receipt. Read at once; a clean match gives access now, anything else waits for the team. */
  async sellerSubmitProof(sellerId: string, storeId: string, id: string, body: any, file?: Express.Multer.File) {
    await this.ownStore(sellerId, storeId);
    if (!file) throw new BadRequestException('Upload a screenshot or photo of your transfer receipt');
    assertProofFile(file);
    const p0: any = await this.model.findOne({ _id: id, storeId }).lean();
    if (!p0) throw new NotFoundException('Payment not found');
    if (!['awaiting_proof', 'rejected'].includes(p0.status)) throw new BadRequestException(p0.status === 'pending_review' ? 'Your receipt is already with the Edudeen team.' : 'This payment is closed.');
    if (!proofWindowOpen(p0.quoteExpiresAt)) throw new BadRequestException('This payment quote has ended. Start again to get today\'s amount.');

    const upload = await this.uploads.uploadPrivateFile(file, PROOF_FOLDER);
    const hash = proofFileHash(file.buffer);
    const reference = typeof body?.transactionReference === 'string' ? body.transactionReference.trim().slice(0, 80) || null : null;
    const refKey = referenceKey(reference);
    // Claim: a double submit cannot activate twice.
    const p: any = await this.model.findOneAndUpdate(
      { _id: id, storeId, status: { $in: ['awaiting_proof', 'rejected'] } },
      {
        $set: {
          status: 'pending_review', proofPublicId: upload.publicId, proofResourceType: upload.resourceType, proofHash: hash,
          transactionReference: reference, referenceKey: refKey, submittedAt: new Date(), rejectionReason: null, holdReason: null,
        },
        ...(p0.status === 'rejected' ? { $inc: { reuploadCount: 1 } } : {}),
      },
      { returnDocument: 'after' },
    ).lean();
    if (!p) throw new BadRequestException('This payment changed at the same moment. Refresh and try again.');

    const dp: any = await this.adminConfig.getPlatformTransferDetails().catch(() => null);
    const hints = accountHints(dp);
    const [check, duplicate] = await Promise.all([
      this.receipts.check(file.buffer, file.mimetype, p.amountPKR, { accountHints: hints, reference }),
      receiptUsedElsewhere([
        { model: this.model, refField: 'referenceKey', excludeId: String(p._id) },
        { model: this.premiumPayments, refField: 'referenceKey' },
        { model: this.r.manualPaymentProofModel as any, refField: 'transactionReferenceKey' },
      ], hash, refKey).catch(() => false),
    ]);
    const decision = instantDecision(check as any, duplicate, hints);
    await this.model.updateOne({ _id: p._id }, { $set: { receiptCheck: { ...check, duplicate }, holdReason: decision.activate ? null : decision.code } });

    if (decision.activate) {
      const claimed: any = await this.model.findOneAndUpdate({ _id: p._id, status: 'pending_review' }, { $set: { status: 'active', autoApproved: true, activatedAt: new Date() } }, { returnDocument: 'after' }).lean();
      if (claimed) {
        try {
          const done = await this.activate(claimed);
          void this.notifyTeam('Bank transfer accepted automatically', `${await this.storeName(storeId)}: ${this.what(claimed)} — PKR ${claimed.amountPKR.toLocaleString()}. Please confirm it reached the account.`);
          return { success: true, message: done.message, data: { payment: this.view(await this.model.findById(p._id).lean()), activated: true } };
        } catch (err: any) {
          this.logger.error(`Bank payment ${p._id} activation failed: ${err?.message}`);
          await this.model.updateOne({ _id: p._id, status: 'active' }, { $set: { status: 'pending_review', autoApproved: false, activatedAt: null, holdReason: 'activation_failed' } });
        }
      }
    }
    void this.notifyTeam('Bank transfer to check', `${await this.storeName(storeId)}: ${this.what(p)} — PKR ${p.amountPKR.toLocaleString()}. ${decision.reason}`);
    void this.notifySeller(p, 'We received your receipt', `${decision.reason}`);
    return { success: true, message: decision.reason, data: { payment: this.view(await this.model.findById(p._id).lean()), activated: false } };
  }

  // ── activation / reversal ─────────────────────────────────────────────────

  private what(p: any): string {
    return p.kind === 'plan' ? `${p.planName ?? 'Plan'} (${p.billingInterval}${p.renewal ? ', renewal' : ''})` : `${p.quantity} × 500 AI credits`;
  }

  private async storeName(storeId: string): Promise<string> {
    const s: any = await this.r.storeModel.findById(storeId).select('name').lean().catch(() => null);
    return s?.name ?? 'A store';
  }

  /** Gives what was paid for. Idempotent per payment (the plan / add-on code keys on the payment id). */
  private async activate(p: any): Promise<{ message: string }> {
    if (p.kind === 'plan') {
      const r = await this.subs.activateBankPaidPlan({
        storeId: p.storeId, sellerId: p.sellerId, planId: p.planId, interval: p.billingInterval, amountUSD: p.amountUSD, amountPKR: p.amountPKR,
        bankPaymentId: String(p._id), reference: p.transactionReference,
      });
      await this.model.updateOne({ _id: p._id }, { $set: { invoiceId: r.invoiceId } });
      const until = new Date(r.periodEnd).toDateString();
      void this.notifySeller(p, `Payment received: ${p.planName} is active`, `Thank you! Your ${p.planName} plan is active until ${until}.`, true);
      return { message: `Payment received. Your ${p.planName} plan is active until ${until}.` };
    }
    const r = await this.addons.grantBankAddon({ storeId: p.storeId, sellerId: p.sellerId, addonType: p.addonType, quantity: p.quantity, amountUSD: p.amountUSD, bankPaymentId: String(p._id) });
    await this.model.updateOne({ _id: p._id }, { $set: { addonPurchaseId: r.addonPurchaseId } });
    await this.journal('bank_addon', String(p._id), `AI credits paid by bank transfer — ${await this.storeName(p.storeId)}`, [
      { accountCode: '1010', debit: p.amountPKR, party: { type: 'subscriber', id: p.storeId }, storeId: p.storeId, description: `Bank transfer${p.transactionReference ? ` ${p.transactionReference}` : ''}` },
      { accountCode: '4110', credit: p.amountPKR, party: { type: 'subscriber', id: p.storeId }, storeId: p.storeId, description: `${p.quantity} × 500 AI credits` },
    ]);
    void this.notifySeller(p, 'Payment received: AI credits added', `Thank you! ${r.credits.toLocaleString()} AI credits were added to your store.`, true);
    return { message: `Payment received. ${r.credits.toLocaleString()} AI credits were added.` };
  }

  private async journal(type: string, id: string, memo: string, lines: any[]) {
    try {
      await this.accounting.postJournal({ date: new Date(), memo: memo.slice(0, 500), lines, kind: 'auto', preparedBy: 'system', approvedBy: 'system', source: { type, id, ref: null } });
    } catch (err: any) {
      this.logger.error(`Bank payment journal ${type} ${id} not posted: ${err?.message}`);
    }
  }

  // ── admin ─────────────────────────────────────────────────────────────────

  async adminSummary() {
    const [toCheck, toConfirm, premiumToCheck, premiumToConfirm] = await Promise.all([
      this.model.countDocuments({ status: 'pending_review' }),
      this.model.countDocuments({ status: 'active' }),
      this.premiumPayments.countDocuments({ status: 'pending' }),
      this.premiumPayments.countDocuments({ status: 'approved', autoApproved: true, teamConfirmedAt: null }),
    ]);
    return { success: true, data: { toCheck, toConfirm, premiumToCheck, premiumToConfirm } };
  }

  /** ?status=to_check|to_confirm|<status>|all, ?q=store name, ?page */
  async adminList(query: any) {
    const page = Math.max(1, clampInt(query?.page, 1, 1, 100000));
    const limit = 25;
    const filter: Record<string, any> = {};
    const st = String(query?.status ?? 'to_confirm');
    if (st === 'to_check') filter.status = 'pending_review';
    else if (st === 'to_confirm') filter.status = 'active';
    else if (st !== 'all' && ['awaiting_proof', 'confirmed', 'rejected', 'reversed', 'expired', 'cancelled'].includes(st)) filter.status = st;
    if (typeof query?.q === 'string' && query.q.trim()) {
      const stores: any[] = await this.r.storeModel.find({ name: new RegExp(escapeRegex(query.q.trim().slice(0, 80)), 'i') }).select('_id').limit(200).lean();
      filter.storeId = { $in: stores.map((s) => String(s._id)) };
    }
    const [rows, total] = await Promise.all([
      this.model.find(filter).sort({ submittedAt: -1, createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      this.model.countDocuments(filter),
    ]);
    const stores: any[] = await this.r.storeModel.find({ _id: { $in: [...new Set(rows.map((r: any) => r.storeId))] } }).select('name').lean();
    const names = new Map(stores.map((s) => [String(s._id), s.name]));
    return { success: true, data: { payments: rows.map((r: any) => ({ ...this.view(r), storeName: names.get(r.storeId) ?? 'Store' })), total, page, pages: Math.ceil(total / limit) } };
  }

  async adminProofUrl(id: string) {
    const p: any = await this.model.findById(id).lean();
    if (!p) throw new NotFoundException('Payment not found');
    return { success: true, data: { url: this.proofUrl(p), expiresInSeconds: PROOF_URL_TTL_SECONDS } };
  }

  /** The money is in the account: confirms an automatic acceptance, or approves a receipt that waited for review. */
  async adminConfirm(adminId: string, id: string) {
    const now = new Date();
    const auto: any = await this.model.findOneAndUpdate({ _id: id, status: 'active' }, { $set: { status: 'confirmed', reviewedBy: adminId, reviewedAt: now } }, { returnDocument: 'after' }).lean();
    if (auto) {
      this.log(adminId, auto, 'bank_payment_confirmed', `Confirmed bank transfer (accepted automatically): ${this.what(auto)} — PKR ${auto.amountPKR}`);
      return { success: true, message: 'Confirmed', data: this.view(auto) };
    }
    const p: any = await this.model.findOneAndUpdate({ _id: id, status: 'pending_review' }, { $set: { status: 'confirmed', reviewedBy: adminId, reviewedAt: now, activatedAt: now } }, { returnDocument: 'after' }).lean();
    if (!p) throw new BadRequestException('Only a payment waiting for the team can be confirmed');
    try {
      await this.activate(p);
    } catch (err: any) {
      await this.model.updateOne({ _id: id, status: 'confirmed' }, { $set: { status: 'pending_review', reviewedBy: null, reviewedAt: null, activatedAt: null } });
      throw new BadRequestException(`Could not give access: ${err?.message ?? 'error'}. The payment is back in the list.`);
    }
    this.log(adminId, p, 'bank_payment_confirmed', `Approved bank transfer: ${this.what(p)} — PKR ${p.amountPKR}`);
    return { success: true, message: 'Approved — access given', data: this.view(await this.model.findById(id).lean()) };
  }

  async adminReject(adminId: string, id: string, reason: string) {
    const why = String(reason ?? '').trim().slice(0, 300);
    if (why.length < 3) throw new BadRequestException('Tell the seller why');
    const p: any = await this.model.findOneAndUpdate({ _id: id, status: 'pending_review' }, { $set: { status: 'rejected', reviewedBy: adminId, reviewedAt: new Date(), rejectionReason: why } }, { returnDocument: 'after' }).lean();
    if (!p) throw new BadRequestException('Only a payment waiting for the team can be rejected');
    this.log(adminId, p, 'bank_payment_rejected', `Rejected bank transfer: ${why}`);
    void this.notifySeller(p, 'Bank transfer not confirmed', `We could not confirm your transfer of PKR ${p.amountPKR.toLocaleString()}: ${why}. You can upload a clearer receipt from Plan & billing.`, true);
    return { success: true, data: this.view(p) };
  }

  /** The money never arrived: take back what an automatic (or approved) acceptance gave. */
  async adminReverse(adminId: string, id: string, reason: string) {
    const why = String(reason ?? '').trim().slice(0, 300);
    if (why.length < 3) throw new BadRequestException('Give a reason');
    const p: any = await this.model.findOneAndUpdate({ _id: id, status: { $in: ['active', 'confirmed'] } }, { $set: { status: 'reversed', reviewedBy: adminId, reviewedAt: new Date(), rejectionReason: why } }, { returnDocument: 'after' }).lean();
    if (!p) throw new BadRequestException('Only an accepted payment can be reversed');
    let note = '';
    if (p.kind === 'plan' && p.invoiceId) {
      const r = await this.subs.reverseBankPaidPlan(p.invoiceId);
      note = r.downgraded ? 'The store is back on the free plan.' : 'The paid period was shortened.';
    } else if (p.kind === 'addon' && p.addonPurchaseId) {
      const r = await this.addons.reverseBankAddon(p.addonPurchaseId);
      note = r.creditsAlreadySpent > 0 ? `${r.creditsTaken} credits removed; ${r.creditsAlreadySpent} were already used.` : `${r.creditsTaken} credits removed.`;
      const booked = await this.accountingHas('bank_addon', String(p._id));
      if (booked) {
        await this.journal('bank_addon_reversal', String(p._id), `AI credits bank transfer not received — ${await this.storeName(p.storeId)}`, [
          { accountCode: '4110', debit: p.amountPKR, party: { type: 'subscriber', id: p.storeId }, storeId: p.storeId, description: 'Reversed: transfer not received' },
          { accountCode: '1010', credit: p.amountPKR, party: { type: 'subscriber', id: p.storeId }, storeId: p.storeId, description: 'Reversed: transfer not received' },
        ]);
      }
    }
    this.log(adminId, p, 'bank_payment_reversed', `Reversed bank transfer: ${why}. ${note}`);
    void this.notifySeller(p, 'Bank transfer not received', `We could not find your transfer of PKR ${p.amountPKR.toLocaleString()} in our account (${why}). ${p.kind === 'plan' ? 'Your plan change was undone.' : 'The AI credits were removed.'} Reply in messages if you have paid.`, true);
    return { success: true, message: note, data: this.view(p) };
  }

  private async accountingHas(type: string, id: string): Promise<boolean> {
    try {
      const journals = this.accounting?.journals;
      if (journals) return !!(await journals.exists({ 'source.type': type, 'source.id': id }));
    } catch { /* fall through */ }
    return true;
  }

  // ── cron: quotes, renewal reminders, lapse ─────────────────────────────────

  @Cron('17 * * * *')
  async hourly() {
    const run = async () => {
      await this.expireQuotes().catch((e) => this.logger.warn(`quote expiry failed: ${e?.message}`));
      await this.renewalReminders().catch((e) => this.logger.warn(`renewal reminders failed: ${e?.message}`));
      const r = await this.subs.expireLapsedBankPlans(GRACE_DAYS).catch((e) => { this.logger.warn(`lapse failed: ${e?.message}`); return null; });
      if (r?.expired) this.logger.log(`Moved ${r.expired} lapsed bank-paid store(s) to the free plan`);
    };
    try {
      if (this.redis) await this.redis.withLock('cron-lock:bank-payments', 20 * 60_000, run);
      else await run();
    } catch (err: any) {
      this.logger.warn(`Bank payments run failed: ${err?.message}`);
    }
  }

  async expireQuotes(now = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - 24 * 3_600_000);
    const r = await this.model.updateMany({ status: { $in: ['awaiting_proof', 'rejected'] }, quoteExpiresAt: { $lt: cutoff } }, { $set: { status: 'expired' } });
    return r.modifiedCount ?? 0;
  }

  async renewalReminders(now = new Date()): Promise<number> {
    const subs: any[] = await this.r.sellerPlatformSubscriptionModel.find({
      paymentProvider: 'bank', status: { $in: ['active', 'past_due'] }, amountUSD: { $gt: 0 }, cancelAtPeriodEnd: { $ne: true }, isDelete: false,
      currentPeriodEnd: { $lte: new Date(now.getTime() + 8 * 86_400_000), $gte: new Date(now.getTime() - GRACE_DAYS * 86_400_000) },
    }).select('storeId sellerId platformPlanId billingInterval amountUSD currentPeriodEnd bankRemindersSent').limit(500).lean();
    if (!subs.length) return 0;
    const [rate, bank] = await Promise.all([this.pkrRate(), this.bankDetails()]);
    let sent = 0;
    for (const s of subs) {
      const due = renewalStageDue(s.currentPeriodEnd, now, s.bankRemindersSent ?? []);
      if (!due) continue;
      // Paid already for the next period (a renewal waiting for review / accepted)? No reminder.
      const paying = await this.model.exists({ storeId: s.storeId, kind: 'plan', status: { $in: ['pending_review'] } });
      if (paying) continue;
      const won = await this.r.sellerPlatformSubscriptionModel.updateOne({ _id: s._id, bankRemindersSent: { $ne: due.key } }, { $addToSet: { bankRemindersSent: due.key } });
      if (!won.modifiedCount) continue;
      const plan: any = await this.r.platformPlanModel.findById(s.platformPlanId).select('name').lean();
      const pkr = pkrAmount(s.amountUSD, rate);
      const end = new Date(s.currentPeriodEnd).toDateString();
      const graceEnd = graceEndsAt(s.currentPeriodEnd).toDateString();
      const title = due.stage === 'ended' ? `Your ${plan?.name ?? ''} plan has ended — renew to keep your store`.replace(/\s+/g, ' ')
        : `Your ${plan?.name ?? ''} plan renews on ${end}`.replace(/\s+/g, ' ');
      const body = due.stage === 'ended'
        ? `Your plan ended on ${end}. Your store keeps working until ${graceEnd}; after that it moves to the free plan. Pay ${pkr ? `PKR ${pkr.toLocaleString()}` : 'the renewal'} by bank transfer to continue.`
        : `Your plan ends in ${due.daysLeft} day${due.daysLeft === 1 ? '' : 's'} (${end}). Pay ${pkr ? `PKR ${pkr.toLocaleString()}` : 'the renewal'} by bank transfer — scan the QR, transfer, and upload the receipt.`;
      const link = `/store/${s.storeId}/plan-billing?pay=bank`;
      const html = notificationEmailShell(title, `<p>${escapeHtml(body)}</p>${bank?.qrImageUrl ? `<p><img src="${escapeHtml(bank.qrImageUrl)}" alt="Payment QR" width="180" style="border:1px solid #eee;border-radius:8px"/></p>` : ''}${bank ? `<p style="font-size:13px;color:#555">${escapeHtml([bank.bankName, bank.accountTitle, bank.accountNumber, bank.iban].filter(Boolean).join(' · '))}</p>` : ''}`, { label: 'Pay by bank transfer', url: `${WEB()}${link}` });
      try {
        await this.notifications.notify({
          recipientId: String(s.sellerId), recipientRole: 'seller', type: NOTIFICATION_TYPES.BANK_PAYMENT, title, body,
          email: { subject: title, html }, data: { type: 'bank_payment', storeId: String(s.storeId), link, tag: `bank-renewal-${s.storeId}` },
        });
        sent++;
      } catch (err: any) {
        this.logger.warn(`renewal reminder for ${s.storeId} failed: ${err?.message}`);
      }
    }
    return sent;
  }

  // ── notifications / audit ─────────────────────────────────────────────────

  private log(adminId: string, p: any, action: string, description: string) {
    void this.activity.log({
      storeId: p.storeId, category: 'platform_plans', action, description: description.slice(0, 500), actorId: adminId, actorRole: 'admin',
      targetId: String(p._id), targetType: 'platform_bank_payment',
    });
  }

  private async notifySeller(p: any, title: string, body: string, withEmail = false) {
    try {
      const link = `/store/${p.storeId}/plan-billing`;
      await this.notifications.notify({
        recipientId: String(p.sellerId), recipientRole: 'seller', type: NOTIFICATION_TYPES.BANK_PAYMENT, title, body,
        email: withEmail ? { subject: title, html: notificationEmailShell(title, `<p>${escapeHtml(body)}</p>`, { label: 'Open Plan & billing', url: `${WEB()}${link}` }) } : undefined,
        data: { type: 'bank_payment', paymentId: String(p._id), storeId: p.storeId, link, tag: `bank-${p._id}` },
      });
    } catch (err: any) {
      this.logger.warn(`bank payment seller notification failed: ${err?.message}`);
    }
  }

  private async teamRecipients(): Promise<string[]> {
    const admins: any[] = await this.r.adminModel
      .find({ isDelete: { $ne: true }, status: { $ne: 'suspended' } })
      .select('isStaff staffStatus staffRoleId permissionsAdd permissionsRemove').lean();
    const roleIds = [...new Set(admins.map((a) => a.staffRoleId).filter(Boolean))];
    const roles: any[] = roleIds.length ? await this.roles.find({ _id: { $in: roleIds } }).select('permissions').lean() : [];
    const rolePerms = new Map(roles.map((r) => [String(r._id), r.permissions ?? []]));
    return admins
      .filter((a) => !a.isStaff || ((!a.staffStatus || a.staffStatus === 'active')
        && effectivePermissions(rolePerms.get(String(a.staffRoleId)) ?? [], a.permissionsAdd, a.permissionsRemove).includes('payments.approve')))
      .map((a) => String(a._id));
  }

  private async notifyTeam(title: string, body: string) {
    try {
      const link = '/admin/bank-payments';
      for (const id of await this.teamRecipients()) {
        await this.notifications.notify({
          recipientId: id, recipientRole: 'admin', type: NOTIFICATION_TYPES.BANK_PAYMENT, title, body,
          data: { type: 'bank_payment', link, tag: 'bank-payments' },
        });
      }
    } catch (err: any) {
      this.logger.warn(`bank payment team notification failed: ${err?.message}`);
    }
  }
}
