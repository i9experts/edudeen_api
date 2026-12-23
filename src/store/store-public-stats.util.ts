/** Minimum units sold before the public store page shows a "sold" number (same threshold as the product cards). */
export const STORE_SOLD_MIN = 10;

/** Public store numbers. A value below its threshold is null so nothing small or exact is exposed. */
export function shapePublicStoreStats(products: number, sold: number): { products: number | null; sold: number | null } {
  const p = Number.isFinite(products) ? Math.max(0, Math.floor(products)) : 0;
  const s = Number.isFinite(sold) ? Math.max(0, Math.floor(sold)) : 0;
  return { products: p >= 1 ? p : null, sold: s >= STORE_SOLD_MIN ? s : null };
}
