/* eslint-disable prettier/prettier */
import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { ActivityLogService } from '../../activity-log/activity-log.service';
import { DatabaseService } from '../../database/databaseservice';
import { BASE_CURRENCY, BOOKS_START, POSTING_ACCOUNTS as A } from '../accounting.constants';
import { parseDay, round2 } from '../accounting.util';
import { AccountingService, type AcctActor } from '../accounting.service';
import type { ReportTable } from '../export.util';
import { normalizeTracking, readStatement } from '../cod/cod.util';
import { FxResolver } from '../posting/posting.service';
import { JournalEntry } from '../schemas/accounting.schemas';
import { COD_COURIERS, CodRemittance, CourierInvoice, CourierInvoiceItem, type CodCourier } from '../schemas/settlement.schemas';
import {
  courierOf, detectInvoiceColumns, extractInvoiceLines, invoiceJournalLines, invoicePaymentLines, invoiceTotals, matchInvoiceLines, platformShippingSkip,
  shippingPnl, type InvoiceLineInput, type InvoiceMapping, type InvoiceParcel, type ShippedPackageRow,
} from './shipping.util';

const MAX_LINES = 5000;
const OID = /^[a-f0-9]{24}$/i;

export interface InvoiceInput {
  courier?: string;
  invoiceRef?: string | null;
  invoiceDate?: string;
  dueDate?: string | null;
  otherCharges?: number;
  otherChargesAccount?: string | null;
  invoiceTotal?: number;
  notes?: string | null;
}
export interface InvoiceLineEdits { upsertLines?: { trackingNumber: string; charge: number }[]; removeTrackings?: string[] }

/**
 * Courier invoices for prepaid parcels Edudeen booked (docs §13): import (CSV/XLSX) or type the parcels, match them to
 * our shipments, prepare → approve to post the expense, then record → approve the payment. Plus the shipping P&L
 * report (shipping Edudeen keeps vs what couriers charged).
 */
@Injectable()
export class CourierInvoiceService {
  private readonly logger = new Logger(CourierInvoiceService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly ledger: AccountingService,
    private readonly activity: ActivityLogService,
    @InjectModel(CourierInvoice.name) private readonly invoices: Model<CourierInvoice>,
    @InjectModel(CourierInvoiceItem.name) private readonly items: Model<CourierInvoiceItem>,
    @InjectModel(CodRemittance.name) private readonly remittances: Model<CodRemittance>,
    @InjectModel(JournalEntry.name) private readonly journals: Model<JournalEntry>,
  ) {}

  private canPrepare(a: AcctActor) { return a.isOwner || !!a.permissions?.has('accounting.prepare') || !!a.permissions?.has('accounting.approve'); }
  private canApprove(a: AcctActor) { return a.isOwner || !!a.permissions?.has('accounting.approve'); }

  // ── Reading an invoice file ────────────────────────────────────────────────
  preview(file: Buffer, courier: string, override?: Partial<InvoiceMapping> | null) {
    let rows: string[][];
    try { rows = readStatement(file); } catch (e: any) { throw new BadRequestException(e?.message ?? 'Could not read the file.'); }
    if (!rows.length) throw new BadRequestException('The file is empty.');
    const { headerRow, headers, mapping } = detectInvoiceColumns(rows, courier, override);
    let lines: InvoiceLineInput[] = [];
    if (mapping) {
      try { lines = extractInvoiceLines(rows, headerRow, headers, mapping); } catch (e: any) { throw new BadRequestException(e?.message); }
    }
    if (lines.length > MAX_LINES) throw new BadRequestException(`An invoice can have at most ${MAX_LINES} parcels. Split the file.`);
    return { headers, headerRow, mapping, sample: rows.slice(headerRow + 1, headerRow + 6), lines };
  }

  // ── CRUD ───────────────────────────────────────────────────────────────────
  async list(q: { status?: string; courier?: string; paymentStatus?: string; page?: number; limit?: number }) {
    const filter: Record<string, unknown> = {};
    if (q.status) filter.status = q.status;
    if (q.courier) filter.courier = q.courier;
    if (q.paymentStatus) filter.paymentStatus = q.paymentStatus;
    const limit = Math.min(Math.max(Number(q.limit) || 30, 1), 100);
    const page = Math.max(Number(q.page) || 1, 1);
    const [items, total] = await Promise.all([
      this.invoices.find(filter).select('-lines').sort({ invoiceDate: -1, createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      this.invoices.countDocuments(filter),
    ]);
    const counts = await this.invoices.aggregate<{ _id: string; n: number }>([{ $match: filter }, { $unwind: '$lines' }, { $group: { _id: { $concat: [{ $toString: '$_id' }, ':', '$lines.status'] }, n: { $sum: 1 } } }]);
    const byInv = new Map<string, Record<string, number>>();
    for (const c of counts) { const [id, st] = c._id.split(':'); const m = byInv.get(id) ?? {}; m[st] = c.n; byInv.set(id, m); }
    return { items: items.map((r: any) => ({ ...r, lineCounts: byInv.get(String(r._id)) ?? {}, paid: paidTotal(r.payments), remaining: round2(Number(r.invoiceTotal) - paidTotal(r.payments)) })), total, page, limit };
  }

  async get(id: string) {
    const r: any = await this.invoices.findById(id).lean();
    if (!r) throw new NotFoundException('Courier invoice not found');
    const paid = paidTotal(r.payments);
    return { ...r, totals: invoiceTotals(r.lines, r.otherCharges, r.invoiceTotal), paid, remaining: round2(Number(r.invoiceTotal) - paid) };
  }

  async create(actor: AcctActor, dto: InvoiceInput & { file?: Buffer | null; fileName?: string | null; mapping?: Partial<InvoiceMapping> | null; lines?: InvoiceLineInput[] }) {
    if (!this.canPrepare(actor)) throw new ForbiddenException('You need accounting prepare rights.');
    const header = await this.cleanHeader(dto);
    let fromFile: InvoiceLineInput[] = [];
    let mapping: InvoiceMapping | null = null;
    if (dto.file?.length) {
      const p = this.preview(dto.file, header.courier, dto.mapping ?? null);
      if (!p.mapping) throw new BadRequestException('Could not find the tracking number and charge columns. Choose them and try again.');
      fromFile = p.lines;
      mapping = p.mapping;
    }
    const lines = await this.match([...fromFile, ...(dto.lines ?? [])], null);
    if (!lines.length) throw new BadRequestException('No parcels found. Upload the invoice or add parcels.');
    const doc: any = await this.invoices.create({
      ...header, courier: header.courier as CodCourier, lines, fileName: dto.fileName ?? null, mapping, status: 'draft', preparedBy: actor.id,
      parcelsTotal: invoiceTotals(lines, header.otherCharges, header.invoiceTotal).parcels,
    });
    void this.log(actor, 'courier_invoice_created', `Courier invoice ${header.courier.toUpperCase()} ${header.invoiceRef ?? ''} drafted (${lines.length} parcels)`, String(doc._id));
    return this.get(String(doc._id));
  }

  async update(actor: AcctActor, id: string, dto: InvoiceInput & InvoiceLineEdits) {
    if (!this.canPrepare(actor)) throw new ForbiddenException('You need accounting prepare rights.');
    const cur: any = await this.invoices.findById(id).lean();
    if (!cur) throw new NotFoundException('Courier invoice not found');
    if (cur.status !== 'draft') throw new ConflictException('Only a draft can be edited. Send it back to draft first.');
    const header = await this.cleanHeader({
      ...cur, invoiceDate: cur.invoiceDate?.toISOString?.().slice(0, 10), dueDate: cur.dueDate ? cur.dueDate.toISOString().slice(0, 10) : null, ...dto,
    });
    const remove = new Set((dto.removeTrackings ?? []).map(normalizeTracking));
    const upsert = new Map((dto.upsertLines ?? []).map((l) => [normalizeTracking(l.trackingNumber), l]));
    const kept = (cur.lines as InvoiceLineInput[]).filter((l) => !remove.has(normalizeTracking(l.trackingNumber)) && !upsert.has(normalizeTracking(l.trackingNumber)));
    const lines = await this.match([...kept, ...[...upsert.values()].map((l) => ({ trackingNumber: l.trackingNumber, charge: l.charge }))], id);
    await this.invoices.updateOne({ _id: id, status: 'draft' }, { $set: { ...header, lines, parcelsTotal: invoiceTotals(lines, header.otherCharges, header.invoiceTotal).parcels } });
    return this.get(id);
  }

  async submit(actor: AcctActor, id: string) {
    if (!this.canPrepare(actor)) throw new ForbiddenException('You need accounting prepare rights.');
    const cur = await this.get(id);
    if (cur.status !== 'draft') throw new ConflictException('Only a draft can be submitted.');
    if (!cur.lines.length) throw new BadRequestException('Add at least one parcel.');
    if (!(cur.invoiceTotal > 0)) throw new BadRequestException('Enter the invoice total.');
    const res = await this.invoices.updateOne({ _id: id, status: 'draft' }, { $set: { status: 'submitted', submittedBy: actor.id, submittedAt: new Date(), rejectReason: null } });
    if (!res.modifiedCount) throw new ConflictException('It changed meanwhile; reload.');
    void this.log(actor, 'courier_invoice_submitted', 'Courier invoice submitted for approval', id);
    return this.get(id);
  }

  async reject(actor: AcctActor, id: string, reason?: string | null) {
    if (!this.canApprove(actor)) throw new ForbiddenException('Only an accounting approver can reject.');
    const res = await this.invoices.updateOne({ _id: id, status: 'submitted' }, { $set: { status: 'draft', rejectReason: (reason ?? '').slice(0, 300) || null } });
    if (!res.modifiedCount) throw new ConflictException('Only a submitted invoice can be sent back.');
    void this.log(actor, 'courier_invoice_rejected', `Courier invoice sent back${reason ? `: ${reason}` : ''}`, id);
    return this.get(id);
  }

  async voidDraft(actor: AcctActor, id: string) {
    if (!this.canPrepare(actor)) throw new ForbiddenException('You need accounting prepare rights.');
    const res = await this.invoices.updateOne({ _id: id, status: 'draft' }, { $set: { status: 'void' } });
    if (!res.modifiedCount) throw new ConflictException('Only a draft can be discarded.');
    return this.get(id);
  }

  /** Approve: re-match, claim every known parcel (unique per tracking number), post the expense / payable journal. */
  async approve(actor: AcctActor, id: string) {
    if (!this.canApprove(actor)) throw new ForbiddenException('Only an accounting approver can approve.');
    const cur: any = await this.invoices.findById(id).lean();
    if (!cur) throw new NotFoundException('Courier invoice not found');
    if (cur.status !== 'submitted') throw new ConflictException('Only a submitted invoice can be approved.');
    if (!actor.isOwner && (cur.preparedBy === actor.id || cur.submittedBy === actor.id)) throw new ForbiddenException('Someone other than the preparer must approve it.');
    if (await this.ledger.isClosed(new Date(cur.invoiceDate).toISOString().slice(0, 7))) throw new BadRequestException('That month is closed. Change the date or reopen the month.');
    const lines = await this.match(cur.lines, id);
    const dups = lines.filter((l) => l.status === 'duplicate');
    if (dups.length) {
      await this.invoices.updateOne({ _id: id }, { $set: { lines } });
      throw new ConflictException(`${dups.length} parcel(s) are duplicates (already charged or listed twice). Send it back and remove them.`);
    }
    const claim = lines.filter((l) => l.status === 'matched').map((l) => ({
      trackingNumber: l.trackingNumber, invoiceId: id, orderId: l.orderId, sellerOrderId: l.sellerOrderId, courier: cur.courier, charge: l.charge, invoiceDate: cur.invoiceDate,
    }));
    try {
      if (claim.length) await this.items.insertMany(claim, { ordered: true });
    } catch (e: any) {
      await this.items.deleteMany({ invoiceId: id });
      if (e?.code === 11000) throw new ConflictException('A parcel was charged on another invoice a moment ago. Reload and check the duplicates.');
      throw e;
    }
    try {
      const { entry } = await this.ledger.postJournal({
        date: new Date(cur.invoiceDate), memo: `${String(cur.courier).toUpperCase()} invoice${cur.invoiceRef ? ` ${cur.invoiceRef}` : ''} (${lines.length} parcels)`,
        lines: invoiceJournalLines({ ...cur, lines }).map((l) => ({ ...l, currency: BASE_CURRENCY })), kind: 'auto', preparedBy: cur.preparedBy, approvedBy: actor.id,
        source: { type: 'courier_invoice', id, ref: cur.invoiceRef ?? null },
      });
      await this.invoices.updateOne({ _id: id }, { $set: { status: 'approved', approvedBy: actor.id, approvedAt: new Date(), lines, journalIds: [String(entry._id)] } });
    } catch (e) {
      await this.items.deleteMany({ invoiceId: id });
      throw e;
    }
    void this.log(actor, 'courier_invoice_approved', 'Courier invoice approved and posted', id);
    return this.get(id);
  }

  // ── Paying an approved invoice (record → approve) ───────────────────────────
  async recordPayment(actor: AcctActor, id: string, dto: { date?: string; amount?: number; bankAccount?: string; reference?: string | null }) {
    if (!this.canPrepare(actor)) throw new ForbiddenException('You need accounting prepare rights.');
    const cur = await this.get(id);
    if (cur.status !== 'approved') throw new ConflictException('Approve the invoice before paying it.');
    if (cur.paymentStatus === 'pending') throw new ConflictException('A payment is already waiting for approval.');
    if (!(cur.remaining > 0)) throw new ConflictException('This invoice is already paid.');
    const date = parseDay(String(dto.date ?? ''));
    if (!date) throw new BadRequestException('Enter the payment date.');
    if (date < parseDay(BOOKS_START)!) throw new BadRequestException(`The books start on ${BOOKS_START}.`);
    const amount = round2(Number(dto.amount ?? cur.remaining));
    if (!(amount > 0) || amount > cur.remaining + 0.005) throw new BadRequestException(`The amount must be between 0 and ${cur.remaining}.`);
    const acc = (await this.ledger.accountMap()).get(String(dto.bankAccount ?? ''));
    if (!acc || !acc.isActive || !['bank', 'cash'].includes(acc.subtype)) throw new BadRequestException('Choose the bank or cash account it was paid from.');
    const pendingPayment = { date, amount, bankAccount: acc.code, reference: dto.reference ? String(dto.reference).slice(0, 80) : null, preparedBy: actor.id };
    const res = await this.invoices.updateOne({ _id: id, paymentStatus: { $ne: 'pending' } }, { $set: { paymentStatus: 'pending', pendingPayment } });
    if (!res.modifiedCount) throw new ConflictException('It changed meanwhile; reload.');
    void this.log(actor, 'courier_invoice_payment_recorded', `Payment of PKR ${amount} recorded for approval`, id);
    return this.get(id);
  }

  async approvePayment(actor: AcctActor, id: string) {
    if (!this.canApprove(actor)) throw new ForbiddenException('Only an accounting approver can approve payments.');
    const cur: any = await this.invoices.findById(id).lean();
    if (!cur) throw new NotFoundException('Courier invoice not found');
    const p = cur.pendingPayment;
    if (cur.paymentStatus !== 'pending' || !p) throw new ConflictException('No payment is waiting for approval.');
    if (!actor.isOwner && p.preparedBy === actor.id) throw new ForbiddenException('Someone other than the person who recorded the payment must approve it.');
    if (await this.ledger.isClosed(new Date(p.date).toISOString().slice(0, 7))) throw new BadRequestException('That month is closed. Change the date or reopen the month.');
    const n = (cur.payments ?? []).length + 1;
    const { entry } = await this.ledger.postJournal({
      date: new Date(p.date), memo: `${String(cur.courier).toUpperCase()} invoice${cur.invoiceRef ? ` ${cur.invoiceRef}` : ''} paid${p.reference ? ` (${p.reference})` : ''}`,
      lines: invoicePaymentLines(cur, p.amount, p.bankAccount).map((l) => ({ ...l, currency: BASE_CURRENCY })), kind: 'auto', preparedBy: p.preparedBy, approvedBy: actor.id,
      source: { type: 'courier_invoice_payment', id: `${id}:${n}`, ref: cur.invoiceRef ?? null },
    });
    const paid = round2(paidTotal(cur.payments) + Number(p.amount));
    await this.invoices.updateOne(
      { _id: id, paymentStatus: 'pending' },
      { $push: { payments: p, journalIds: String(entry._id) }, $set: { pendingPayment: null, paymentStatus: paid >= Number(cur.invoiceTotal) - 0.005 ? 'paid' : 'unpaid' } },
    );
    void this.log(actor, 'courier_invoice_payment_approved', `Payment of PKR ${p.amount} approved and posted`, id);
    return this.get(id);
  }

  async rejectPayment(actor: AcctActor, id: string) {
    if (!this.canApprove(actor)) throw new ForbiddenException('Only an accounting approver can reject payments.');
    const res = await this.invoices.updateOne({ _id: id, paymentStatus: 'pending' }, { $set: { paymentStatus: 'unpaid', pendingPayment: null } });
    if (!res.modifiedCount) throw new ConflictException('No payment is waiting for approval.');
    void this.log(actor, 'courier_invoice_payment_rejected', 'Recorded payment sent back', id);
    return this.get(id);
  }

  // ── Helpers ────────────────────────────────────────────────────────────────
  private async cleanHeader(dto: any) {
    const courier = String(dto.courier ?? '').toLowerCase();
    if (!(COD_COURIERS as readonly string[]).includes(courier)) throw new BadRequestException(`Courier must be one of: ${COD_COURIERS.join(', ')}`);
    const date = parseDay(String(dto.invoiceDate ?? ''));
    if (!date) throw new BadRequestException('Enter the invoice date.');
    if (date < parseDay(BOOKS_START)!) throw new BadRequestException(`The books start on ${BOOKS_START}; earlier invoices belong in the opening balances.`);
    const due = dto.dueDate ? parseDay(String(dto.dueDate)) : null;
    if (dto.dueDate && !due) throw new BadRequestException('The due date is not a valid date.');
    const otherAcc = String(dto.otherChargesAccount || A.courierExpense);
    if (!(await this.ledger.accountMap()).get(otherAcc)?.isActive) throw new BadRequestException('Choose a valid account for other charges.');
    const otherCharges = round2(Math.max(0, Number(dto.otherCharges) || 0));
    const invoiceTotal = round2(Number(dto.invoiceTotal) || 0);
    if (invoiceTotal < 0) throw new BadRequestException('The invoice total cannot be negative.');
    return {
      courier, invoiceRef: dto.invoiceRef ? String(dto.invoiceRef).trim().slice(0, 80) : null, invoiceDate: date, dueDate: due,
      otherCharges, otherChargesAccount: otherAcc, invoiceTotal, notes: dto.notes ? String(dto.notes).slice(0, 500) : null,
    };
  }

  private async match(raw: InvoiceLineInput[], selfId: string | null) {
    if (raw.length > MAX_LINES) throw new BadRequestException(`An invoice can have at most ${MAX_LINES} parcels.`);
    const lines = raw.map((l) => ({ trackingNumber: normalizeTracking(l.trackingNumber), charge: round2(Number(l.charge) || 0) })).filter((l) => l.trackingNumber);
    const trackings = [...new Set(lines.map((l) => l.trackingNumber))];
    const [parcels, claimed] = await Promise.all([this.parcels(trackings), this.items.find({ trackingNumber: { $in: trackings } }).select('trackingNumber invoiceId').lean()]);
    const invoiced = new Map(claimed.map((c: any) => [String(c.trackingNumber), String(c.invoiceId)]));
    return matchInvoiceLines(lines, parcels, invoiced, selfId);
  }

  /** Our shipments for these tracking numbers. */
  async parcels(trackings: string[]): Promise<Map<string, InvoiceParcel>> {
    const out = new Map<string, InvoiceParcel>();
    if (!trackings.length) return out;
    const orders: any[] = await this.db.repositories.orderModel.find({
      isDelete: { $ne: true },
      $or: [{ 'sellerOrders.shipment.trackingNumber': { $in: trackings } }, { 'sellerOrders.tracking.trackingNumber': { $in: trackings } }],
    }).select('orderNumber paymentType sellerOrders._id sellerOrders.storeId sellerOrders.fulfillmentType sellerOrders.fulfillmentMode sellerOrders.codCollector sellerOrders.shippingFee sellerOrders.settledViaConnect sellerOrders.shipment sellerOrders.tracking').lean();
    const want = new Set(trackings);
    for (const o of orders) {
      for (const so of o.sellerOrders ?? []) {
        const t = normalizeTracking(so.shipment?.trackingNumber || so.tracking?.trackingNumber);
        if (!t || !want.has(t)) continue;
        const skip = platformShippingSkip({ _id: String(o._id), paymentType: o.paymentType }, { ...so, _id: String(so._id), shippingFee: 1 });
        out.set(t, { orderId: String(o._id), orderNumber: o.orderNumber ?? null, sellerOrderId: String(so._id), storeId: so.storeId ? String(so.storeId) : null, platformShipping: skip === null });
      }
    }
    return out;
  }

  // ── Shipping P&L ───────────────────────────────────────────────────────────
  /**
   * Packages Edudeen shipped (platform fulfilment, or its COD courier) delivered in the range: the shipping it kept
   * (booked journal amount in PKR; 0 on free shipping) against the courier cost recorded for the parcel (approved
   * courier invoices + approved COD statement charges).
   */
  async pnl(q: { from?: string; to?: string; courier?: string } = {}, now = new Date()) {
    const booksStart = parseDay(BOOKS_START)!;
    const from = parseDay(q.from ?? '') ?? booksStart;
    const toDay = parseDay(q.to ?? '');
    const to = toDay ? new Date(toDay.getTime() + 86_399_999) : now;
    const r = this.db.repositories;
    const orders: any[] = await r.orderModel.find({
      isDelete: { $ne: true },
      $or: [
        { 'sellerOrders.fulfillmentMode': 'platform' },
        { paymentType: 'cash_on_delivery', 'sellerOrders.codCollector': 'platform' },
      ],
      sellerOrders: { $elemMatch: { status: { $in: ['delivered', 'completed'] }, $or: [{ deliveredAt: { $gte: from, $lte: to } }, { deliveredAt: null, updatedAt: { $gte: from } }] } },
    }).select('orderNumber paymentType currency createdAt updatedAt sellerOrders._id sellerOrders.storeId sellerOrders.status sellerOrders.fulfillmentType sellerOrders.fulfillmentMode sellerOrders.codCollector sellerOrders.shippingFee sellerOrders.settledViaConnect sellerOrders.deliveredAt sellerOrders.shipment sellerOrders.tracking').lean();
    const pkgs: { o: any; so: any; tracking: string | null; deliveredAt: Date; courier: string }[] = [];
    for (const o of orders) {
      for (const so of o.sellerOrders ?? []) {
        if (!['delivered', 'completed'].includes(so.status) || so.fulfillmentType === 'digital' || so.settledViaConnect) continue;
        const platform = so.fulfillmentMode === 'platform' || (o.paymentType === 'cash_on_delivery' && (so.codCollector ?? so.fulfillmentMode) === 'platform');
        if (!platform) continue;
        const deliveredAt = new Date(so.deliveredAt ?? o.updatedAt);
        if (deliveredAt < from || deliveredAt > to) continue;
        const courier = courierOf(so);
        if (q.courier && q.courier !== courier) continue;
        pkgs.push({ o, so, tracking: normalizeTracking(so.shipment?.trackingNumber || so.tracking?.trackingNumber) || null, deliveredAt, courier });
      }
    }
    const sourceIds = pkgs.map((p) => `${p.o._id}:${p.so._id}`);
    const trackings = pkgs.map((p) => p.tracking).filter((t): t is string => !!t);
    const [journals, invItems, remLines] = await Promise.all([
      sourceIds.length
        ? this.journals.find({ 'source.type': 'platform_shipping', 'source.id': { $in: sourceIds }, status: 'posted' }).select('source lines.accountCode lines.credit').lean()
        : [],
      trackings.length ? this.items.find({ trackingNumber: { $in: trackings } }).select('trackingNumber charge').lean() : [],
      trackings.length
        ? this.remittances.aggregate<{ _id: string; charges: number }>([
          { $match: { status: 'approved', 'lines.trackingNumber': { $in: trackings } } },
          { $unwind: '$lines' },
          { $match: { 'lines.trackingNumber': { $in: trackings }, 'lines.status': { $ne: 'duplicate' } } },
          { $group: { _id: '$lines.trackingNumber', charges: { $sum: '$lines.charges' } } },
        ])
        : [],
    ]);
    const income = new Map<string, number>();
    for (const j of journals as any[]) income.set(j.source.id, round2((j.lines ?? []).filter((l: any) => l.accountCode === A.shippingIncome).reduce((s: number, l: any) => s + Number(l.credit || 0), 0)));
    const cost = new Map<string, number>();
    for (const it of invItems as any[]) cost.set(String(it.trackingNumber), round2((cost.get(String(it.trackingNumber)) ?? 0) + Number(it.charge || 0)));
    for (const rl of remLines) if (Number(rl.charges) > 0) cost.set(String(rl._id), round2((cost.get(String(rl._id)) ?? 0) + Number(rl.charges)));
    // Income not booked yet (the posting run hasn't reached it): estimate at the order's rate so the report is complete.
    const fx = new FxResolver(this.db);
    const storeIds = [...new Set(pkgs.map((p) => String(p.so.storeId)).filter((id) => OID.test(id)))];
    const stores: any[] = storeIds.length ? await r.storeModel.find({ _id: { $in: storeIds } }).select('name').lean() : [];
    const storeName = new Map(stores.map((s) => [String(s._id), s.name ?? null]));
    const rows: ShippedPackageRow[] = [];
    for (const p of pkgs) {
      const sid = `${p.o._id}:${p.so._id}`;
      let inc = income.get(sid);
      if (inc == null) {
        const fee = Number(p.so.shippingFee) || 0;
        const cur = String(p.o.currency || BASE_CURRENCY).toUpperCase();
        inc = fee;
        if (fee > 0 && cur !== BASE_CURRENCY) { try { inc = round2(fee * (await fx.rate(cur, p.deliveredAt)).fxRate); } catch { /* keep order currency */ } }
      }
      rows.push({
        orderId: String(p.o._id), orderNumber: p.o.orderNumber ?? null, sellerOrderId: String(p.so._id), storeId: p.so.storeId ? String(p.so.storeId) : null,
        storeName: storeName.get(String(p.so.storeId)) ?? null, courier: p.courier, trackingNumber: p.tracking, deliveredAt: p.deliveredAt, income: round2(inc),
        cost: p.tracking && cost.has(p.tracking) ? cost.get(p.tracking)! : null,
      });
    }
    return { from, to, currency: BASE_CURRENCY, ...shippingPnl(rows, now) };
  }

  async pnlTable(q: { from?: string; to?: string; courier?: string }): Promise<ReportTable> {
    const d = await this.pnl(q);
    return {
      title: 'Shipping P&L (parcels Edudeen ships)',
      subtitle: `${d.from.toISOString().slice(0, 10)} to ${d.to.toISOString().slice(0, 10)} · ${d.totals.parcels} parcels · ${d.totals.uncosted} without a courier cost yet`,
      columns: [
        { key: 'month', label: 'Month' }, { key: 'courier', label: 'Courier' }, { key: 'parcels', label: 'Parcels', align: 'right' },
        { key: 'income', label: 'Shipping income (PKR)', align: 'right' }, { key: 'cost', label: 'Courier cost (PKR)', align: 'right' },
        { key: 'margin', label: 'Margin on costed parcels (PKR)', align: 'right' }, { key: 'uncosted', label: 'No cost yet', align: 'right' },
      ],
      rows: [
        ...d.byMonth.map((g) => ({ ...g, courier: g.courier.toUpperCase() })),
        { month: 'Total', parcels: d.totals.parcels, income: d.totals.income, cost: d.totals.cost, margin: d.totals.margin, uncosted: d.totals.uncosted, _bold: 1 },
      ],
    };
  }

  private async log(actor: AcctActor, action: string, description: string, id: string) {
    try {
      await this.activity.log({ category: 'accounting', action, description, actorId: actor.id, actorRole: 'admin', targetId: id, targetType: 'courier_invoice', ip: actor.ip, userAgent: actor.userAgent });
    } catch (e: any) { this.logger.warn(`activity log failed: ${e?.message}`); }
  }
}

function paidTotal(payments: { amount: number }[] | null | undefined): number {
  return round2((payments ?? []).reduce((s, p) => s + (Number(p.amount) || 0), 0));
}
