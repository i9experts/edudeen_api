/* eslint-disable prettier/prettier */
/**
 * Pure planning helpers for scripts/purge-sales.ts (no database access, no imports, so the script can load this file
 * with `node --experimental-strip-types`). Unit-tested in purge-sales.plan.spec.ts.
 */

/** Collections the purge deletes outright (every document). */
export const DELETE_ALL_COLLECTIONS = [
  'orders', 'checkouts', 'paymenttransactions', 'manualpaymentproofs', 'refundrequests', 'sale_credit_jobs',
  'payouts', 'taxreports', 'acct_cod_remittances', 'acct_cod_items', 'acct_courier_invoices', 'acct_courier_invoice_items',
  // Dispatch (seller alerts, pickups, rider deliveries) and the rider cash wallet are all order activity.
  'dispatch_jobs', 'rider_wallet_entries',
  // Paying sellers at pickup (per-package settlements and their payments). Per-store terms (pickup_credit_terms) stay.
  'pickup_settlements', 'pickup_settlement_payments',
] as const;

/** Collections the purge deletes some documents from, or updates in place. */
export const PARTIAL_COLLECTIONS = [
  'transactions', 'sellerbalances', 'giftcards', 'giftcardtransactions', 'loyaltytransactions', 'loyaltymembers',
  'rewardvouchers', 'ratings', 'notifications', 'productvariants', 'products', 'stores', 'coupons', 'campaigns',
  'acct_journal_entries', 'acct_source_marks', 'acct_posting_state', 'acct_stripe_btx',
] as const;

/** Never touched. The plan test fails if any of these appears in the two lists above. */
export const KEEP_COLLECTIONS = [
  'users', 'sellers', 'admins', 'categories', 'platformplans', 'sellerplatformsubscriptions', 'platformplaninvoices',
  'platformaddonpurchases', 'premiumpayments', 'payroll_profiles', 'payroll_runs', 'payroll_claims', 'payroll_advances',
  'payroll_tax_years', 'statutory_payments', 'seller_kyc', 'academy_courses', 'academy_progress', 'social_posts',
  'home_cards', 'banners', 'conversations', 'messages', 'store_assignments', 'acct_accounts', 'acct_periods',
  'acct_fixed_assets', 'acct_vendors', 'payoutmethods', 'activitylogs', 'pickup_credit_terms',
] as const;

/** Journal sources that only ever come from sales: every journal of these types goes. */
export const SALE_SOURCES_ALL = [
  'payout_completed', 'platform_shipping', 'platform_shipping_reversal', 'cod_remittance', 'courier_invoice',
  'courier_invoice_payment', 'reclass_bank_transfer',
  'rider_cod', 'rider_seller_payment', 'rider_handover', 'rider_adjustment',
  'pickup_payment',
] as const;

/** Journal sources shared with kept records: only journals whose source id is a purged record go. */
export const SALE_SOURCES_BY_ID = ['seller_tx', 'gift_card_tx', 'gift_card_breakage', 'stripe_btx'] as const;

export interface TxLike { _id?: unknown; storeId?: string; type?: string; referenceType?: string | null; amount?: number; currency?: string; status?: string }

/** A seller-ledger row created by a sale, refund, gift card redemption or payout (everything else, e.g. plan fees and manual adjustments, is kept). */
export function isSaleTransaction(tx: TxLike): boolean {
  const ref = tx.referenceType ?? null;
  if (ref === 'order' || ref === 'gift_card' || ref === 'payout') return true;
  return tx.type === 'sale' || tx.type === 'refund' || tx.type === 'platform_subsidy' || tx.type === 'payout';
}

export interface JournalLike { _id?: unknown; source?: { type?: string; id?: string } | null; reversalOf?: string | null; total?: number }

/**
 * Journals to delete: every journal of a sale-only source, journals of a shared source whose id is a purged record,
 * any journal listed in `extraJournalIds` (e.g. the journal a purged Stripe row points at), and reversals of any
 * journal being deleted.
 */
export function journalsToDelete(journals: JournalLike[], purgedIds: Record<string, Set<string>>, extraJournalIds: Set<string> = new Set()): JournalLike[] {
  const all = new Set<string>(SALE_SOURCES_ALL);
  const byId = new Set<string>(SALE_SOURCES_BY_ID);
  const doomed = new Set<string>();
  const pick: JournalLike[] = [];
  for (const j of journals) {
    const t = j.source?.type ?? '';
    const id = String(j.source?.id ?? '');
    if (all.has(t) || (byId.has(t) && purgedIds[t]?.has(id)) || extraJournalIds.has(String(j._id))) { doomed.add(String(j._id)); pick.push(j); }
  }
  for (const j of journals) {
    if (j.reversalOf && doomed.has(String(j.reversalOf)) && !doomed.has(String(j._id))) { doomed.add(String(j._id)); pick.push(j); }
  }
  return pick;
}

export interface OrderItemLike { type?: string; variantId?: string | null; productId?: string | null; quantity?: number; status?: string; returnStatus?: string }
export interface OrderLike { sellerOrders?: { items?: OrderItemLike[] }[] }

/**
 * Units to put back on each variant, mirroring the order flows: checkout takes stock for physical items; cancelling an
 * item, refunding it, or approving its return already put it back, so those are skipped. Unlimited-stock variants are
 * filtered out by the update itself.
 */
export function stockToRestore(orders: OrderLike[]): { byVariant: Map<string, number>; byProduct: Map<string, number> } {
  const byVariant = new Map<string, number>();
  const byProduct = new Map<string, number>();
  for (const o of orders) {
    for (const so of o.sellerOrders ?? []) {
      for (const it of so.items ?? []) {
        if (it.type !== 'physical' || !it.variantId) continue;
        if (it.status === 'cancelled' || it.status === 'refunded' || it.returnStatus === 'approved') continue;
        const q = Math.max(0, Math.floor(Number(it.quantity) || 0));
        if (!q) continue;
        byVariant.set(String(it.variantId), (byVariant.get(String(it.variantId)) ?? 0) + q);
        if (it.productId) byProduct.set(String(it.productId), (byProduct.get(String(it.productId)) ?? 0) + q);
      }
    }
  }
  return { byVariant, byProduct };
}

export interface BalanceFigures { availableBalance: number; pendingBalance: number; totalRevenue: number; totalFees: number; totalRefunds: number; totalPayouts: number }
const r2 = (n: number) => Math.round(n * 100) / 100;

/** A seller balance rebuilt from the ledger rows that remain (amounts are signed: credits positive, debits negative). */
export function balanceFromTransactions(txs: TxLike[]): BalanceFigures {
  const b: BalanceFigures = { availableBalance: 0, pendingBalance: 0, totalRevenue: 0, totalFees: 0, totalRefunds: 0, totalPayouts: 0 };
  for (const t of txs) {
    if (t.status === 'failed') continue;
    const a = Number(t.amount) || 0;
    if (t.status === 'pending') b.pendingBalance += a; else b.availableBalance += a;
    if (t.type === 'sale') b.totalRevenue += a;
    else if (t.type === 'fee') b.totalFees += Math.abs(a);
    else if (t.type === 'refund') b.totalRefunds += Math.abs(a);
    else if (t.type === 'payout') b.totalPayouts += Math.abs(a);
  }
  return { availableBalance: r2(b.availableBalance), pendingBalance: r2(b.pendingBalance), totalRevenue: r2(b.totalRevenue), totalFees: r2(b.totalFees), totalRefunds: r2(b.totalRefunds), totalPayouts: r2(b.totalPayouts) };
}

/** Loyalty member figures from the point rows that remain. */
export function loyaltyFromTransactions(txs: { points?: number }[]): { pointsBalance: number; lifetimePoints: number } {
  let balance = 0; let lifetime = 0;
  for (const t of txs) { const p = Number(t.points) || 0; balance += p; if (p > 0) lifetime += p; }
  return { pointsBalance: Math.max(0, balance), lifetimePoints: lifetime };
}

/** Rating aggregates (product or store) from the ratings that remain. */
export function ratingAggregate(ratings: { rating?: number | null }[]): { count: number; sum: number; average: number } {
  const vals = ratings.map((x) => Number(x.rating)).filter((v) => v >= 1 && v <= 5);
  const sum = vals.reduce((s, v) => s + v, 0);
  return { count: vals.length, sum, average: vals.length ? Math.round((sum / vals.length) * 10) / 10 : 0 };
}
