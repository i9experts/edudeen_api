/**
 * Dispatch Phase 3 — paying the SELLER for packages Edudeen picks up: pure rules (no I/O), tested in
 * pickup-settlement.spec.ts. See docs/accounting-posting-rules.md section 15.
 *
 * Per package the team chooses how the seller is paid for the goods (their share = sale minus commission):
 *  - wallet        : today's behaviour — the share is credited to the seller's Edudeen wallet and paid by payouts.
 *  - credit        : Edudeen takes the goods now and pays the seller later (credit limit, terms, aging).
 *  - cash          : the rider pays the seller in cash at pickup (rider cash wallet).
 *  - bank_transfer : paid by bank transfer (reference recorded).
 *  - online        : paid online, e.g. JazzCash / Easypaisa / Raast (reference recorded).
 *
 * Every method except `wallet` settles the package OUTSIDE the seller's wallet: one settlement row per package
 * holds what Edudeen owes for it (obligation) and what was paid (payments). The package's wallet credit is
 * neutralised exactly once (FinanceService.offsetPickupSettlement) so it can never be paid a second time by a payout.
 */

export const SETTLEMENT_METHODS = [
  'wallet',
  'credit',
  'cash',
  'bank_transfer',
  'online',
] as const;
export type SettlementMethod = (typeof SETTLEMENT_METHODS)[number];

/** How a payment to the seller was made. cash_rider = by the rider at pickup (rider cash wallet). */
export const PICKUP_PAYMENT_METHODS = [
  'cash_rider',
  'cash',
  'bank_transfer',
  'online',
  'wallet_deduction',
] as const;
export type PickupPaymentMethod = (typeof PICKUP_PAYMENT_METHODS)[number];

/** at_pickup: pays one package; credit_payment: "Pay seller" spread oldest-first; recovery: money back from the seller. */
export const PICKUP_PAYMENT_KINDS = [
  'at_pickup',
  'credit_payment',
  'recovery',
] as const;
export type PickupPaymentKind = (typeof PICKUP_PAYMENT_KINDS)[number];

export const SETTLEMENT_STATUSES = [
  'planned', // chosen at assignment, parcel not collected yet
  'open', // collected; Edudeen still owes part of the share
  'paid', // settled
  'overpaid', // the seller was paid more than is owed (e.g. order cancelled before the sale was credited)
  'void', // cancelled before pickup with nothing paid, or switched back to the wallet
] as const;
export type SettlementStatus = (typeof SETTLEMENT_STATUSES)[number];

export const DEFAULT_TERMS_DAYS = 15;
export const MAX_TERMS_DAYS = 180;
const EPS = 0.005;

export const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;

export const METHOD_LABEL: Record<SettlementMethod, string> = {
  wallet: 'Seller wallet (payouts)',
  credit: 'On credit',
  cash: 'Cash by rider',
  bank_transfer: 'Bank transfer',
  online: 'Online payment',
};

/** Seller-facing ledger text for the row that takes the package out of the wallet. */
export function offsetDescription(
  method: SettlementMethod,
  orderNumber: string | null | undefined,
): string {
  const order = orderNumber ? `Order #${orderNumber}` : 'Order';
  return method === 'credit'
    ? `${order} — on Edudeen credit: paid to you directly (not through your wallet)`
    : `${order} — paid at pickup (${METHOD_LABEL[method].toLowerCase()}), not through your wallet`;
}

/** Why a method cannot be used for this pickup, or null. Cash is handed over by an Edudeen rider only. */
export function methodProblem(
  method: string,
  pickupMethod: string | null | undefined,
): string | null {
  if (!(SETTLEMENT_METHODS as readonly string[]).includes(method))
    return 'Choose how the seller is paid: wallet, credit, cash by rider, bank transfer or online.';
  if (method === 'cash' && pickupMethod !== 'rider')
    return 'Cash at pickup needs an Edudeen rider. Choose credit, bank transfer or online for a courier pickup.';
  return null;
}

export interface SettlementLike {
  method: SettlementMethod;
  status: SettlementStatus;
  share: number; // estimate at assignment (settlement currency)
  finalShare?: number | null; // the seller's actual net once the sale was credited (or 0 if cancelled before)
  paidAmount?: number | null;
  pickedUpAt?: Date | string | null;
  dueAt?: Date | string | null;
  currency?: string | null;
}

/** What Edudeen owes for the package: the actual net once known, the estimate until then. */
export const obligation = (s: SettlementLike) =>
  r2(s.finalShare ?? s.share ?? 0);

/** Still to pay (negative = the seller was overpaid). */
export const outstanding = (s: SettlementLike) =>
  r2(obligation(s) - (Number(s.paidAmount) || 0));

/** Status from the amounts (void/planned are set explicitly and kept). */
export function settlementStatus(s: SettlementLike): SettlementStatus {
  if (s.status === 'void') return 'void';
  if (s.status === 'planned') return 'planned';
  const o = outstanding(s);
  if (o > EPS) return 'open';
  if (o < -EPS) return 'overpaid';
  return 'paid';
}

/** Due date: credit = pickup + terms; every other method is due at pickup. */
export function dueDate(
  method: SettlementMethod,
  pickedUpAt: Date,
  termsDays: number,
): Date {
  const days = method === 'credit' ? clampTerms(termsDays) : 0;
  return new Date(pickedUpAt.getTime() + days * 86_400_000);
}

export const clampTerms = (n: unknown) => {
  const v = Math.round(Number(n));
  return Number.isFinite(v) && v >= 0
    ? Math.min(v, MAX_TERMS_DAYS)
    : DEFAULT_TERMS_DAYS;
};

/**
 * Credit limit check for a new credit pickup. `limit` null = no limit set (allowed, shown as a warning).
 * `outstanding` = what Edudeen already owes this seller (same currency) for open and planned settlements.
 */
export function creditCheck(input: {
  limit: number | null | undefined;
  outstanding: number;
  amount: number;
}): {
  ok: boolean;
  limit: number | null;
  outstanding: number;
  available: number | null;
  overBy: number;
} {
  const out = r2(Math.max(0, input.outstanding));
  const amount = r2(Math.max(0, input.amount));
  if (
    input.limit === null ||
    input.limit === undefined ||
    !Number.isFinite(Number(input.limit))
  )
    return {
      ok: true,
      limit: null,
      outstanding: out,
      available: null,
      overBy: 0,
    };
  const limit = r2(Number(input.limit));
  const available = r2(limit - out);
  const overBy = r2(out + amount - limit);
  return {
    ok: overBy <= EPS,
    limit,
    outstanding: out,
    available,
    overBy: Math.max(0, overBy),
  };
}

export const AGING_BUCKETS = ['0-7', '8-15', '16-30', '30+'] as const;
export type AgingBucket = (typeof AGING_BUCKETS)[number];

/** Days since pickup → bucket. */
export function agingBucket(pickedUpAt: Date | string, now: Date): AgingBucket {
  const days = Math.floor(
    (now.getTime() - new Date(pickedUpAt).getTime()) / 86_400_000,
  );
  if (days <= 7) return '0-7';
  if (days <= 15) return '8-15';
  if (days <= 30) return '16-30';
  return '30+';
}

/** Outstanding (positive only) per aging bucket, overdue total and the oldest due date. */
export function agingSummary(rows: SettlementLike[], now: Date) {
  const buckets: Record<AgingBucket, number> = {
    '0-7': 0,
    '8-15': 0,
    '16-30': 0,
    '30+': 0,
  };
  let total = 0;
  let overdue = 0;
  let overpaid = 0;
  let oldestDue: Date | null = null;
  let openCount = 0;
  for (const s of rows) {
    const status = settlementStatus(s);
    if (status === 'overpaid') overpaid = r2(overpaid - outstanding(s));
    if (status !== 'open' || !s.pickedUpAt) continue;
    const o = outstanding(s);
    openCount += 1;
    total = r2(total + o);
    buckets[agingBucket(s.pickedUpAt, now)] = r2(
      buckets[agingBucket(s.pickedUpAt, now)] + o,
    );
    if (s.dueAt) {
      const due = new Date(s.dueAt);
      if (due.getTime() < now.getTime()) overdue = r2(overdue + o);
      if (!oldestDue || due < oldestDue) oldestDue = due;
    }
  }
  return { total, overdue, overpaid, buckets, oldestDue, openCount };
}

export interface AllocTarget {
  id: string;
  outstanding: number;
  dueAt?: Date | string | null;
  pickedUpAt?: Date | string | null;
}

/** "Pay seller": spread `amount` over open settlements, oldest due first. Throws if it exceeds what is owed. */
export function allocateFifo(
  targets: AllocTarget[],
  amount: number,
): { id: string; amount: number }[] {
  let left = r2(amount);
  if (!(left > 0)) throw new Error('Enter an amount above 0.');
  const owed = r2(targets.reduce((s, t) => s + Math.max(0, t.outstanding), 0));
  if (left - owed > EPS)
    throw new Error(`That is more than Edudeen owes this seller (${owed}).`);
  const order = [...targets]
    .filter((t) => t.outstanding > EPS)
    .sort(
      (a, b) =>
        new Date(a.dueAt ?? a.pickedUpAt ?? 0).getTime() -
          new Date(b.dueAt ?? b.pickedUpAt ?? 0).getTime() ||
        a.id.localeCompare(b.id),
    );
  const out: { id: string; amount: number }[] = [];
  for (const t of order) {
    if (left <= EPS) break;
    const take = r2(Math.min(left, t.outstanding));
    out.push({ id: t.id, amount: take });
    left = r2(left - take);
  }
  return out;
}

/** Staff payments over the auto-approve amount wait for a second person; the owner posts directly. */
export function needsApproval(input: {
  isOwner: boolean;
  amount: number;
  autoApproveUpTo: number | null | undefined;
  method: PickupPaymentMethod;
}): boolean {
  if (input.isOwner) return false;
  if (input.method === 'cash_rider') return false; // the rider's wallet entry is the record; handovers are approved
  const limit = Number(input.autoApproveUpTo) || 0;
  return r2(input.amount) > limit;
}

export interface PaymentLineCtx {
  fxRate: number;
  baseCurrency: string;
  store: { id: string; name?: string | null };
  account: string; // bank / cash-in-hand account that paid (or received) the money
}

/**
 * Journal for a payment made outside the rider wallet (cash by rider posts through the rider wallet instead):
 *  - payment  : Dr Seller payables (2000) / Cr bank or cash account
 *  - recovery : Dr bank or cash account / Cr Seller payables (money the seller returned)
 * A wallet_deduction recovery moves nothing in the books (the wallet is already part of Seller payables).
 */
export function pickupPaymentLines(
  p: {
    amount: number;
    currency?: string | null;
    kind: PickupPaymentKind;
    method: PickupPaymentMethod;
  },
  ctx: PaymentLineCtx,
) {
  if (p.method === 'wallet_deduction' || p.method === 'cash_rider') return [];
  const cur = String(p.currency || ctx.baseCurrency).toUpperCase();
  const original = r2(Math.abs(Number(p.amount) || 0));
  const base = r2(original * (ctx.fxRate || 1));
  const fx = {
    currency: cur,
    amountOriginal: original,
    fxRate: ctx.fxRate || 1,
  };
  const seller = {
    type: 'seller' as const,
    id: ctx.store.id,
    name: ctx.store.name ?? null,
  };
  const recovery = p.kind === 'recovery';
  return [
    {
      accountCode: recovery ? ctx.account : '2000',
      debit: base,
      ...(recovery ? {} : { party: seller, storeId: ctx.store.id }),
      description: recovery
        ? 'Money returned by the seller'
        : 'Paid to the seller for goods picked up',
      ...fx,
    },
    {
      accountCode: recovery ? '2000' : ctx.account,
      credit: base,
      ...(recovery ? { party: seller, storeId: ctx.store.id } : {}),
      description: recovery
        ? 'Seller paid back an overpayment'
        : 'Seller payment',
      ...fx,
    },
  ];
}

/** Default account that pays a method (bank-type methods: Bank — main; office cash: Cash in hand). */
export const defaultAccountFor = (method: PickupPaymentMethod) =>
  method === 'cash' ? '1000' : '1010';
