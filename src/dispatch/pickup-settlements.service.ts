/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return -- raw lean order/store/settlement documents */
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { DatabaseService } from '../database/databaseservice';
import { ActivityLogService } from '../activity-log/activity-log.service';
import { FinanceService } from '../finance/finance.service';
import { AccountingService } from '../accounting/accounting.service';
import { FxResolver } from '../accounting/posting/posting.service';
import { BASE_CURRENCY } from '../accounting/accounting.constants';
import { RealtimeService } from '../realtime/realtime.service';
import { DispatchJob, DispatchSettingsDoc } from './schemas/dispatch.schemas';
import {
  PickupCreditTerms,
  PickupPayment,
  PickupSettlement,
} from './schemas/pickup-settlement.schemas';
import { RidersService, type RiderActor } from './riders.service';
import {
  DEFAULT_TERMS_DAYS,
  METHOD_LABEL,
  agingSummary,
  allocateFifo,
  clampTerms,
  creditCheck,
  defaultAccountFor,
  dueDate,
  methodProblem,
  needsApproval,
  obligation,
  outstanding,
  pickupPaymentLines,
  r2,
  settlementStatus,
  type PickupPaymentKind,
  type PickupPaymentMethod,
  type SettlementMethod,
} from './pickup-settlement.util';

const OID = /^[a-f0-9]{24}$/i;
const ACCOUNT = /^\d{4}$/;
const clip = (v: unknown, n: number) =>
  (typeof v === 'string' || typeof v === 'number' ? String(v) : '')
    .trim()
    .slice(0, n) || null;

/** What assignment decided about paying the seller (validated before the pickup is assigned). */
export interface SettlementPlan {
  method: SettlementMethod;
  estimate: Awaited<ReturnType<FinanceService['pickupShareEstimate']>> | null;
  override: { reason: string; overBy: number } | null;
}

/**
 * Dispatch Phase 3 — paying the seller for packages Edudeen picks up (credit / cash by rider / bank / online, or the
 * wallet as before). One pickup_settlements row per package; payments in pickup_settlement_payments; per-store terms
 * in pickup_credit_terms. FinanceService takes the package out of the seller's wallet exactly once (see the util).
 */
@Injectable()
export class PickupSettlementsService {
  private readonly logger = new Logger(PickupSettlementsService.name);

  constructor(
    private readonly db: DatabaseService,
    @InjectModel(DispatchJob.name) private readonly jobs: Model<DispatchJob>,
    @InjectModel(DispatchSettingsDoc.name)
    private readonly settingsModel: Model<DispatchSettingsDoc>,
    @InjectModel(PickupSettlement.name)
    private readonly settlements: Model<PickupSettlement>,
    @InjectModel(PickupPayment.name)
    private readonly payments: Model<PickupPayment>,
    @InjectModel(PickupCreditTerms.name)
    private readonly termsModel: Model<PickupCreditTerms>,
    private readonly finance: FinanceService,
    private readonly ledger: AccountingService,
    private readonly riders: RidersService,
    private readonly activity: ActivityLogService,
    @Optional() private readonly realtime?: RealtimeService,
  ) {}

  private can(actor: RiderActor, ...perms: string[]) {
    return actor.isOwner || perms.some((p) => actor.perms?.has(p));
  }
  private need(actor: RiderActor, ...perms: string[]) {
    if (!this.can(actor, ...perms))
      throw new ForbiddenException('Your role does not allow this.');
  }
  /** Who may record payments and terms: dispatch managers, managed-store managers, accountants. */
  private needPrepare(actor: RiderActor) {
    this.need(actor, 'dispatch.manage', 'managed.manage', 'accounting.prepare');
  }
  needView(actor: RiderActor) {
    this.need(
      actor,
      'dispatch.view',
      'dispatch.manage',
      'managed.manage',
      'accounting.view',
      'accounting.prepare',
      'accounting.approve',
    );
  }

  // ── Terms ─────────────────────────────────────────────────────────────────
  async terms(storeId: string) {
    const t: any = await this.termsModel.findOne({ storeId }).lean();
    return {
      storeId,
      defaultMethod: (t?.defaultMethod ?? 'wallet') as SettlementMethod,
      creditLimit:
        t?.creditLimit === null || t?.creditLimit === undefined
          ? null
          : Number(t.creditLimit),
      termsDays: clampTerms(t?.termsDays ?? DEFAULT_TERMS_DAYS),
      updatedAt: t?.updatedAt ?? null,
    };
  }

  async saveTerms(actor: RiderActor, storeId: string, body: any) {
    this.needPrepare(actor);
    const store: any = OID.test(storeId)
      ? await this.db.repositories.storeModel
          .findById(storeId)
          .select('name')
          .lean()
      : null;
    if (!store) throw new NotFoundException('Store not found.');
    const method = String(body?.defaultMethod ?? 'wallet');
    if (methodProblem(method, 'rider'))
      throw new BadRequestException(methodProblem(method, 'rider') as string);
    let creditLimit: number | null = null;
    if (
      body?.creditLimit !== null &&
      body?.creditLimit !== undefined &&
      body?.creditLimit !== ''
    ) {
      creditLimit = Number(body.creditLimit);
      if (
        !Number.isFinite(creditLimit) ||
        creditLimit < 0 ||
        creditLimit > 1_000_000_000
      )
        throw new BadRequestException(
          'Credit limit must be 0 or more (leave empty for no limit).',
        );
      creditLimit = r2(creditLimit);
    }
    const termsDays = clampTerms(body?.termsDays ?? DEFAULT_TERMS_DAYS);
    const now = new Date();
    await this.termsModel.updateOne(
      { storeId },
      {
        $set: {
          defaultMethod: method,
          creditLimit,
          termsDays,
          updatedBy: actor.id,
        },
        $push: {
          history: {
            $each: [
              {
                action: 'terms_updated',
                at: now,
                actorId: actor.id,
                note: `${METHOD_LABEL[method as SettlementMethod]}, limit ${creditLimit ?? 'none'}, ${termsDays} days`,
              },
            ],
            $slice: -50,
          },
        },
      },
      { upsert: true },
    );
    this.log(
      actor,
      'seller_pay_terms_updated',
      `${store.name ?? 'Store'}: seller payment ${METHOD_LABEL[method as SettlementMethod]}, credit limit ${creditLimit ?? 'none'}, ${termsDays} days`,
      { storeId },
    );
    return this.terms(storeId);
  }

  async autoApproveUpTo(): Promise<number> {
    const d: any = await this.settingsModel
      .findOne({ key: 'default' })
      .select('sellerPayAutoApproveUpTo')
      .lean();
    return Math.max(0, Number(d?.sellerPayAutoApproveUpTo) || 0);
  }

  async saveAutoApprove(actor: RiderActor, value: unknown) {
    this.need(actor, 'accounting.approve');
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0 || n > 100_000_000)
      throw new BadRequestException('Enter an amount of 0 or more.');
    await this.settingsModel.updateOne(
      { key: 'default' },
      { $set: { sellerPayAutoApproveUpTo: r2(n), updatedBy: actor.id } },
      { upsert: true },
    );
    this.log(
      actor,
      'seller_pay_auto_approve',
      `Seller payments up to ${r2(n)} post without a second approver`,
    );
    return { sellerPayAutoApproveUpTo: r2(n) };
  }

  /** What Edudeen owes this seller (one currency) for packages planned or collected, excluding one job. */
  async owedTo(storeId: string, currency: string, excludeJobId?: string) {
    const rows: any[] = await this.settlements
      .find({
        storeId,
        currency,
        status: { $in: ['planned', 'open'] },
        ...(excludeJobId ? { jobId: { $ne: excludeJobId } } : {}),
      })
      .select('method status share finalShare paidAmount')
      .lean();
    return r2(rows.reduce((s, x) => s + Math.max(0, outstanding(x)), 0));
  }

  // ── Assignment ────────────────────────────────────────────────────────────
  private async orderAndPackage(job: any) {
    const order: any = await this.db.repositories.orderModel
      .findById(job.orderId)
      .select(
        'orderNumber currency paymentType fxSnapshots sellerOrders isPaid',
      )
      .lean();
    if (!order) throw new NotFoundException('Order not found.');
    const so = (order.sellerOrders ?? []).find(
      (x: any) => String(x._id) === String(job.sellerOrderId),
    );
    if (!so) throw new NotFoundException('Package not found.');
    return { order, so };
  }

  /** Breakdown + defaults for the assignment dialog. */
  async preview(job: any) {
    const { order, so } = await this.orderAndPackage(job);
    const terms = await this.terms(job.storeId);
    const existing: any = await this.settlements
      .findOne({ jobId: String(job._id) })
      .lean();
    if (so.settledViaConnect)
      return {
        connectSettled: true,
        estimate: null,
        terms,
        credit: null,
        existing: existing ? this.view(existing) : null,
        defaultMethod: 'wallet',
      };
    const estimate = await this.finance.pickupShareEstimate(order, so);
    const owed = await this.owedTo(
      job.storeId,
      estimate.currency,
      String(job._id),
    );
    return {
      connectSettled: false,
      estimate,
      terms,
      credit: creditCheck({
        limit: terms.creditLimit,
        outstanding: owed,
        amount: estimate.share,
      }),
      existing: existing ? this.view(existing) : null,
      defaultMethod:
        existing && existing.status !== 'void'
          ? existing.method
          : terms.defaultMethod,
    };
  }

  /**
   * Validates the seller-payment choice sent with a pickup assignment (body.sellerPayment, body.creditOverrideReason)
   * BEFORE the pickup is assigned. No choice = keep the current settlement, or the store's default.
   */
  async planForAssign(
    actor: RiderActor,
    job: any,
    body: any,
    pickupMethod: string,
  ): Promise<SettlementPlan> {
    const existing: any = await this.settlements
      .findOne({ jobId: String(job._id) })
      .lean();
    const terms = await this.terms(job.storeId);
    const method = String(
      body?.sellerPayment ??
        (existing && existing.status !== 'void'
          ? existing.method
          : terms.defaultMethod),
    ) as SettlementMethod;
    const { order, so } = await this.orderAndPackage(job);
    if (so.settledViaConnect) {
      if (method !== 'wallet' && body?.sellerPayment)
        throw new BadRequestException(
          "The buyer's card payment already went to the seller's own Stripe account. Nothing more is paid at pickup.",
        );
      return { method: 'wallet', estimate: null, override: null };
    }
    const problem = methodProblem(method, pickupMethod);
    if (problem) throw new BadRequestException(problem);
    if (
      existing &&
      existing.status !== 'void' &&
      existing.method !== method &&
      (existing.paidAmount ?? 0) !== 0
    )
      throw new BadRequestException(
        `The seller has already been paid ${existing.currency} ${existing.paidAmount} for this order (${METHOD_LABEL[existing.method as SettlementMethod]}). The payment method can't be changed now.`,
      );
    if (method === 'wallet') return { method, estimate: null, override: null };
    const estimate = await this.finance.pickupShareEstimate(order, so);
    let override: SettlementPlan['override'] = null;
    if (method === 'credit') {
      const owed = await this.owedTo(
        job.storeId,
        estimate.currency,
        String(job._id),
      );
      const check = creditCheck({
        limit: terms.creditLimit,
        outstanding: owed,
        amount: estimate.share,
      });
      if (!check.ok) {
        const reason = clip(body?.creditOverrideReason, 300);
        if (!reason)
          throw new BadRequestException({
            code: 'CREDIT_LIMIT',
            message: `Over this seller's credit limit by ${estimate.currency} ${check.overBy} (limit ${check.limit}, owed ${check.outstanding}, this order ${estimate.share}). Give a reason to go over it, or choose another payment method.`,
            ...check,
            share: estimate.share,
            currency: estimate.currency,
          });
        if (!this.can(actor, 'dispatch.manage', 'accounting.approve'))
          throw new ForbiddenException(
            'Only a dispatch manager or finance approver can go over a credit limit.',
          );
        override = { reason, overBy: check.overBy };
      }
    }
    return { method, estimate, override };
  }

  /** Saves the plan once the pickup is assigned (rider or courier). Courier pickups open the settlement at once. */
  async applyPlan(actor: RiderActor, jobId: string, plan: SettlementPlan) {
    const job: any = await this.jobs.findById(jobId).lean();
    if (!job) return null;
    const existing: any = await this.settlements.findOne({ jobId }).lean();
    const now = new Date();
    if (plan.method === 'wallet') {
      if (existing && existing.status !== 'void')
        await this.voidSettlement(
          existing,
          'switched to the seller wallet',
          actor.id,
        );
      await this.jobs.updateOne(
        { _id: job._id },
        { $set: { sellerPayment: null } },
      );
      return null;
    }
    const e = plan.estimate!;
    const terms = await this.terms(job.storeId);
    const collected =
      !!job.pickedUpAt ||
      job.status === 'picked_up' ||
      job.pickupMethod === 'courier';
    const pickedUpAt = job.pickedUpAt
      ? new Date(job.pickedUpAt)
      : collected
        ? now
        : null;
    const set: Record<string, unknown> = {
      orderId: job.orderId,
      sellerOrderId: job.sellerOrderId,
      orderNumber: job.orderNumber ?? null,
      storeId: job.storeId,
      sellerId: job.sellerId,
      method: plan.method,
      currency: e.currency,
      itemsTotal: e.itemsTotal,
      commission: e.commission,
      processingFee: e.processingFee,
      commissionRate: e.commissionRate,
      commissionSource: e.commissionSource,
      share: e.share,
      pickedUpAt,
      dueAt: pickedUpAt
        ? dueDate(plan.method, pickedUpAt, terms.termsDays)
        : null,
      ...(plan.override
        ? {
            creditOverride: {
              by: actor.id,
              reason: plan.override.reason,
              at: now,
              overBy: plan.override.overBy,
            },
          }
        : {}),
    };
    const base = {
      ...(existing ?? {}),
      ...set,
      paidAmount: existing?.paidAmount ?? 0,
      finalShare: existing?.finalShare ?? null,
    };
    set.status = pickedUpAt
      ? settlementStatus({ ...base, status: 'open' })
      : 'planned';
    const doc: any = await this.settlements
      .findOneAndUpdate(
        { jobId },
        {
          $set: set,
          $setOnInsert: { jobId, createdBy: actor.id },
          $push: {
            history: {
              $each: [
                {
                  action:
                    existing &&
                    existing.status !== 'void' &&
                    existing.method !== plan.method
                      ? 'method_changed'
                      : 'planned',
                  at: now,
                  actorId: actor.id,
                  note: `${METHOD_LABEL[plan.method]}: ${e.currency} ${e.share}${plan.override ? ` (over credit limit by ${plan.override.overBy}: ${plan.override.reason})` : ''}`,
                },
              ],
              $slice: -100,
            },
          },
        },
        { upsert: true, new: true },
      )
      .lean();
    await this.snapshot(doc);
    // The sale may already be credited (rare: paid and completed before pickup): take it out of the wallet now.
    await this.finance
      .offsetPickupSettlement(String(doc._id))
      .catch((err: any) =>
        this.logger.error(`offset ${String(doc._id)}: ${err?.message}`),
      );
    this.log(
      actor,
      'seller_pay_planned',
      `Order #${job.orderNumber ?? job.orderId}: seller paid by ${METHOD_LABEL[plan.method]} (${e.currency} ${e.share})${plan.override ? ` — over credit limit: ${plan.override.reason}` : ''}`,
      { settlementId: String(doc._id) },
      job,
    );
    return this.view(doc);
  }

  private async voidSettlement(s: any, reason: string, actorId: string) {
    if (s.offsetApplied)
      await this.finance.reversePickupOffset(String(s._id), reason);
    const doc: any = await this.settlements
      .findOneAndUpdate(
        { _id: s._id, status: { $ne: 'void' } },
        {
          $set: { status: 'void' },
          $push: {
            history: { action: 'void', at: new Date(), actorId, note: reason },
          },
        },
        { new: true },
      )
      .lean();
    if (doc) await this.snapshot(doc);
  }

  /** Mirrors the settlement onto its dispatch job (board, rider app and seller panel read it there). */
  private async snapshot(s: any) {
    await this.jobs.updateOne(
      { _id: s.jobId },
      {
        $set: {
          sellerPayment:
            s.status === 'void'
              ? null
              : {
                  settlementId: String(s._id),
                  method: s.method,
                  share: r2(obligation(s)),
                  currency: s.currency,
                  status: s.status,
                  paidAmount: r2(s.paidAmount ?? 0),
                },
        },
      },
    );
    try {
      this.realtime?.emitTo({ stores: [s.storeId], admin: true }, [
        'dispatch',
        'orders',
      ]);
    } catch {
      /* best effort */
    }
  }

  // ── Rider pickup (cash by rider) ──────────────────────────────────────────
  /** Before the pickup step: a cash settlement needs the rider to confirm they paid the seller. Returns the amount. */
  async beforeRiderPickup(
    riderId: string,
    jobId: string,
    body: any,
  ): Promise<number | null> {
    const job: any = await this.jobs
      .findOne({ _id: jobId, riderId })
      .select('sellerPayment')
      .lean();
    const sp = job?.sellerPayment;
    if (!sp || sp.method !== 'cash' || (sp.paidAmount ?? 0) > 0) return null;
    if (body?.sellerCashPaid !== true && body?.sellerCashPaid !== 'true')
      throw new BadRequestException(
        `Pay the seller ${sp.currency} ${sp.share} in cash, then confirm it.`,
      );
    const amount =
      body?.sellerCashAmount === undefined ||
      body?.sellerCashAmount === null ||
      body?.sellerCashAmount === ''
        ? Number(sp.share)
        : Number(body.sellerCashAmount);
    if (
      !Number.isFinite(amount) ||
      amount <= 0 ||
      amount > Number(sp.share) * 1.5 + 1
    )
      throw new BadRequestException(
        `Enter the cash you paid the seller (${sp.currency} ${sp.share} due).`,
      );
    return r2(amount);
  }

  /** After the pickup step: opens the settlement; for cash, records the rider's payment (rider wallet + books). */
  async afterRiderPickup(
    riderId: string,
    jobId: string,
    cashPaid: number | null,
  ) {
    const job: any = await this.jobs.findById(jobId).lean();
    if (!job) return;
    await this.openForPickup(job);
    if (cashPaid === null) return;
    const s: any = await this.settlements
      .findOne({ jobId, method: 'cash' })
      .lean();
    if (!s || s.status === 'void') return;
    const key = `cash_rider:${jobId}`;
    let payment: any = await this.payments.findOne({ key }).lean();
    if (!payment) {
      try {
        payment = (
          await this.payments.create({
            storeId: s.storeId,
            sellerId: s.sellerId,
            kind: 'at_pickup',
            method: 'cash_rider',
            amount: cashPaid,
            currency: s.currency,
            status: 'pending',
            settlementId: String(s._id),
            riderId,
            jobId,
            key,
            preparedBy: riderId,
            note: `Paid by ${job.riderName ?? 'the rider'} at pickup`,
          })
        ).toObject();
      } catch (err: any) {
        if (err?.code !== 11000) throw err;
        payment = await this.payments.findOne({ key }).lean();
      }
    }
    if (payment.status === 'pending') await this.postRiderCash(payment, job);
  }

  /**
   * Posts a rider's cash payment: the rider wallet entry (idempotent per job: Dr 2000 / Cr 1130), then the payment
   * and the settlement. Safe to repeat — the minute job retries any left pending by a failure in between.
   */
  private async postRiderCash(payment: any, job: any) {
    const res = await this.riders.recordSellerCash(
      job,
      payment.amount,
      payment.currency,
      String(payment._id),
    );
    const claimed = await this.payments.findOneAndUpdate(
      { _id: payment._id, status: 'pending' },
      {
        $set: {
          status: 'posted',
          approvedBy: 'system',
          approvedAt: new Date(),
          walletEntryId: res.entryId,
          journalId: res.journalId,
          postingError: null,
          allocations: [
            { settlementId: payment.settlementId, amount: payment.amount },
          ],
        },
      },
      { new: true },
    );
    if (!claimed) return;
    await this.allocate(
      payment.settlementId,
      String(payment._id),
      payment.amount,
      payment.riderId ?? 'system',
    );
    if (res.riderBalance < 0)
      this.log(
        { id: payment.riderId ?? 'system' },
        'rider_cash_negative',
        `${job.riderName ?? 'Rider'} paid the seller more cash than they held (balance ${res.riderBalance}). Check the rider's float.`,
        { jobId: String(job._id) },
        job,
      );
  }

  /** Planned → open when the parcel is collected (rider step, courier booking, or found by the minute job). */
  private async openForPickup(job: any) {
    const s: any = await this.settlements
      .findOne({ jobId: String(job._id), status: 'planned' })
      .lean();
    if (!s) return;
    const terms = await this.terms(job.storeId);
    const at = job.pickedUpAt ? new Date(job.pickedUpAt) : new Date();
    const doc: any = await this.settlements
      .findOneAndUpdate(
        { _id: s._id, status: 'planned' },
        {
          $set: {
            pickedUpAt: at,
            dueAt: dueDate(s.method, at, terms.termsDays),
            status: settlementStatus({ ...s, status: 'open' }),
          },
          $push: {
            history: {
              action: 'picked_up',
              at: new Date(),
              actorId: 'system',
              note: null,
            },
          },
        },
        { new: true },
      )
      .lean();
    if (doc) await this.snapshot(doc);
  }

  /** Adds a posted payment to a settlement and recomputes its status. */
  private async allocate(
    settlementId: string,
    paymentId: string,
    amount: number,
    actorId: string,
  ) {
    const doc: any = await this.settlements
      .findOneAndUpdate(
        { _id: settlementId, 'payments.paymentId': { $ne: paymentId } },
        {
          $inc: { paidAmount: r2(amount) },
          $push: {
            payments: { paymentId, amount: r2(amount), at: new Date() },
            history: {
              action: amount >= 0 ? 'paid' : 'recovered',
              at: new Date(),
              actorId,
              note: String(r2(amount)),
            },
          },
        },
        { new: true },
      )
      .lean();
    if (!doc) return;
    const status = settlementStatus(doc);
    if (status !== doc.status)
      await this.settlements.updateOne({ _id: doc._id }, { $set: { status } });
    await this.snapshot({ ...doc, status });
  }

  // ── Payments (bank / online / office cash), credit payments, recoveries ───
  async recordPayment(actor: RiderActor, storeId: string, body: any) {
    this.needPrepare(actor);
    const method = String(body?.method ?? '') as PickupPaymentMethod;
    if (!['cash', 'bank_transfer', 'online'].includes(method))
      throw new BadRequestException(
        'Choose cash (office), bank transfer or online.',
      );
    const amount = r2(Number(body?.amount));
    if (!(amount > 0) || amount > 1_000_000_000)
      throw new BadRequestException('Enter an amount above 0.');
    const reference = clip(body?.reference, 120);
    if (method !== 'cash' && !reference)
      throw new BadRequestException(
        'Add the transfer or transaction reference.',
      );
    const account = clip(body?.account, 4) ?? defaultAccountFor(method);
    if (!ACCOUNT.test(account))
      throw new BadRequestException(
        'Choose the account the money was paid from.',
      );
    let kind: PickupPaymentKind = 'credit_payment';
    let settlementId: string | null = null;
    let currency = String(body?.currency ?? '').toUpperCase();
    if (body?.settlementId) {
      settlementId = String(body.settlementId);
      const s: any = OID.test(settlementId)
        ? await this.settlements.findOne({ _id: settlementId, storeId }).lean()
        : null;
      if (!s || s.status === 'void')
        throw new NotFoundException(
          'That order is not settled outside the wallet.',
        );
      const owed = outstanding(s);
      if (amount - owed > 0.005)
        throw new BadRequestException(
          `Only ${s.currency} ${owed} is still owed for this order.`,
        );
      kind = 'at_pickup';
      currency = s.currency;
    } else {
      if (!currency) throw new BadRequestException('Choose the currency.');
      const open: any[] = await this.settlements
        .find({ storeId, currency, status: 'open' })
        .select('share finalShare paidAmount status method')
        .lean();
      const owed = r2(
        open.reduce((x, s) => x + Math.max(0, outstanding(s)), 0),
      );
      if (amount - owed > 0.005)
        throw new BadRequestException(
          `Edudeen owes this seller ${currency} ${owed} for picked-up goods. Pay that or less.`,
        );
    }
    const store: any = await this.db.repositories.storeModel
      .findById(storeId)
      .select('sellerId name')
      .lean();
    if (!store) throw new NotFoundException('Store not found.');
    const pending = needsApproval({
      isOwner: actor.isOwner,
      amount,
      autoApproveUpTo: await this.autoApproveUpTo(),
      method,
    });
    const payment: any = (
      await this.payments.create({
        storeId,
        sellerId: String(store.sellerId),
        kind,
        method,
        amount,
        currency,
        status: 'pending',
        settlementId,
        account,
        reference,
        note: clip(body?.note, 300),
        preparedBy: actor.id,
      })
    ).toObject();
    this.log(
      actor,
      'seller_pay_recorded',
      `${store.name ?? 'Store'}: ${METHOD_LABEL[method as SettlementMethod] ?? method} ${currency} ${amount}${pending ? ' (waiting for approval)' : ''}`,
      { paymentId: String(payment._id), storeId },
    );
    if (pending) return this.paymentView(payment);
    return this.paymentView(await this.post(payment, actor.id));
  }

  /** Money back from an overpaid seller: deduct from their wallet, or cash / bank received. */
  async recordRecovery(actor: RiderActor, storeId: string, body: any) {
    this.needPrepare(actor);
    const method = String(body?.method ?? '') as PickupPaymentMethod;
    if (
      !['wallet_deduction', 'cash', 'bank_transfer', 'online'].includes(method)
    )
      throw new BadRequestException(
        'Choose: deduct from the seller wallet, cash, bank transfer or online.',
      );
    const settlementId = String(body?.settlementId ?? '');
    const s: any = OID.test(settlementId)
      ? await this.settlements.findOne({ _id: settlementId, storeId }).lean()
      : null;
    if (!s) throw new NotFoundException('Order not found.');
    const over = r2(-outstanding(s));
    if (!(over > 0))
      throw new BadRequestException(
        'This seller was not overpaid for this order.',
      );
    const amount = r2(Number(body?.amount ?? over));
    if (!(amount > 0) || amount - over > 0.005)
      throw new BadRequestException(`Recover up to ${s.currency} ${over}.`);
    const reference = clip(body?.reference, 120);
    if (['bank_transfer', 'online'].includes(method) && !reference)
      throw new BadRequestException('Add the transfer reference.');
    const account =
      method === 'wallet_deduction'
        ? null
        : (clip(body?.account, 4) ?? defaultAccountFor(method));
    if (account && !ACCOUNT.test(account))
      throw new BadRequestException('Choose the account the money went into.');
    const pending = needsApproval({
      isOwner: actor.isOwner,
      amount,
      autoApproveUpTo: await this.autoApproveUpTo(),
      method,
    });
    const payment: any = (
      await this.payments.create({
        storeId,
        sellerId: s.sellerId,
        kind: 'recovery',
        method,
        amount,
        currency: s.currency,
        status: 'pending',
        settlementId,
        account,
        reference,
        note: clip(body?.note, 300),
        preparedBy: actor.id,
      })
    ).toObject();
    this.log(
      actor,
      'seller_pay_recovery',
      `Order #${s.orderNumber ?? s.orderId}: recover ${s.currency} ${amount} (${method})${pending ? ' — waiting for approval' : ''}`,
      { paymentId: String(payment._id), storeId },
    );
    if (pending) return this.paymentView(payment);
    return this.paymentView(await this.post(payment, actor.id));
  }

  async decide(
    actor: RiderActor,
    paymentId: string,
    approve: boolean,
    reason?: string,
  ) {
    this.need(actor, 'accounting.approve');
    const p: any = OID.test(paymentId)
      ? await this.payments.findById(paymentId).lean()
      : null;
    if (!p) throw new NotFoundException('Payment not found.');
    if (p.status !== 'pending')
      throw new BadRequestException('This payment is already decided.');
    if (p.method === 'cash_rider')
      throw new BadRequestException(
        "Cash paid by a rider posts by itself (it is checked at the rider's cash handover).",
      );
    if (!actor.isOwner && p.preparedBy === actor.id)
      throw new ForbiddenException(
        'Someone else must approve what you recorded.',
      );
    if (!approve) {
      const why = clip(reason, 300);
      if (!why) throw new BadRequestException('Give a reason.');
      const res: any = await this.payments
        .findOneAndUpdate(
          { _id: p._id, status: 'pending' },
          {
            $set: {
              status: 'rejected',
              rejectReason: why,
              approvedBy: actor.id,
              approvedAt: new Date(),
            },
          },
          { new: true },
        )
        .lean();
      this.log(
        actor,
        'seller_pay_rejected',
        `Seller payment ${p.currency} ${p.amount} rejected: ${why}`,
        { paymentId },
      );
      return this.paymentView(res ?? p);
    }
    const posted = await this.post(p, actor.id);
    this.log(
      actor,
      'seller_pay_approved',
      `Seller payment ${p.currency} ${p.amount} approved and posted`,
      { paymentId },
    );
    return this.paymentView(posted);
  }

  /**
   * Posts a pending payment: allocations (oldest due first for credit payments), journal (bank / cash accounts; a
   * wallet deduction moves the wallet instead), then the settlements. The payment is claimed pending → posted first
   * so two approvers can never post it twice.
   */
  private async post(p: any, approverId: string) {
    let allocations: { settlementId: string; amount: number }[];
    if (p.kind === 'credit_payment') {
      const open: any[] = await this.settlements
        .find({ storeId: p.storeId, currency: p.currency, status: 'open' })
        .select('share finalShare paidAmount status method dueAt pickedUpAt')
        .lean();
      try {
        allocations = allocateFifo(
          open.map((s) => ({
            id: String(s._id),
            outstanding: outstanding(s),
            dueAt: s.dueAt,
            pickedUpAt: s.pickedUpAt,
          })),
          p.amount,
        ).map((a) => ({ settlementId: a.id, amount: a.amount }));
      } catch (err: any) {
        throw new BadRequestException(String(err?.message ?? err));
      }
    } else {
      allocations = [
        {
          settlementId: p.settlementId,
          amount: p.kind === 'recovery' ? -p.amount : p.amount,
        },
      ];
    }
    const claimed: any = await this.payments
      .findOneAndUpdate(
        { _id: p._id, status: 'pending' },
        {
          $set: {
            status: 'posted',
            approvedBy: approverId,
            approvedAt: new Date(),
            allocations,
          },
        },
        { new: true },
      )
      .lean();
    if (!claimed)
      throw new BadRequestException(
        'This payment was just decided by someone else.',
      );
    try {
      if (p.method === 'wallet_deduction') {
        const s: any = await this.settlements
          .findById(p.settlementId)
          .select('orderNumber orderId')
          .lean();
        const r = await this.finance.deductPickupRecovery({
          storeId: p.storeId,
          sellerId: p.sellerId,
          currency: p.currency,
          amount: p.amount,
          settlementId: p.settlementId,
          paymentId: String(p._id),
          orderId: String(s?.orderId ?? p.settlementId),
          orderNumber: s?.orderNumber ?? null,
        });
        await this.payments.updateOne(
          { _id: p._id },
          { $set: { walletTxId: r.txId } },
        );
      } else {
        const journalId = await this.journal(claimed);
        await this.payments.updateOne(
          { _id: p._id },
          { $set: { journalId, postingError: null } },
        );
      }
    } catch (err: any) {
      // Not posted: put it back so it can be fixed and approved again.
      await this.payments.updateOne(
        { _id: p._id, status: 'posted' },
        {
          $set: {
            status: 'pending',
            approvedBy: null,
            approvedAt: null,
            allocations: [],
            postingError: String(err?.message ?? err).slice(0, 300),
          },
        },
      );
      throw new BadRequestException(
        `Could not post to the books: ${String(err?.message ?? err).slice(0, 200)}`,
      );
    }
    for (const a of allocations)
      await this.allocate(a.settlementId, String(p._id), a.amount, approverId);
    return this.payments.findById(p._id).lean();
  }

  private async journal(p: any): Promise<string> {
    const store: any = await this.db.repositories.storeModel
      .findById(p.storeId)
      .select('name')
      .lean();
    const cur = String(p.currency || BASE_CURRENCY).toUpperCase();
    const date = new Date();
    const fxRate =
      cur === BASE_CURRENCY
        ? 1
        : (await new FxResolver(this.db).rate(cur, date)).fxRate;
    const lines = pickupPaymentLines(p, {
      fxRate,
      baseCurrency: BASE_CURRENCY,
      store: { id: p.storeId, name: store?.name ?? null },
      account: p.account ?? defaultAccountFor(p.method),
    });
    const { entry } = await this.ledger.postJournal({
      date,
      memo: `${p.kind === 'recovery' ? 'Seller paid back' : 'Seller paid for picked-up goods'} — ${store?.name ?? 'store'}${p.reference ? ` · ${p.reference}` : ''}`.slice(
        0,
        500,
      ),
      lines: lines as any,
      kind: 'auto',
      preparedBy: p.preparedBy ?? 'system',
      approvedBy: p.approvedBy ?? 'system',
      source: {
        type: 'pickup_payment',
        id: String(p._id),
        ref: p.reference ?? null,
      },
    });
    return String(entry._id);
  }

  // ── Minute job ────────────────────────────────────────────────────────────
  /**
   * Opens settlements whose parcel was collected, zeroes the obligation of packages cancelled before the sale was
   * credited (so anything paid shows as owed back), voids unpaid plans for cancelled jobs, and retries the wallet
   * offset where the sale credit already exists. Every step is a conditional update, safe on several instances.
   */
  async housekeeping(limit = 100) {
    // Rider cash payments left pending by a failure between the payment row and the rider wallet entry.
    const stuck: any[] = await this.payments
      .find({
        method: 'cash_rider',
        status: 'pending',
        createdAt: { $lt: new Date(Date.now() - 60_000) },
      })
      .limit(limit)
      .lean();
    for (const p of stuck) {
      const job: any = p.jobId
        ? await this.jobs.findById(p.jobId).lean()
        : null;
      if (!job) continue;
      await this.postRiderCash(p, job).catch((err: any) =>
        this.payments.updateOne(
          { _id: p._id, status: 'pending' },
          { $set: { postingError: String(err?.message ?? err).slice(0, 300) } },
        ),
      );
    }
    const planned: any[] = await this.settlements
      .find({ status: 'planned' })
      .select('jobId')
      .limit(limit)
      .lean();
    if (planned.length) {
      const jobs: any[] = await this.jobs
        .find({ _id: { $in: planned.map((p) => p.jobId) } })
        .select('pickedUpAt status pickupMethod storeId')
        .lean();
      for (const j of jobs) {
        if (
          j.pickedUpAt ||
          j.status === 'picked_up' ||
          j.pickupMethod === 'courier'
        )
          await this.openForPickup(j);
        else if (j.status === 'closed' || j.status === 'cannot_fulfil') {
          const s: any = await this.settlements
            .findOne({ jobId: String(j._id), status: 'planned' })
            .lean();
          if (s && !(s.paidAmount ?? 0))
            await this.voidSettlement(
              s,
              'order cancelled before pickup',
              'system',
            );
        }
      }
    }
    // Cancelled / refunded before the sale was credited: nothing is owed for the package any more.
    const live: any[] = await this.settlements
      .find({
        status: { $in: ['planned', 'open', 'paid'] },
        offsetApplied: { $ne: true },
        finalShare: null,
      })
      .select(
        'orderId sellerOrderId storeId sellerId method status share paidAmount',
      )
      .limit(limit)
      .lean();
    if (!live.length) return;
    const orders: any[] = await this.db.repositories.orderModel
      .find({
        _id: {
          $in: [...new Set(live.map((s) => s.orderId))].filter((id) =>
            OID.test(id),
          ),
        },
      })
      .select('sellerOrders._id sellerOrders.status')
      .lean();
    const pkgStatus = new Map<string, string>();
    for (const o of orders)
      for (const so of o.sellerOrders ?? [])
        pkgStatus.set(String(so._id), so.status);
    for (const s of live) {
      const st = pkgStatus.get(String(s.sellerOrderId));
      if (st === 'cancelled' || st === 'refunded') {
        if (s.status === 'planned' && !(s.paidAmount ?? 0)) {
          await this.voidSettlement(s, `order ${st}`, 'system');
          continue;
        }
        const doc: any = await this.settlements
          .findOneAndUpdate(
            { _id: s._id, offsetApplied: { $ne: true }, finalShare: null },
            {
              $set: { finalShare: 0 },
              $push: {
                history: {
                  action: 'order_cancelled',
                  at: new Date(),
                  actorId: 'system',
                  note: `Order ${st}: nothing is owed for it${s.paidAmount ? `; ${s.paidAmount} paid is owed back` : ''}`,
                },
              },
            },
            { new: true },
          )
          .lean();
        if (doc) {
          const status = settlementStatus({
            ...doc,
            status: doc.status === 'planned' ? 'open' : doc.status,
          });
          await this.settlements.updateOne(
            { _id: doc._id },
            { $set: { status } },
          );
          await this.snapshot({ ...doc, status });
        }
        continue;
      }
      if (s.method !== 'wallet')
        await this.finance
          .offsetPickupSettlement(String(s._id))
          .catch(() => undefined);
    }
  }

  // ── Lists ─────────────────────────────────────────────────────────────────
  view(s: any) {
    return {
      id: String(s._id),
      jobId: s.jobId,
      orderId: s.orderId,
      orderNumber: s.orderNumber ?? null,
      storeId: s.storeId,
      method: s.method,
      methodLabel: METHOD_LABEL[s.method as SettlementMethod] ?? s.method,
      status: s.status,
      currency: s.currency,
      itemsTotal: s.itemsTotal ?? 0,
      commission: s.commission ?? 0,
      processingFee: s.processingFee ?? 0,
      commissionRate: s.commissionRate ?? 0,
      share: s.share ?? 0,
      finalShare: s.finalShare ?? null,
      owed: obligation(s),
      paidAmount: r2(s.paidAmount ?? 0),
      outstanding: outstanding(s),
      pickedUpAt: s.pickedUpAt ?? null,
      dueAt: s.dueAt ?? null,
      overdue:
        !!s.dueAt &&
        s.status === 'open' &&
        new Date(s.dueAt).getTime() < Date.now(),
      creditOverride: s.creditOverride ?? null,
      inWallet: false,
      offsetApplied: !!s.offsetApplied,
      createdAt: s.createdAt ?? null,
    };
  }

  paymentView(p: any) {
    return {
      id: String(p._id),
      storeId: p.storeId,
      kind: p.kind,
      method: p.method,
      amount: p.amount,
      currency: p.currency,
      status: p.status,
      settlementId: p.settlementId ?? null,
      allocations: p.allocations ?? [],
      account: p.account ?? null,
      reference: p.reference ?? null,
      note: p.note ?? null,
      riderId: p.riderId ?? null,
      journalId: p.journalId ?? null,
      postingError: p.postingError ?? null,
      preparedBy: p.preparedBy ?? null,
      approvedBy: p.approvedBy ?? null,
      approvedAt: p.approvedAt ?? null,
      rejectReason: p.rejectReason ?? null,
      createdAt: p.createdAt ?? null,
    };
  }

  /** Seller credit page: one row per store and currency with anything outside the wallet, plus stores with terms. */
  async summary(actor: RiderActor, q: { q?: string }) {
    this.needView(actor);
    const now = new Date();
    const rows: any[] = await this.settlements
      .find({ status: { $in: ['planned', 'open', 'overpaid'] } })
      .select(
        'storeId currency method status share finalShare paidAmount pickedUpAt dueAt',
      )
      .lean();
    const termsRows: any[] = await this.termsModel.find({}).lean();
    const storeIds = [
      ...new Set([
        ...rows.map((r) => r.storeId),
        ...termsRows.map((t) => t.storeId),
      ]),
    ].filter((id) => OID.test(id));
    const stores: any[] = storeIds.length
      ? await this.db.repositories.storeModel
          .find({ _id: { $in: storeIds } })
          .select('name managementType baseCurrency')
          .lean()
      : [];
    const storeById = new Map(stores.map((s) => [String(s._id), s]));
    const termsById = new Map(termsRows.map((t) => [t.storeId, t]));
    const groups = new Map<string, any[]>();
    for (const r of rows)
      groups.set(`${r.storeId}|${r.currency}`, [
        ...(groups.get(`${r.storeId}|${r.currency}`) ?? []),
        r,
      ]);
    for (const t of termsRows) {
      const cur = storeById.get(t.storeId)?.baseCurrency ?? 'PKR';
      if (![...groups.keys()].some((k) => k.startsWith(`${t.storeId}|`)))
        groups.set(`${t.storeId}|${cur}`, []);
    }
    const needle = String(q?.q ?? '')
      .trim()
      .toLowerCase();
    const pending: any[] = await this.payments
      .find({ status: 'pending' })
      .select('storeId')
      .lean();
    const pendingByStore = new Map<string, number>();
    for (const p of pending)
      pendingByStore.set(p.storeId, (pendingByStore.get(p.storeId) ?? 0) + 1);
    const out = [...groups.entries()].map(([key, list]) => {
      const [storeId, currency] = key.split('|');
      const st = storeById.get(storeId);
      const t = termsById.get(storeId);
      const aging = agingSummary(list, now);
      const planned = r2(
        list
          .filter((s) => s.status === 'planned')
          .reduce((x, s) => x + Math.max(0, outstanding(s)), 0),
      );
      const limit =
        t?.creditLimit === null || t?.creditLimit === undefined
          ? null
          : Number(t.creditLimit);
      return {
        storeId,
        storeName: st?.name ?? null,
        managementType: st?.managementType ?? null,
        currency,
        defaultMethod: t?.defaultMethod ?? 'wallet',
        creditLimit: limit,
        termsDays: clampTerms(t?.termsDays ?? DEFAULT_TERMS_DAYS),
        outstanding: aging.total,
        planned,
        available: limit === null ? null : r2(limit - aging.total - planned),
        overdue: aging.overdue,
        overpaid: aging.overpaid,
        buckets: aging.buckets,
        oldestDue: aging.oldestDue,
        openCount: aging.openCount,
        pendingPayments: pendingByStore.get(storeId) ?? 0,
      };
    });
    return out
      .filter(
        (r) =>
          !needle ||
          String(r.storeName ?? '')
            .toLowerCase()
            .includes(needle),
      )
      .sort(
        (a, b) =>
          b.overdue - a.overdue ||
          b.outstanding - a.outstanding ||
          String(a.storeName).localeCompare(String(b.storeName)),
      );
  }

  /** Statement for one store: packages, payments and a running balance (what Edudeen owes, per currency). */
  async statement(actor: RiderActor, storeId: string) {
    this.needView(actor);
    if (!OID.test(storeId)) throw new BadRequestException('Invalid store.');
    const store: any = await this.db.repositories.storeModel
      .findById(storeId)
      .select('name baseCurrency managementType')
      .lean();
    if (!store) throw new NotFoundException('Store not found.');
    const [settlements, payments, terms]: [any[], any[], any] =
      await Promise.all([
        this.settlements
          .find({ storeId, status: { $ne: 'void' } })
          .sort({ createdAt: -1 })
          .limit(500)
          .lean(),
        this.payments
          .find({ storeId })
          .sort({ createdAt: -1 })
          .limit(500)
          .lean(),
        this.terms(storeId),
      ]);
    return {
      store: {
        id: storeId,
        name: store.name ?? null,
        baseCurrency: store.baseCurrency ?? null,
        managementType: store.managementType ?? null,
      },
      terms,
      aging: agingSummary(settlements, new Date()),
      settlements: settlements.map((s) => this.view(s)),
      payments: payments.map((p) => this.paymentView(p)),
      lines: this.statementLines(settlements, payments),
    };
  }

  /** Chronological lines: + goods collected (what is owed), − payments, + recoveries; running balance per currency. */
  statementLines(settlements: any[], payments: any[]) {
    const ev: {
      at: Date;
      currency: string;
      text: string;
      owed: number;
      paid: number;
    }[] = [];
    for (const s of settlements) {
      if (s.status === 'planned' || !s.pickedUpAt) continue;
      ev.push({
        at: new Date(s.pickedUpAt),
        currency: s.currency,
        text: `Order #${s.orderNumber ?? s.orderId} collected (${METHOD_LABEL[s.method as SettlementMethod]})`,
        owed: obligation(s),
        paid: 0,
      });
    }
    for (const p of payments) {
      if (p.status !== 'posted') continue;
      const signed = p.kind === 'recovery' ? -p.amount : p.amount;
      ev.push({
        at: new Date(p.approvedAt ?? p.createdAt),
        currency: p.currency,
        text: `${p.kind === 'recovery' ? 'Recovered' : 'Paid'} — ${p.method.replace(/_/g, ' ')}${p.reference ? ` (${p.reference})` : ''}`,
        owed: 0,
        paid: signed,
      });
    }
    ev.sort((a, b) => a.at.getTime() - b.at.getTime());
    const bal = new Map<string, number>();
    return ev.map((e) => {
      const b = r2((bal.get(e.currency) ?? 0) + e.owed - e.paid);
      bal.set(e.currency, b);
      return { ...e, balance: b };
    });
  }

  async pendingPayments(actor: RiderActor) {
    this.needView(actor);
    const rows: any[] = await this.payments
      .find({ status: 'pending' })
      .sort({ createdAt: 1 })
      .limit(200)
      .lean();
    const stores: any[] = rows.length
      ? await this.db.repositories.storeModel
          .find({
            _id: {
              $in: [...new Set(rows.map((r) => r.storeId))].filter((id) =>
                OID.test(id),
              ),
            },
          })
          .select('name')
          .lean()
      : [];
    const names = new Map(stores.map((s) => [String(s._id), s.name]));
    return rows.map((p) => ({
      ...this.paymentView(p),
      storeName: names.get(p.storeId) ?? null,
    }));
  }

  /** The seller's own view (Earnings): packages paid outside the wallet and what Edudeen still owes them. */
  async sellerView(storeId: string) {
    const settlements: any[] = await this.settlements
      .find({ storeId, status: { $ne: 'void' } })
      .sort({ createdAt: -1 })
      .limit(200)
      .lean();
    const byCur = new Map<
      string,
      { owed: number; overdue: number; overpaid: number }
    >();
    const now = new Date();
    for (const s of settlements) {
      const a = agingSummary([s], now);
      const cur = byCur.get(s.currency) ?? { owed: 0, overdue: 0, overpaid: 0 };
      cur.owed = r2(cur.owed + a.total);
      cur.overdue = r2(cur.overdue + a.overdue);
      cur.overpaid = r2(cur.overpaid + a.overpaid);
      byCur.set(s.currency, cur);
    }
    const terms = await this.terms(storeId);
    return {
      terms: {
        defaultMethod: terms.defaultMethod,
        termsDays: terms.termsDays,
        creditLimit: terms.creditLimit,
      },
      totals: [...byCur.entries()].map(([currency, t]) => ({ currency, ...t })),
      settlements: settlements.map((s) => {
        const v = this.view(s);
        return {
          id: v.id,
          orderNumber: v.orderNumber,
          method: v.method,
          methodLabel: v.methodLabel,
          status: v.status,
          currency: v.currency,
          itemsTotal: v.itemsTotal,
          commission: v.commission,
          owed: v.owed,
          paidAmount: v.paidAmount,
          outstanding: v.outstanding,
          pickedUpAt: v.pickedUpAt,
          dueAt: v.dueAt,
          overdue: v.overdue,
        };
      }),
    };
  }

  private log(
    actor: RiderActor | { id: string },
    action: string,
    description: string,
    metadata?: Record<string, unknown>,
    job?: any,
  ) {
    const a = actor as RiderActor;
    void this.activity
      .log({
        storeId: job?.storeId ?? (metadata?.storeId as string) ?? 'platform',
        category: 'orders',
        action,
        description,
        actorId: actor.id,
        actorRole: 'admin',
        targetId: job?.orderId ?? null,
        targetType: job ? 'order' : 'store',
        ip: a.ip,
        userAgent: a.userAgent,
        metadata,
      })
      .catch(() => undefined);
  }
}
