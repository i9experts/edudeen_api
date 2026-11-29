/* eslint-disable prettier/prettier */
import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { DatabaseService } from '../../database/databaseservice';
import { BASE_CURRENCY, BOOKS_START, POSTING_ACCOUNTS as A } from '../accounting.constants';
import { parseDay } from '../accounting.util';
import { AccountingService } from '../accounting.service';
import { convertDraftLines, type PostingDraft } from '../posting/posting.rules';
import type { FxResolver, RunStats } from '../posting/posting.service';
import { AcctPostingState, AcctSourceMark, JournalEntry } from '../schemas/accounting.schemas';
import { postPlatformShipping, postPlatformShippingReversal, shippingSourceId, type ShipOrder, type ShipPackage } from './shipping.util';

const SOURCE = 'platform_shipping';
const REVERSAL = 'platform_shipping_reversal';
const BATCH = 500;
const MAX_PER_RUN = 20_000;
const OID = /^[a-f0-9]{24}$/i;

const ORDER_FIELDS = [
  'orderNumber', 'userId', 'currency', 'paymentType', 'updatedAt', 'isDelete',
  'sellerOrders._id', 'sellerOrders.storeId', 'sellerOrders.fulfillmentType', 'sellerOrders.fulfillmentMode', 'sellerOrders.codCollector',
  'sellerOrders.shippingFee', 'sellerOrders.status', 'sellerOrders.deliveredAt', 'sellerOrders.paidAt', 'sellerOrders.cancelledAt',
  'sellerOrders.settledViaConnect',
].join(' ');

/**
 * Shipping income when Edudeen ships (docs §13). Scans orders changed since the watermark for packages whose
 * buyer-paid shipping Edudeen keeps, books it when the package is delivered, and reverses it if the package is later
 * cancelled. One journal per package (source platform_shipping:<order>:<package>); the unique source index makes
 * re-runs and several instances harmless. Read-only on orders.
 */
@Injectable()
export class ShippingIncomeService {
  private readonly logger = new Logger(ShippingIncomeService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly ledger: AccountingService,
    @InjectModel(JournalEntry.name) private readonly journals: Model<JournalEntry>,
    @InjectModel(AcctSourceMark.name) private readonly marks: Model<AcctSourceMark>,
    @InjectModel(AcctPostingState.name) private readonly states: Model<AcctPostingState>,
  ) {}

  /** The order filter: packages where Edudeen may keep the shipping, changed since `since`. */
  private filter(since: Date): Record<string, unknown> {
    return {
      isDelete: { $ne: true },
      updatedAt: { $gte: since },
      $or: [
        { sellerOrders: { $elemMatch: { fulfillmentMode: 'platform', shippingFee: { $gt: 0 } } } },
        { paymentType: 'cash_on_delivery', sellerOrders: { $elemMatch: { codCollector: 'platform', shippingFee: { $gt: 0 } } } },
      ],
    };
  }

  async run(fx: FxResolver, stats: RunStats, from: Date | null) {
    const booksStart = parseDay(BOOKS_START)!;
    await this.retryErrors(fx, stats);
    const st = await this.states.findOne({ sourceType: SOURCE }).lean();
    const since = from ? (from < booksStart ? booksStart : from) : st?.watermark && st.watermark > booksStart ? st.watermark : booksStart;
    const model = this.db.repositories.orderModel;
    let cursor = since;
    let seen = 0;
    let lastIds = new Set<string>();
    for (;;) {
      const page: any[] = await model.find({ ...this.filter(booksStart), updatedAt: { $gte: cursor } }).select(ORDER_FIELDS).sort({ updatedAt: 1, _id: 1 }).limit(BATCH).lean();
      const fresh = page.filter((d) => !lastIds.has(String(d._id)));
      if (!fresh.length) break;
      await this.processOrders(fresh, fx, stats);
      seen += fresh.length;
      const lastAt: Date = page[page.length - 1].updatedAt;
      lastIds = new Set(page.filter((d) => String(d.updatedAt) === String(lastAt)).map((d) => String(d._id)));
      cursor = lastAt;
      // A backfill never moves the regular watermark backwards.
      const cur = await this.states.findOne({ sourceType: SOURCE }).lean();
      if (!(from && cur?.watermark && cur.watermark >= lastAt)) await this.states.updateOne({ sourceType: SOURCE }, { $set: { watermark: lastAt } }, { upsert: true });
      if (page.length < BATCH || seen >= MAX_PER_RUN) break;
    }
  }

  private async retryErrors(fx: FxResolver, stats: RunStats) {
    const errs = await this.marks.find({ sourceType: SOURCE, status: 'error', attempts: { $lt: 50 } }).limit(200).lean();
    const ids = [...new Set(errs.map((e) => e.sourceId.split(':')[0]))].filter((id) => OID.test(id));
    if (!ids.length) return;
    const orders: any[] = await this.db.repositories.orderModel.find({ _id: { $in: ids } }).select(ORDER_FIELDS).lean();
    await this.processOrders(orders, fx, stats);
  }

  private async processOrders(orders: any[], fx: FxResolver, stats: RunStats) {
    const booksStart = parseDay(BOOKS_START)!;
    const ids = orders.flatMap((o) => (o.sellerOrders ?? []).map((so: any) => shippingSourceId(String(o._id), String(so._id))));
    if (!ids.length) return;
    const existing: any[] = await this.journals
      .find({ 'source.type': { $in: [SOURCE, REVERSAL] }, 'source.id': { $in: ids } })
      .select('source lines.accountCode lines.credit lines.amountOriginal lines.currency')
      .lean();
    const booked = new Map<string, { amount: number; currency: string }>();
    const reversed = new Set<string>();
    for (const j of existing) {
      if (j.source.type === REVERSAL) { reversed.add(j.source.id); continue; }
      const inc = (j.lines ?? []).find((l: any) => l.accountCode === A.shippingIncome && Number(l.credit) > 0);
      booked.set(j.source.id, { amount: Number(inc?.amountOriginal ?? inc?.credit ?? 0), currency: String(inc?.currency ?? BASE_CURRENCY) });
    }
    const names = await this.userNames(orders.map((o) => o.userId));
    for (const o of orders) {
      const order: ShipOrder = { _id: String(o._id), orderNumber: o.orderNumber ?? null, userId: o.userId ? String(o.userId) : null, currency: o.currency, paymentType: o.paymentType, updatedAt: o.updatedAt };
      for (const raw of o.sellerOrders ?? []) {
        const so: ShipPackage = { ...raw, _id: String(raw._id), storeId: raw.storeId ? String(raw.storeId) : null };
        const sid = shippingSourceId(order._id, so._id);
        const customerName = order.userId ? names.get(order.userId) ?? null : null;
        try {
          if (booked.has(sid)) {
            if (so.status !== 'cancelled' || reversed.has(sid)) continue;
            const res = postPlatformShippingReversal(order, so, booked.get(sid)!, { customerName });
            if ('post' in res) { await this.save(REVERSAL, sid, res.post, fx); stats.posted++; }
            continue;
          }
          const res = postPlatformShipping(order, so, { customerName });
          if ('skip' in res) continue; // not eligible / not delivered yet: looked at again when the order next changes
          if (res.post.date < booksStart) { stats.skipped++; continue; } // belongs to the opening balances
          await this.save(SOURCE, sid, res.post, fx);
          await this.marks.deleteOne({ sourceType: SOURCE, sourceId: sid, status: 'error' });
          stats.posted++;
        } catch (err: any) {
          stats.errors++;
          await this.marks.updateOne(
            { sourceType: SOURCE, sourceId: sid },
            { $set: { status: 'error', reason: String(err?.message ?? err).slice(0, 300), sourceDate: so.deliveredAt ?? null }, $inc: { attempts: 1 } },
            { upsert: true },
          );
        }
      }
    }
  }

  private async save(type: typeof SOURCE | typeof REVERSAL, id: string, draft: PostingDraft, fx: FxResolver) {
    const { fxRate, flag } = await fx.rate(draft.currency, draft.date);
    await this.ledger.postJournal({
      date: draft.date, memo: draft.memo, lines: convertDraftLines(draft, fxRate, BASE_CURRENCY), kind: 'auto', preparedBy: 'system', approvedBy: 'system',
      source: { type, id, ref: draft.ref }, flags: flag ? [flag] : [],
    });
  }

  private async userNames(ids: unknown[]): Promise<Map<string, string | null>> {
    const valid = [...new Set(ids.filter(Boolean).map(String))].filter((id) => OID.test(id));
    if (!valid.length) return new Map();
    const users: any[] = await this.db.repositories.userModel.find({ _id: { $in: valid } }).select('name email').lean();
    return new Map(users.map((u) => [String(u._id), u.name || u.email || null]));
  }
}
