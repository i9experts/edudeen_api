/* eslint-disable prettier/prettier */
/**
 * Out-of-stock visibility rules (pure, no DB).
 *
 * A PHYSICAL product whose total stock (all non-deleted variants) is 0 is hidden from the marketplace by flipping its
 * status 'active' -> 'inactive' and stamping `pausedByStockAt`. When stock returns, ONLY products carrying that
 * marker are switched back on. Seller-made inactive / draft / pending products never carry the marker, so they are
 * never touched. Digital products and products with an unlimited-stock variant are never hidden.
 */

/** Seller "Out of stock" tab: 1..STOCK_LOW_MAX units left = "low" (listed, not red). Stock 4+ is not low. */
export const STOCK_LOW_MAX = 3;

export type StockBucket = 'unlimited' | 'out' | 'low' | 'in';

export interface StockVariantLike { stock?: number | null; unlimitedStock?: boolean | null }

/** Total stock bucket of a product, from its non-deleted variants (same sum rule as the Inventory stat cards). */
export function stockBucketOf(type: string | undefined, variants: StockVariantLike[]): StockBucket {
  if (type === 'digital') return 'unlimited';
  if (variants.some((v) => v.unlimitedStock)) return 'unlimited';
  const total = variants.reduce((s, v) => s + (Number(v.stock) || 0), 0);
  if (total <= 0) return 'out';
  return total <= STOCK_LOW_MAX ? 'low' : 'in';
}

export interface StockProductLike {
  status?: string; type?: string; isDelete?: boolean;
  pausedByStockAt?: Date | string | null; pausedFromStatus?: string | null;
}

export type StockAction = 'hide' | 'restore' | 'clear' | 'none';

/**
 * What to do with one product given its current bucket.
 *  hide    - live physical product with no stock (not already paused by the plan sync)
 *  restore - we hid it and stock is back (or it became unlimited): switch it on again
 *  clear   - marker left behind but the status is no longer 'inactive' (seller changed it): just drop the marker
 */
export function stockActionFor(p: StockProductLike, bucket: StockBucket): StockAction {
  if (!p || p.isDelete) return 'none';
  const marked = !!p.pausedByStockAt;
  if (bucket === 'out') {
    return p.type === 'physical' && p.status === 'active' && !p.pausedFromStatus ? 'hide' : 'none';
  }
  if (!marked) return 'none';
  return p.status === 'inactive' ? 'restore' : 'clear';
}
