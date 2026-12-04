/* eslint-disable prettier/prettier */
/**
 * Shipping income when Edudeen ships (and keeps the buyer's delivery charge), and courier invoices for the parcels
 * Edudeen booked. Pure functions; the services do the database work. See docs/accounting-posting-rules.md §13.
 */
import { POSTING_ACCOUNTS as A } from '../accounting.constants';
import { round2 } from '../accounting.util';
import { normalizeTracking, parseAmount } from '../cod/cod.util';
import { clearingAccountFor, type DraftLine, type RuleResult } from '../posting/posting.rules';

// ── Who keeps the buyer's shipping ────────────────────────────────────────────

export interface ShipOrder {
  _id: string;
  orderNumber?: string | null;
  userId?: string | null;
  currency?: string | null;
  paymentType?: string | null;
  updatedAt?: Date | null;
}
export interface ShipPackage {
  _id: string;
  storeId?: string | null;
  fulfillmentType?: string | null;
  fulfillmentMode?: string | null;
  codCollector?: string | null;
  shippingFee?: number | null;
  status?: string | null;
  deliveredAt?: Date | null;
  paidAt?: Date | null;
  cancelledAt?: Date | null;
  settledViaConnect?: boolean | null;
}

/**
 * Edudeen keeps a package's buyer-paid shipping when it ships the package itself ('platform' fulfilment), or when
 * its own courier delivered a cash-on-delivery package and kept the delivery charge (codCollector 'platform').
 * Mirrors FinanceService.shippingCreditFor, which credits the seller 0 shipping in exactly these cases.
 * Returns null when Edudeen keeps it, else the reason it doesn't.
 */
export function platformShippingSkip(order: ShipOrder, so: ShipPackage): string | null {
  if (so.fulfillmentType === 'digital') return 'digital package';
  if (!(Number(so.shippingFee) > 0)) return 'no shipping charged';
  if (order.paymentType === 'free') return 'free order';
  const platformShips = so.fulfillmentMode === 'platform';
  const platformCourierCod = order.paymentType === 'cash_on_delivery' && (so.codCollector ?? so.fulfillmentMode) === 'platform';
  if (!platformShips && !platformCourierCod) return 'seller ships and keeps the shipping';
  // Seller's own Stripe account (Connect): the shipping was part of Edudeen's application fee, which the Stripe sync
  // already books as commission. Rare (Connect direct charges are off by default).
  if (so.settledViaConnect) return 'paid through the seller\'s Stripe account (in the Connect fee)';
  return null;
}

/** When the shipping counts as earned: once the package is delivered (or completed). null = not yet. */
export function shippingRecognitionDate(order: ShipOrder, so: ShipPackage): Date | null {
  if (so.status !== 'delivered' && so.status !== 'completed') return null;
  const d = so.deliveredAt ?? so.paidAt ?? order.updatedAt ?? null;
  return d ? new Date(d) : null;
}

const customerOf = (order: ShipOrder, name?: string | null) =>
  order.userId ? { type: 'customer' as const, id: String(order.userId), name: name ?? null } : null;

/**
 * Buyer-paid shipping Edudeen keeps: Dr the order's payment rail (Stripe clearing, COD receivable, bank or gateway
 * clearing; the same account the sale went to) / Cr Shipping income 4300. The sale entry never included this amount
 * (shippingCredit is 0 for these packages), so nothing is counted twice.
 */
export function postPlatformShipping(order: ShipOrder, so: ShipPackage, ctx: { customerName?: string | null; storeName?: string | null } = {}): RuleResult {
  const skip = platformShippingSkip(order, so);
  if (skip) return { skip };
  const date = shippingRecognitionDate(order, so);
  if (!date) return { skip: 'not delivered yet' };
  const amt = round2(Number(so.shippingFee));
  const ref = order.orderNumber ? `Order #${order.orderNumber}` : `order ${order._id}`;
  const lines: DraftLine[] = [
    { accountCode: clearingAccountFor(order.paymentType), debit: amt, party: customerOf(order, ctx.customerName), storeId: so.storeId ?? null, description: 'Shipping paid by the buyer' },
    { accountCode: A.shippingIncome, credit: amt, storeId: so.storeId ?? null, description: `Delivery by Edudeen${ctx.storeName ? ` for ${ctx.storeName}` : ''}` },
  ];
  return { post: { date, currency: String(order.currency || 'USD').toUpperCase(), memo: `Shipping income · ${ref}`, ref, lines } };
}

/**
 * The package was cancelled after its shipping was booked: the shipping is refunded to the buyer with the rest of the
 * package (OrdersService cancellation refunds a fully cancelled package's shippingFee), so the income is reversed.
 * Returns are not reversed: a return refunds the items only, never the delivery charge.
 */
export function postPlatformShippingReversal(order: ShipOrder, so: ShipPackage, booked: { amount: number; currency: string }, ctx: { customerName?: string | null } = {}): RuleResult {
  if (so.status !== 'cancelled') return { skip: 'not cancelled' };
  const amt = round2(Number(booked.amount));
  if (!(amt > 0)) return { skip: 'nothing booked' };
  const ref = order.orderNumber ? `Order #${order.orderNumber}` : `order ${order._id}`;
  const date = new Date(so.cancelledAt ?? order.updatedAt ?? Date.now());
  return {
    post: {
      date, currency: booked.currency, memo: `Shipping income reversed (package cancelled) · ${ref}`, ref,
      lines: [
        { accountCode: A.shippingIncome, debit: amt, storeId: so.storeId ?? null, description: 'Shipping refunded with the cancelled package' },
        { accountCode: clearingAccountFor(order.paymentType), credit: amt, party: customerOf(order, ctx.customerName), storeId: so.storeId ?? null, description: 'Shipping refunded to the buyer' },
      ],
    },
  };
}

export const shippingSourceId = (orderId: string, sellerOrderId: string) => `${orderId}:${sellerOrderId}`;

// ── Courier invoices ──────────────────────────────────────────────────────────

export interface InvoiceMapping { tracking: string; charge: string }

const GENERIC_INVOICE = {
  tracking: ['tracking number', 'tracking no', 'tracking #', 'tracking', 'cn number', 'cn no', 'cn #', 'cn', 'consignment number', 'consignment no', 'booked packet cn', 'awb', 'awb number'],
  charge: ['total charges', 'net charges', 'total amount', 'net amount', 'delivery charges', 'shipping charges', 'shipment charges', 'freight', 'freight charges', 'courier charges', 'charges', 'amount'],
};
/** Courier-specific header names tried before the generic ones. Editable per upload in the UI. */
export const INVOICE_PRESETS: Record<string, { tracking: string[]; charge: string[] }> = {
  tcs: { tracking: ['cn #', 'cn no', 'consignment no', 'consignment number'], charge: ['total charges', 'net amount', 'delivery charges'] },
  leopards: { tracking: ['cn number', 'booked packet cn', 'cn #'], charge: ['shipment charges', 'total charges', 'delivery charges'] },
  postex: { tracking: ['tracking number', 'tracking no'], charge: ['transaction fee', 'delivery charges', 'total charges'] },
  other: { tracking: [], charge: [] },
};

const norm = (s: string) => String(s ?? '').toLowerCase().replace(/[_\s]+/g, ' ').replace(/[.:]/g, '').trim();

/** Finds the header row (within the first 15) and the tracking / charge columns. */
export function detectInvoiceColumns(rows: string[][], courier: string, override?: Partial<InvoiceMapping> | null): { headerRow: number; headers: string[]; mapping: InvoiceMapping | null } {
  const preset = INVOICE_PRESETS[courier] ?? INVOICE_PRESETS.other;
  const pick = (headers: string[], wanted: (string | null | undefined)[]) => {
    const h = headers.map(norm);
    for (const w of wanted) { if (!w) continue; const i = h.indexOf(norm(w)); if (i >= 0) return headers[i]; }
    return null;
  };
  for (let i = 0; i < Math.min(rows.length, 15); i++) {
    const headers = rows[i].map((c) => String(c ?? '').trim());
    const tracking = pick(headers, [override?.tracking, ...preset.tracking, ...GENERIC_INVOICE.tracking]);
    const charge = pick(headers, [override?.charge, ...preset.charge, ...GENERIC_INVOICE.charge]);
    if (tracking && charge && tracking !== charge) return { headerRow: i, headers, mapping: { tracking, charge } };
  }
  return { headerRow: 0, headers: (rows[0] ?? []).map((c) => String(c ?? '').trim()), mapping: null };
}

export interface InvoiceLineInput { trackingNumber: string; charge: number }

export function extractInvoiceLines(rows: string[][], headerRow: number, headers: string[], mapping: InvoiceMapping): InvoiceLineInput[] {
  const ti = headers.indexOf(mapping.tracking);
  const ci = headers.indexOf(mapping.charge);
  if (ti < 0 || ci < 0) throw new Error('The chosen columns are not in the file.');
  const out: InvoiceLineInput[] = [];
  for (const r of rows.slice(headerRow + 1)) {
    const trackingNumber = normalizeTracking(r[ti]);
    if (!trackingNumber || /^total/i.test(trackingNumber)) continue;
    out.push({ trackingNumber, charge: parseAmount(r[ci]) });
  }
  return out;
}

export interface InvoiceParcel {
  orderId: string; orderNumber: string | null; sellerOrderId: string; storeId: string | null;
  /** Edudeen keeps the buyer's shipping on this parcel (platform fulfilment or Edudeen's COD courier). */
  platformShipping: boolean;
}
export type InvoiceLineStatus = 'matched' | 'unknown' | 'duplicate';
export interface MatchedInvoiceLine extends InvoiceLineInput {
  orderId: string | null; orderNumber: string | null; sellerOrderId: string | null; storeId: string | null; platformShipping: boolean;
  status: InvoiceLineStatus; note: string | null; duplicateOf: string | null;
}

/** A tracking number can be charged once: on another approved invoice, or twice on this one, it is a duplicate. */
export function matchInvoiceLines(lines: InvoiceLineInput[], parcels: Map<string, InvoiceParcel>, invoiced: Map<string, string>, selfId?: string | null): MatchedInvoiceLine[] {
  const seen = new Set<string>();
  return lines.map((l) => {
    const p = parcels.get(l.trackingNumber) ?? null;
    const base: MatchedInvoiceLine = {
      ...l, orderId: p?.orderId ?? null, orderNumber: p?.orderNumber ?? null, sellerOrderId: p?.sellerOrderId ?? null, storeId: p?.storeId ?? null,
      platformShipping: !!p?.platformShipping, status: 'matched', note: null, duplicateOf: null,
    };
    const other = invoiced.get(l.trackingNumber);
    if (other && other !== selfId) return { ...base, status: 'duplicate', duplicateOf: other, note: 'Already charged on another approved invoice' };
    if (seen.has(l.trackingNumber)) return { ...base, status: 'duplicate', note: 'Listed twice on this invoice' };
    seen.add(l.trackingNumber);
    if (!p) return { ...base, status: 'unknown', note: 'No Edudeen shipment with this tracking number' };
    return base;
  });
}

export function invoiceTotals(lines: { charge: number; status: string }[], otherCharges: number, invoiceTotal: number) {
  const counted = lines.filter((l) => l.status !== 'duplicate');
  const parcels = round2(counted.reduce((s, l) => s + (Number(l.charge) || 0), 0));
  const expected = round2(parcels + (Number(otherCharges) || 0));
  return { parcels, otherCharges: round2(Number(otherCharges) || 0), expected, difference: round2((Number(invoiceTotal) || 0) - expected) };
}

/**
 * Courier invoice journal (PKR): Dr Courier & shipping expense per parcel (store tagged), unknown parcels to suspense,
 * other charges (fuel surcharge, sales tax on the invoice…) to their account / Cr Courier payables (courier as vendor)
 * for the invoice total. A gap between the invoice total and its lines goes to suspense.
 */
export function invoiceJournalLines(inv: {
  courier: string; invoiceRef?: string | null; invoiceTotal: number; otherCharges: number; otherChargesAccount?: string | null;
  lines: { trackingNumber: string; charge: number; status: string; storeId?: string | null; orderNumber?: string | null }[];
}): DraftLine[] {
  const t = invoiceTotals(inv.lines, inv.otherCharges, inv.invoiceTotal);
  const out: DraftLine[] = [];
  const courierParty = { type: 'vendor' as const, id: `courier:${inv.courier}`, name: inv.courier.toUpperCase() };
  for (const l of inv.lines) {
    if (l.status === 'duplicate' || !l.charge) continue;
    const debit = l.charge > 0;
    const amt = round2(Math.abs(l.charge));
    const line: DraftLine = l.status === 'unknown'
      ? { accountCode: A.suspense, description: `Unknown parcel ${l.trackingNumber} charged by ${inv.courier.toUpperCase()}` }
      : { accountCode: A.courierExpense, storeId: l.storeId ?? null, description: `Parcel ${l.trackingNumber}${l.orderNumber ? ` (order #${l.orderNumber})` : ''}` };
    out.push(debit ? { ...line, debit: amt } : { ...line, credit: amt });
  }
  if (t.otherCharges > 0) out.push({ accountCode: inv.otherChargesAccount || A.courierExpense, debit: t.otherCharges, description: 'Other charges on the invoice' });
  if (t.difference > 0) out.push({ accountCode: A.suspense, debit: t.difference, description: 'Invoice total is more than its lines add up to' });
  if (t.difference < 0) out.push({ accountCode: A.suspense, credit: Math.abs(t.difference), description: 'Invoice total is less than its lines add up to' });
  if (inv.invoiceTotal > 0) out.push({ accountCode: A.courierPayable, credit: round2(inv.invoiceTotal), party: courierParty, description: `${inv.courier.toUpperCase()} invoice${inv.invoiceRef ? ` ${inv.invoiceRef}` : ''}` });
  return out;
}

/** Paying an approved invoice: Dr Courier payables (courier) / Cr bank. */
export function invoicePaymentLines(inv: { courier: string; invoiceRef?: string | null }, amount: number, bankAccount: string): DraftLine[] {
  const amt = round2(amount);
  const courierParty = { type: 'vendor' as const, id: `courier:${inv.courier}`, name: inv.courier.toUpperCase() };
  return [
    { accountCode: A.courierPayable, debit: amt, party: courierParty, description: `${inv.courier.toUpperCase()} invoice${inv.invoiceRef ? ` ${inv.invoiceRef}` : ''} paid` },
    { accountCode: bankAccount, credit: amt, description: `Paid to ${inv.courier.toUpperCase()}` },
  ];
}

// ── Shipping P&L ──────────────────────────────────────────────────────────────

export interface ShippedPackageRow {
  orderId: string; orderNumber: string | null; sellerOrderId: string; storeId: string | null; storeName: string | null;
  courier: string; trackingNumber: string | null; deliveredAt: Date;
  /** Buyer-paid shipping Edudeen keeps, PKR (0 on free-shipping packages). */
  income: number;
  /** Courier cost recorded (approved invoices + COD statement charges), PKR; null = not recorded yet. */
  cost: number | null;
}

export const monthOf = (d: Date) => new Date(d).toISOString().slice(0, 7);

/** Income vs courier cost by month and courier, margin where both are known, and parcels still without a cost. */
export function shippingPnl(rows: ShippedPackageRow[], now = new Date()) {
  const key = (r: ShippedPackageRow) => `${monthOf(r.deliveredAt)}|${r.courier}`;
  const groups = new Map<string, { month: string; courier: string; parcels: number; income: number; cost: number; costed: number; costedIncome: number }>();
  for (const r of rows) {
    const k = key(r);
    const g = groups.get(k) ?? { month: monthOf(r.deliveredAt), courier: r.courier, parcels: 0, income: 0, cost: 0, costed: 0, costedIncome: 0 };
    g.parcels++;
    g.income = round2(g.income + r.income);
    if (r.cost != null) { g.cost = round2(g.cost + r.cost); g.costed++; g.costedIncome = round2(g.costedIncome + r.income); }
    groups.set(k, g);
  }
  const byMonth = [...groups.values()]
    .sort((a, b) => (a.month === b.month ? a.courier.localeCompare(b.courier) : a.month.localeCompare(b.month)))
    .map((g) => ({ ...g, margin: round2(g.costedIncome - g.cost), uncosted: g.parcels - g.costed }));
  const totals = byMonth.reduce((t, g) => ({ parcels: t.parcels + g.parcels, income: round2(t.income + g.income), cost: round2(t.cost + g.cost), margin: round2(t.margin + g.margin), uncosted: t.uncosted + g.uncosted }), { parcels: 0, income: 0, cost: 0, margin: 0, uncosted: 0 });
  const uncosted = rows
    .filter((r) => r.cost == null)
    .map((r) => ({ ...r, days: Math.max(0, Math.floor((now.getTime() - new Date(r.deliveredAt).getTime()) / 86_400_000)) }))
    .sort((a, b) => b.days - a.days);
  const perPackage = rows
    .filter((r) => r.cost != null)
    .map((r) => ({ ...r, margin: round2(r.income - (r.cost ?? 0)) }));
  return { byMonth, totals, uncosted, uncostedOver30: uncosted.filter((r) => r.days > 30).length, perPackage };
}

/** Courier key from a package's shipment / manual tracking. */
export function courierOf(so: { shipment?: { courier?: string | null } | null; tracking?: { carrier?: string | null } | null }): string {
  const raw = String(so.shipment?.courier || so.tracking?.carrier || '').toLowerCase();
  if (raw === 'tcs' || /tcs/.test(raw)) return 'tcs';
  if (/leopard/.test(raw)) return 'leopards';
  if (/postex/.test(raw)) return 'postex';
  return 'other';
}
