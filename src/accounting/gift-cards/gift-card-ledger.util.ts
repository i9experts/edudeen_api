/* eslint-disable prettier/prettier */
/**
 * Pure math for the gift card and loyalty liability reports (docs/accounting-posting-rules.md section 12).
 *
 * Gift cards: the books (account 2410, everything except the opening balance) should equal, per card currency, the sum over every
 * BOUGHT card of (balance now − balance on the day the books started):
 *  - a card bought after the books started: issue − spent + restored [− breakage] = its balance now (0 once its
 *    breakage is booked);
 *  - a card bought before: only its movements since then are booked, so balance now − balance at the start. Its
 *    balance at the start belongs in the opening balances (shown separately as "suggested opening balance").
 * Loyalty points are store-funded (a points reward is the store's own discount), so they are reported for
 * information only and are never on Edudeen's balance sheet.
 */
import { round2 } from '../accounting.util';

export interface CardRow {
  id: string;
  currency: string;
  balance: number;
  createdAt: Date;
  /** Breakage already booked for this card (its balance is written off in the books). */
  broken: boolean;
  /** Sum of balance movements since the books started (redeem negative, restore positive), for cards bought before. */
  movesSinceStart: number;
}

export interface CurrencyRecon {
  currency: string;
  /** What the cards say Edudeen still owes holders (bought cards, breakage not yet booked). */
  outstanding: number;
  /** What account 2410 should hold (excluding the opening balance). */
  expected: number;
  /** What account 2410 holds, excluding the opening balance (credit-positive, original currency). */
  ledger: number;
  difference: number;
  /** Balance of cards bought before the books started, as at that day: the opening balance finance should enter. */
  suggestedOpening: number;
  cards: number;
}

const r2 = round2;

/** Per-currency reconciliation of the gift card sub-ledger (cards) against account 2410. */
export function reconcileGiftCards(cards: CardRow[], ledgerByCurrency: Map<string, number>, booksStart: Date): CurrencyRecon[] {
  const by = new Map<string, CurrencyRecon>();
  const row = (c: string) => {
    let x = by.get(c);
    if (!x) { x = { currency: c, outstanding: 0, expected: 0, ledger: 0, difference: 0, suggestedOpening: 0, cards: 0 }; by.set(c, x); }
    return x;
  };
  for (const c of cards) {
    const cur = (c.currency || 'USD').toUpperCase();
    const x = row(cur);
    const now = c.broken ? 0 : r2(c.balance);
    const before = new Date(c.createdAt) < booksStart;
    const atStart = before ? r2(c.balance - c.movesSinceStart) : 0;
    x.outstanding = r2(x.outstanding + now);
    x.expected = r2(x.expected + now - (before ? atStart : 0));
    if (before) x.suggestedOpening = r2(x.suggestedOpening + Math.max(0, atStart));
    if (now > 0) x.cards++;
  }
  for (const [cur, amt] of ledgerByCurrency) row(cur.toUpperCase()).ledger = r2(amt);
  for (const x of by.values()) x.difference = r2(x.ledger - x.expected);
  return [...by.values()].sort((a, b) => a.currency.localeCompare(b.currency));
}

export const AGE_BUCKETS = ['0-90', '91-180', '181-365', '365+'] as const;
export type AgeBucket = (typeof AGE_BUCKETS)[number];

/** Age of an unspent card by purchase date. */
export function ageBucket(createdAt: Date, now: Date): AgeBucket {
  const days = Math.floor((now.getTime() - new Date(createdAt).getTime()) / 86_400_000);
  if (days <= 90) return '0-90';
  if (days <= 180) return '91-180';
  if (days <= 365) return '181-365';
  return '365+';
}

/** Outstanding balance per currency and age bucket. */
export function giftCardAging(cards: { currency: string; balance: number; createdAt: Date; broken: boolean }[], now: Date) {
  const out = new Map<string, Record<AgeBucket, number> & { total: number }>();
  for (const c of cards) {
    if (c.broken || !(c.balance > 0)) continue;
    const cur = (c.currency || 'USD').toUpperCase();
    const row = out.get(cur) ?? { '0-90': 0, '91-180': 0, '181-365': 0, '365+': 0, total: 0 };
    const b = ageBucket(c.createdAt, now);
    row[b] = r2(row[b] + c.balance);
    row.total = r2(row.total + c.balance);
    out.set(cur, row);
  }
  return [...out.entries()].map(([currency, v]) => ({ currency, ...v })).sort((a, b) => a.currency.localeCompare(b.currency));
}

/** Differences worth an alert: any currency where the books and the cards disagree by more than a paisa/cent. */
export const giftCardMismatches = (rows: CurrencyRecon[]) =>
  rows.filter((r) => Math.abs(r.difference) > 0.01).map((r) => ({ currency: r.currency, difference: r.difference }));

// ── Loyalty ───────────────────────────────────────────────────────────────────
/**
 * Best value of one point at a store: the most generous ACTIVE fixed-discount reward (discountValue / pointsCost).
 * Points have no fixed cash value in Edudeen, so this is an estimate of what members could take as discounts.
 */
export function valuePerPoint(rewards: { type: string; pointsCost: number; discountValue: number | null; isActive: boolean }[]): number | null {
  let best: number | null = null;
  for (const r of rewards) {
    if (!r.isActive || r.type !== 'fixed_discount' || !(r.pointsCost > 0) || !(Number(r.discountValue) > 0)) continue;
    const v = Number(r.discountValue) / r.pointsCost;
    if (best == null || v > best) best = v;
  }
  return best == null ? null : Math.round(best * 10_000) / 10_000;
}
