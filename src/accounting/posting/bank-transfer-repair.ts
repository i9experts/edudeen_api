import { POSTING_ACCOUNTS as A } from '../accounting.constants';

/**
 * Repair for sales paid by manual bank transfer posted before `clearingAccountFor` knew the order value
 * `manual_bank_transfer`: their buyer-money lines went to Payment gateway clearing (1120) instead of Bank —
 * main (1010). The fix is one reclassification journal per affected entry (source reclass_bank_transfer:<id>),
 * moving exactly those lines from 1120 to 1010 with the same party, currency and rate. The original entry is
 * left untouched, so its audit trail stays intact.
 */

/** Journal sources whose clearing line follows the order's payment method. */
export const BANK_REPAIR_SOURCES = [
  'seller_tx',
  'platform_shipping',
  'platform_shipping_reversal',
] as const;

export interface RepairLine {
  accountCode: string;
  debit: number;
  credit: number;
  currency?: string | null;
  amountOriginal?: number | null;
  fxRate?: number | null;
  party?: unknown;
  storeId?: string | null;
  description?: string | null;
}

/** Order id behind an auto journal's source id, or null when the source isn't order-based. */
export function orderIdForShippingSource(sourceId: string): string | null {
  const id = String(sourceId ?? '').split(':')[0];
  return /^[a-f0-9]{24}$/i.test(id) ? id : null;
}

/**
 * Lines that move every 1120 line of `lines` to 1010: a 1120 debit becomes Dr 1010 / Cr 1120 and a 1120 credit
 * becomes Dr 1120 / Cr 1010. Empty when the journal has no 1120 line. Always balanced.
 */
export function reclassLines(lines: RepairLine[]): RepairLine[] {
  const out: RepairLine[] = [];
  for (const l of lines ?? []) {
    if (l.accountCode !== A.gatewayClearing) continue;
    const keep = {
      currency: l.currency ?? null,
      amountOriginal: l.amountOriginal ?? null,
      fxRate: l.fxRate ?? null,
      party: l.party ?? null,
      storeId: l.storeId ?? null,
    };
    const why =
      'Bank transfer: moved from Payment gateway clearing to Bank — main';
    if (Number(l.debit) > 0) {
      out.push({
        ...keep,
        accountCode: A.bank,
        debit: Number(l.debit),
        credit: 0,
        description: why,
      });
      out.push({
        ...keep,
        accountCode: A.gatewayClearing,
        debit: 0,
        credit: Number(l.debit),
        description: why,
      });
    } else if (Number(l.credit) > 0) {
      out.push({
        ...keep,
        accountCode: A.gatewayClearing,
        debit: Number(l.credit),
        credit: 0,
        description: why,
      });
      out.push({
        ...keep,
        accountCode: A.bank,
        debit: 0,
        credit: Number(l.credit),
        description: why,
      });
    }
  }
  return out;
}
