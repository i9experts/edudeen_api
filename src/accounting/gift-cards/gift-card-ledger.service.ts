/* eslint-disable prettier/prettier */
import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { DatabaseService } from '../../database/databaseservice';
import { BASE_CURRENCY, BOOKS_START, POSTING_ACCOUNTS as A } from '../accounting.constants';
import { parseDay, round2 } from '../accounting.util';
import type { ReportTable } from '../export.util';
import { maskGiftCardCode } from '../posting/posting.rules';
import { JournalEntry } from '../schemas/accounting.schemas';
import { ageBucket, giftCardAging, giftCardMismatches, reconcileGiftCards, valuePerPoint, type CardRow } from './gift-card-ledger.util';

const CARD_LIST_LIMIT = 500;
const OID = /^[a-f0-9]{24}$/i;

/**
 * Gift card and loyalty liability reports (Accounting > Reports). Gift cards bought by buyers are a real liability
 * (Edudeen holds the money, account 2410) and are reconciled card-by-card against the books; loyalty points are the
 * stores' own discounts and are shown for information only.
 */
@Injectable()
export class GiftCardLedgerService {
  constructor(
    private readonly db: DatabaseService,
    @InjectModel(JournalEntry.name) private readonly journals: Model<JournalEntry>,
  ) {}

  /** Signed (credit-positive) original-currency totals of posted lines on `account`, excluding opening balances. */
  private async ledgerByCurrency(account: string): Promise<{ byCurrency: Map<string, number>; pkr: number; openingPkr: number }> {
    const rows = await this.journals.aggregate<{ _id: { cur: string; opening: boolean }; original: number; pkr: number }>([
      { $match: { status: 'posted', 'lines.accountCode': account } },
      { $unwind: '$lines' },
      { $match: { 'lines.accountCode': account } },
      {
        $group: {
          _id: { cur: { $ifNull: ['$lines.currency', BASE_CURRENCY] }, opening: { $eq: ['$source.type', 'opening_balance'] } },
          original: { $sum: { $multiply: [{ $ifNull: ['$lines.amountOriginal', { $add: ['$lines.debit', '$lines.credit'] }] }, { $cond: [{ $gt: ['$lines.credit', 0] }, 1, -1] }] } },
          pkr: { $sum: { $subtract: ['$lines.credit', '$lines.debit'] } },
        },
      },
    ]);
    const byCurrency = new Map<string, number>();
    let pkr = 0;
    let openingPkr = 0;
    for (const r of rows) {
      pkr += r.pkr;
      if (r._id.opening) { openingPkr += r.pkr; continue; }
      const cur = String(r._id.cur).toUpperCase();
      byCurrency.set(cur, round2((byCurrency.get(cur) ?? 0) + r.original));
    }
    return { byCurrency, pkr: round2(pkr), openingPkr: round2(openingPkr) };
  }

  private async cardRows() {
    const r = this.db.repositories;
    const booksStart = parseDay(BOOKS_START)!;
    const cards: any[] = await r.giftCardModel
      .find({ issuedBy: 'purchase', isDelete: { $ne: true } })
      .select('storeId code currency initialValue balance status purchaserUserId recipientName expiresAt createdAt')
      .lean();
    const broken = new Set(
      ((await this.journals.find({ 'source.type': 'gift_card_breakage', status: 'posted' }).select('source.id').lean()) as any[]).map((j) => String(j.source.id)),
    );
    const before = cards.filter((c) => new Date(c.createdAt) < booksStart).map((c) => String(c._id));
    const moves = new Map<string, number>();
    if (before.length) {
      const agg = await r.giftCardTransactionModel.aggregate<{ _id: string; amount: number }>([
        { $match: { giftCardId: { $in: before }, type: { $in: ['redeem', 'refund'] }, createdAt: { $gte: booksStart } } },
        { $group: { _id: '$giftCardId', amount: { $sum: '$amount' } } },
      ]);
      for (const m of agg) moves.set(String(m._id), round2(m.amount));
    }
    const rows: (CardRow & { raw: any })[] = cards.map((c) => ({
      id: String(c._id), currency: c.currency, balance: Number(c.balance) || 0, createdAt: c.createdAt,
      broken: broken.has(String(c._id)),
      movesSinceStart: moves.get(String(c._id)) ?? 0, raw: c,
    }));
    return { rows, booksStart };
  }

  async giftCards(now = new Date()) {
    const r = this.db.repositories;
    const { rows, booksStart } = await this.cardRows();
    const [liab, owed, manual] = await Promise.all([
      this.ledgerByCurrency(A.giftCardLiability),
      this.journals.aggregate<{ _id: string | null; name: string | null; pkr: number }>([
        { $match: { status: 'posted', 'lines.accountCode': A.giftCardOwedSellers } },
        { $unwind: '$lines' },
        { $match: { 'lines.accountCode': A.giftCardOwedSellers } },
        { $group: { _id: '$lines.party.id', name: { $last: '$lines.party.name' }, pkr: { $sum: { $subtract: ['$lines.credit', '$lines.debit'] } } } },
      ]),
      r.giftCardModel.aggregate<{ _id: string; balance: number; cards: number }>([
        { $match: { issuedBy: 'manual', isDelete: { $ne: true }, status: 'active', balance: { $gt: 0 } } },
        { $group: { _id: '$currency', balance: { $sum: '$balance' }, cards: { $sum: 1 } } },
      ]),
    ]);
    const reconciliation = reconcileGiftCards(rows, liab.byCurrency, booksStart);
    const aging = giftCardAging(rows, now);

    const open = rows.filter((c) => !c.broken && c.balance > 0).sort((a, b) => b.balance - a.balance);
    const storeIds = [...new Set(open.slice(0, CARD_LIST_LIMIT).map((c) => String(c.raw.storeId)).filter((id) => OID.test(id)))];
    const userIds = [...new Set(open.slice(0, CARD_LIST_LIMIT).map((c) => c.raw.purchaserUserId).filter((id: unknown) => typeof id === 'string' && OID.test(id)))];
    const [stores, users] = await Promise.all([
      storeIds.length ? r.storeModel.find({ _id: { $in: storeIds } }).select('name').lean() : [],
      userIds.length ? r.userModel.find({ _id: { $in: userIds } }).select('name email').lean() : [],
    ]);
    const storeName = new Map((stores as any[]).map((s) => [String(s._id), s.name ?? null]));
    const userName = new Map((users as any[]).map((u) => [String(u._id), u.name || u.email || null]));
    const items = open.slice(0, CARD_LIST_LIMIT).map((c) => ({
      id: c.id, code: maskGiftCardCode(c.raw.code), store: storeName.get(String(c.raw.storeId)) ?? String(c.raw.storeId),
      holder: (c.raw.purchaserUserId && userName.get(String(c.raw.purchaserUserId))) || c.raw.recipientName || null,
      currency: c.currency, initialValue: Number(c.raw.initialValue) || 0, balance: round2(c.balance), status: c.raw.status,
      purchasedAt: c.createdAt, expiresAt: c.raw.expiresAt ?? null, age: ageBucket(c.createdAt, now),
      beforeBooks: new Date(c.createdAt) < booksStart,
    }));

    return {
      asOf: now, booksStart: BOOKS_START,
      ledgerPkr: liab.pkr, openingEnteredPkr: liab.openingPkr,
      reconciliation, mismatches: giftCardMismatches(reconciliation), aging,
      owedToSellers: owed
        .map((o) => ({ storeId: o._id, name: o.name, pkr: round2(o.pkr) }))
        .filter((o) => Math.abs(o.pkr) > 0.004)
        .sort((a, b) => b.pkr - a.pkr),
      storeIssued: manual.map((m) => ({ currency: m._id, balance: round2(m.balance), cards: m.cards })),
      items, totalOpenCards: open.length, truncated: open.length > CARD_LIST_LIMIT,
    };
  }

  /** Gift card value spent at stores and not yet credited to the sellers (account 2420, PKR, credit-positive).
   *  Credited redemptions bring it back to zero; what is left is the Gift card settlements backlog. */
  async owedToSellersPkr(): Promise<number> {
    return (await this.ledgerByCurrency(A.giftCardOwedSellers)).pkr;
  }

  /** Per-currency books-vs-cards differences only (dashboard alert). */
  async giftCardMismatches() {
    const { rows, booksStart } = await this.cardRows();
    if (!rows.length) return [];
    const liab = await this.ledgerByCurrency(A.giftCardLiability);
    return giftCardMismatches(reconcileGiftCards(rows, liab.byCurrency, booksStart));
  }

  /** Points and reward vouchers outstanding per store (store-funded: information only, not in the books). */
  async loyalty(now = new Date()) {
    const r = this.db.repositories;
    const [members, rewards, vouchers] = await Promise.all([
      r.loyaltyMemberModel.aggregate<{ _id: string; members: number; points: number }>([
        { $match: { pointsBalance: { $gt: 0 } } },
        { $group: { _id: '$storeId', members: { $sum: 1 }, points: { $sum: '$pointsBalance' } } },
      ]),
      r.rewardModel.find({ isDelete: { $ne: true } }).select('storeId type pointsCost discountValue isActive').lean(),
      r.rewardVoucherModel.aggregate<{ _id: { storeId: string; type: string }; count: number; value: number }>([
        { $match: { status: 'active', isDelete: { $ne: true }, expiresAt: { $gt: now } } },
        { $group: { _id: { storeId: '$storeId', type: '$type' }, count: { $sum: 1 }, value: { $sum: { $ifNull: ['$discountValue', 0] } } } },
      ]),
    ]);
    const storeIds = [...new Set([...members.map((m) => String(m._id)), ...vouchers.map((v) => String(v._id.storeId))])].filter((id) => OID.test(id));
    const stores: any[] = storeIds.length ? await r.storeModel.find({ _id: { $in: storeIds } }).select('name baseCurrency').lean() : [];
    const storeById = new Map(stores.map((s) => [String(s._id), s]));
    const rewardsByStore = new Map<string, any[]>();
    for (const rw of rewards as any[]) {
      const k = String(rw.storeId);
      rewardsByStore.set(k, [...(rewardsByStore.get(k) ?? []), rw]);
    }
    const items = storeIds.map((sid) => {
      const m = members.find((x) => String(x._id) === sid);
      const vpp = valuePerPoint(rewardsByStore.get(sid) ?? []);
      const fixed = vouchers.find((v) => String(v._id.storeId) === sid && v._id.type === 'fixed_discount');
      const free = vouchers.find((v) => String(v._id.storeId) === sid && v._id.type === 'free_product');
      const points = m?.points ?? 0;
      return {
        storeId: sid, store: storeById.get(sid)?.name ?? sid, currency: storeById.get(sid)?.baseCurrency ?? 'USD',
        members: m?.members ?? 0, points, valuePerPoint: vpp, estimatedValue: vpp == null ? null : round2(points * vpp),
        activeVouchers: (fixed?.count ?? 0) + (free?.count ?? 0), voucherValue: round2(fixed?.value ?? 0), freeProductVouchers: free?.count ?? 0,
      };
    }).sort((a, b) => b.points - a.points);
    const totals = new Map<string, { estimatedValue: number; voucherValue: number }>();
    for (const i of items) {
      const t = totals.get(i.currency) ?? { estimatedValue: 0, voucherValue: 0 };
      t.estimatedValue = round2(t.estimatedValue + (i.estimatedValue ?? 0));
      t.voucherValue = round2(t.voucherValue + i.voucherValue);
      totals.set(i.currency, t);
    }
    return {
      asOf: now, funding: 'store' as const,
      note: 'Loyalty points and reward vouchers are each store\'s own discounts: no money passes through Edudeen, so they are not on Edudeen\'s balance sheet. Values are estimates from each store\'s best active reward.',
      items, totals: [...totals.entries()].map(([currency, t]) => ({ currency, ...t })),
    };
  }

  // ── Export tables ───────────────────────────────────────────────────────────
  async table(name: 'gift-cards' | 'loyalty'): Promise<ReportTable> {
    const d = (x: Date | string | null) => (x ? new Date(x).toISOString().slice(0, 10) : '');
    const R = (key: string, label: string, width?: number) => ({ key, label, align: 'right' as const, width });
    const L = (key: string, label: string, width?: number) => ({ key, label, align: 'left' as const, width });
    if (name === 'loyalty') {
      const l = await this.loyalty();
      return {
        title: 'Loyalty points (store-funded)', subtitle: `As of ${d(l.asOf)} · information only, not in Edudeen's books`,
        columns: [L('store', 'Store', 30), L('currency', 'Cur.', 6), R('members', 'Members'), R('points', 'Points'), R('valuePerPoint', 'Value / point'), R('estimatedValue', 'Est. value'), R('activeVouchers', 'Active vouchers'), R('voucherValue', 'Voucher value')],
        rows: [...l.items.map((i) => ({ ...i })), ...l.totals.map((t) => ({ store: `Total ${t.currency}`, currency: t.currency, estimatedValue: t.estimatedValue, voucherValue: t.voucherValue, _bold: 1 }))],
      };
    }
    const g = await this.giftCards();
    return {
      title: 'Gift card liability', subtitle: `As of ${d(g.asOf)} · books (2410) PKR ${g.ledgerPkr.toFixed(2)} · cards bought by buyers; codes masked`,
      columns: [L('item', 'Item', 22), L('store', 'Store', 24), L('holder', 'Holder', 22), L('currency', 'Cur.', 6), L('purchased', 'Bought', 10), L('expires', 'Expires', 10), R('initial', 'Initial value'), R('balance', 'Balance / amount'), L('age', 'Age (days)', 10)],
      rows: [
        { item: 'Reconciliation', _bold: 1 },
        ...g.reconciliation.flatMap((x) => [
          { item: 'Cards outstanding', currency: x.currency, balance: x.outstanding },
          { item: 'Books should hold', currency: x.currency, balance: x.expected },
          { item: 'Books hold (2410)', currency: x.currency, balance: x.ledger },
          { item: 'Difference', currency: x.currency, balance: x.difference, _bold: 1 },
          ...(x.suggestedOpening ? [{ item: 'Opening balance (cards bought before the books)', currency: x.currency, balance: x.suggestedOpening }] : []),
        ]),
        { item: 'Owed to sellers (2420, PKR)', _bold: 1 },
        ...g.owedToSellers.map((o) => ({ item: 'Seller', store: o.name ?? o.storeId ?? '', currency: BASE_CURRENCY, balance: o.pkr })),
        { item: 'Unspent cards', _bold: 1 },
        ...g.items.map((c) => ({ item: c.code, store: c.store, holder: c.holder ?? '', currency: c.currency, purchased: d(c.purchasedAt), expires: d(c.expiresAt), initial: c.initialValue, balance: c.balance, age: c.age })),
      ],
    };
  }
}
