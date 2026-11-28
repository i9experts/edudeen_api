/* eslint-disable prettier/prettier */
/**
 * Seller credit for the PAID gift card part of a package (docs/accounting-posting-rules.md section 12).
 *
 * A store gift card bought on Edudeen's Stripe is real money Edudeen holds. When the buyer spends it on that store,
 * the package's normal sale credit covers only what was paid by other means, so the seller is credited the gift card
 * part separately, net of the same commission as a card sale (no card processing fee: nothing is charged at checkout).
 * Pure helpers only: FinanceService does the reads and writes.
 */
import { round } from 'src/common/number.util';

export const GIFT_CARD_REF_TYPE = 'gift_card';

/** One credit per (order, store): a store has exactly one package per order. */
export const giftCardCreditKey = (orderId: string, storeId: string) => `gc:${orderId}:${storeId}`;
/** One reversal per (order, store, restore reference). */
export const giftCardReversalKey = (orderId: string, storeId: string, refKey: string) => `gcr:${orderId}:${storeId}:${refKey}`;

interface ItemLike { giftCardDiscountUSD?: number | null }
interface PackageLike {
  items?: ItemLike[] | null;
  settlementAmount?: number | null;
  subtotal?: number | null;
  platformSponsoredDiscountUSD?: number | null;
}

/** Gift card value applied to this package's lines, in the ORDER currency (how order items store it). */
export function giftCardShareOfPackage(so: PackageLike | null | undefined): number {
  return round((so?.items ?? []).reduce((s, i) => s + Math.max(0, Number(i?.giftCardDiscountUSD ?? 0)), 0));
}

/** The package's normal sale basis (same as OrdersService's sellerPayoutBasis), in the seller's currency. */
export function packagePayoutBasis(so: PackageLike): number {
  if (so.settlementAmount != null) return Number(so.settlementAmount);
  return round(Number(so.subtotal ?? 0) + Number(so.platformSponsoredDiscountUSD ?? 0));
}

/** The fee lines with each line's gift card part added back, so per-type fees weigh the line at its full price. */
export function feeItemsWithGiftCard<T extends { totalPrice: number }>(feeItems: T[], items: ItemLike[] | null | undefined): T[] {
  return feeItems.map((f, i) => ({ ...f, totalPrice: round(f.totalPrice + Math.max(0, Number(items?.[i]?.giftCardDiscountUSD ?? 0))) }));
}

/**
 * Commission on the gift card part = commission on (sale + gift card) − commission on the sale alone. The sale's own
 * credit already charged the second term, so fixed per-item fees are never charged twice, and a fully gift-card-paid
 * package (no sale credit) pays the whole commission here.
 */
export function giftCardFee(feeOnSaleWithGift: number, feeOnSaleAlone: number, gross: number): number {
  return round(Math.min(Math.max(0, feeOnSaleWithGift - feeOnSaleAlone), Math.max(0, gross)));
}

/**
 * How much of the card can still be credited for this order: what this checkout took from the card at this store,
 * minus what has been put back on the card, minus what other orders of the same checkout already hold as credit.
 */
export function creditableOnCard(opts: { redeemed: number; restored: number; creditedElsewhere: number }): number {
  return round(Math.max(0, opts.redeemed - opts.restored - opts.creditedElsewhere));
}

/**
 * Part of a credit to take back when `restored` of the card is put back for this order. Proportional: the fee
 * returns with the same share. Never more than what is still credited (gross − earlier reversals).
 */
export function reversalPortion(credit: { gross: number; fee: number }, alreadyReversedGross: number, restored: number) {
  const remaining = round(Math.max(0, credit.gross - alreadyReversedGross));
  const gross = round(Math.min(Math.max(0, restored), remaining));
  if (!(gross > 0) || !(credit.gross > 0)) return { gross: 0, fee: 0, net: 0 };
  const fee = round(Math.min(gross, (credit.fee * gross) / credit.gross));
  return { gross, fee, net: round(gross - fee) };
}
