/* eslint-disable prettier/prettier */
/**
 * Pure rules for paying Edudeen by bank transfer (seller plans, AI credit packs and buyer Premium):
 * the PKR quote, when a receipt is good enough to give access at once, and the renewal reminder / grace schedule.
 */

/** How long a PKR quote holds (the exchange rate is fixed for this long). */
export const QUOTE_HOURS = 48;
/** After the quote ends the seller can still upload the receipt of a transfer made in time. */
export const PROOF_GRACE_HOURS = 24;
/** Bank-paid plans: reminders this many days before the paid period ends. */
export const REMINDER_DAYS = [7, 2] as const;
/** Bank-paid plans keep working this many days after the paid period ends, then move to the free plan. */
export const GRACE_DAYS = 5;
/** A receipt dated earlier than this many days is not accepted automatically. */
export const MAX_RECEIPT_AGE_DAYS = 3;

const DAY = 86_400_000;
const digits = (s: unknown) => (typeof s === 'string' || typeof s === 'number' ? String(s) : '').replace(/\D/g, '');

export const round2 = (n: number) => Math.round(n * 100) / 100;

/** Whole rupees: what the buyer / seller transfers. Null when there is no rate. */
export function pkrAmount(usd: number, rate: number | null | undefined): number | null {
  if (!rate || !(rate > 0) || !(usd > 0)) return null;
  return Math.round(usd * rate);
}

export function quoteExpiresAt(from: Date = new Date()): Date {
  return new Date(from.getTime() + QUOTE_HOURS * 3_600_000);
}

/** True while a receipt may still be uploaded for this quote. */
export function proofWindowOpen(quoteExpires: Date | string | null | undefined, now: Date = new Date()): boolean {
  if (!quoteExpires) return true;
  return now.getTime() <= new Date(quoteExpires).getTime() + PROOF_GRACE_HOURS * 3_600_000;
}

/** The ways the receiving account can appear on a receipt (number, IBAN, wallets, title). */
export function accountHints(dp: { accountNumber?: string | null; iban?: string | null; jazzcashNumber?: string | null; easypaisaNumber?: string | null; accountTitle?: string | null } | null | undefined): string[] {
  return [dp?.accountNumber, dp?.iban, dp?.jazzcashNumber, dp?.easypaisaNumber, dp?.accountTitle]
    .map((h) => String(h ?? '').trim()).filter((h) => h.length >= 3);
}

/**
 * Does the payee on the receipt look like Edudeen's account? Receipts usually mask the middle digits, so numbers
 * compare by their last 4 digits; names compare by containment.
 */
export function payeeFits(payeeRead: string | null | undefined, hints: string[]): boolean {
  const payee = String(payeeRead ?? '').trim();
  if (!payee || !hints.length) return false;
  const text = payee.toLowerCase();
  const pd = digits(payee);
  return hints.some((h) => {
    const hd = digits(h);
    if (hd.length >= 4 && pd.length >= 4) return pd.endsWith(hd.slice(-4));
    const words = h.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((w) => w.length >= 4);
    return text.includes(h.toLowerCase()) || words.some((w) => text.includes(w));
  });
}

export interface CheckLike {
  status: 'match' | 'mismatch' | 'unreadable' | 'skipped';
  payeeRead?: string | null;
  dateRead?: string | null;
  flags?: string[];
  note?: string;
}

export interface InstantDecision { activate: boolean; reason: string; code: 'ok' | 'check_off' | 'duplicate' | 'mismatch' | 'unreadable' | 'payee' | 'date' }

/**
 * Access is given at once only when everything fits: the amount matches, the receipt is addressed to Edudeen,
 * it is recent, nothing looks edited, and the same receipt was never used before. Anything else waits for the team.
 */
export function instantDecision(check: CheckLike | null | undefined, duplicate: boolean, hints: string[], now: Date = new Date()): InstantDecision {
  if (duplicate) return { activate: false, code: 'duplicate', reason: 'This receipt was already used for another payment. The Edudeen team will check it.' };
  if (!check || check.status === 'skipped') return { activate: false, code: 'check_off', reason: 'The Edudeen team will check your receipt and confirm shortly.' };
  if (check.status === 'unreadable') return { activate: false, code: 'unreadable', reason: 'We could not read the receipt clearly. The Edudeen team will check it.' };
  if (check.status !== 'match' || (check.flags ?? []).length) return { activate: false, code: 'mismatch', reason: `${check.note || 'The receipt does not match the payment.'} The Edudeen team will check it.` };
  if (!payeeFits(check.payeeRead, hints)) return { activate: false, code: 'payee', reason: 'We could not see Edudeen\'s account on the receipt. The Edudeen team will check it.' };
  const d = check.dateRead ? new Date(check.dateRead) : null;
  if (!d || Number.isNaN(d.getTime())) return { activate: false, code: 'date', reason: 'We could not read the date on the receipt. The Edudeen team will check it.' };
  const ageDays = (now.getTime() - d.getTime()) / DAY;
  if (ageDays > MAX_RECEIPT_AGE_DAYS || ageDays < -1) return { activate: false, code: 'date', reason: 'The receipt date is not recent. The Edudeen team will check it.' };
  return { activate: true, code: 'ok', reason: 'Receipt matched.' };
}

/**
 * Which renewal message is due for a bank-paid plan, if any: 'd7' / 'd2' before the end, 'ended' during the grace
 * days. `sent` holds the keys already sent for this period (`<periodEnd ISO>:<stage>`).
 */
export function renewalStageDue(periodEnd: Date | string, now: Date, sent: string[] = []): { stage: 'd7' | 'd2' | 'ended'; key: string; daysLeft: number } | null {
  const end = new Date(periodEnd);
  const msLeft = end.getTime() - now.getTime();
  const daysLeft = Math.ceil(msLeft / DAY);
  const iso = end.toISOString().slice(0, 10);
  let stage: 'd7' | 'd2' | 'ended' | null = null;
  if (msLeft <= 0) stage = -msLeft < GRACE_DAYS * DAY ? 'ended' : null;
  else if (msLeft <= REMINDER_DAYS[1] * DAY) stage = 'd2';
  else if (msLeft <= REMINDER_DAYS[0] * DAY) stage = 'd7';
  if (!stage) return null;
  const key = `${iso}:${stage}`;
  if (sent.includes(key)) return null;
  return { stage, key, daysLeft };
}

/** When a lapsed bank-paid plan moves to the free plan. */
export function graceEndsAt(periodEnd: Date | string): Date {
  return new Date(new Date(periodEnd).getTime() + GRACE_DAYS * DAY);
}
